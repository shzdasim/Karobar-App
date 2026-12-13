// Loyalty points API (2026-12-14).
//   GET  /api/loyalty/customers/:id         balance + lots + ledger
//   GET  /api/loyalty/report                liability, top holders, expiring
//   POST /api/loyalty/customers/:id/adjust  manual +/- (admin/loyalty.adjust,
//                                           reason required)
// Earn/redeem happen on the sale itself (loyalty_redeem_points payload);
// see services/loyalty.js for the money contract.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { r2 } = require('../services/invoiceCalc');
const loyalty = require('../services/loyalty');

const router = express.Router();
router.use(authMiddleware);
router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) return res.status(404).json({ message: 'Customer not found' });
  next();
});

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}

const READ_PERMS = ['loyalty.view', 'customer.view', 'sale-invoice.view', 'sale-invoice.create', 'barcode-pos.create'];

// GET /api/loyalty/customers/:id?limit=50&offset=0
router.get('/loyalty/customers/:id', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    await loyalty.ensureLoyaltySchema();
    const customerId = Number(req.params.id);
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const result = await withTx(async (conn) => {
      const [custRows] = await conn.query(
        'SELECT id, name, phone, email, loyalty_points_balance FROM customers WHERE id = ? LIMIT 1',
        [customerId]);
      if (!custRows.length) return null;
      const settings = await loyalty.loadLoyaltySettings(conn);
      const balance = await loyalty.getBalance(conn, customerId, { userId: req.user.id });
      const [lots] = await conn.query(
        `SELECT id, sale_invoice_id, points_total, points_remaining, expires_at, created_at
           FROM loyalty_points_lots
          WHERE customer_id = ? AND points_remaining > 0
          ORDER BY (expires_at IS NULL) ASC, expires_at ASC, id ASC`,
        [customerId]);
      const [ledger] = await conn.query(
        `SELECT l.*, si.posted_number AS sale_posted_number, sr.posted_number AS return_posted_number
           FROM loyalty_points_ledger l
           LEFT JOIN sale_invoices si ON si.id = l.sale_invoice_id
           LEFT JOIN sale_returns sr ON sr.id = l.sale_return_id
          WHERE l.customer_id = ?
          ORDER BY l.id DESC LIMIT ? OFFSET ?`,
        [customerId, limit, offset]);
      const [[cnt]] = await conn.query(
        'SELECT COUNT(*) AS n FROM loyalty_points_ledger WHERE customer_id = ?', [customerId]);
      const expiring = lots.filter((l) => l.expires_at);
      return {
        customer: custRows[0],
        loyalty_enabled: !!settings.loyalty_enabled,
        balance,
        balance_value: r2(Math.max(balance, 0) * Number(settings.loyalty_point_value)),
        point_value: settings.loyalty_point_value,
        min_redeem_points: settings.loyalty_min_redeem_points,
        max_redeem_percent: settings.loyalty_max_redeem_percent,
        next_expiry: expiring.length
          ? { points: Number(expiring[0].points_remaining), expires_at: expiring[0].expires_at }
          : null,
        lots,
        ledger: ledger.map((row) => ({ ...row, detail: loyalty.parseJson(row.detail, null) })),
        ledger_total: Number(cnt.n),
        limit,
        offset,
      };
    });
    if (!result) return res.status(404).json({ message: 'Customer not found' });
    res.json(serialize(result));
  } catch (e) { next(e); }
});

// GET /api/loyalty/report?expiring_days=30
router.get('/loyalty/report', requirePerm('loyalty.view', 'customer.view', 'report.sale-detail.view'), async (req, res, next) => {
  try {
    await loyalty.ensureLoyaltySchema();
    const expiringDays = Math.min(365, Math.max(1, Number(req.query.expiring_days) || 30));
    const result = await withTx(async (conn) => {
      const settings = await loyalty.loadLoyaltySettings(conn);
      await loyalty.expireLots(conn, null, req.user.id);
      const [[liability]] = await conn.query(
        `SELECT COALESCE(SUM(points_remaining), 0) AS points,
                COUNT(DISTINCT customer_id) AS customers
           FROM loyalty_points_lots WHERE points_remaining > 0`);
      const [[balances]] = await conn.query(
        `SELECT COALESCE(SUM(loyalty_points_balance), 0) AS net_points,
                COALESCE(SUM(CASE WHEN loyalty_points_balance > 0 THEN loyalty_points_balance ELSE 0 END), 0) AS positive_points,
                COALESCE(SUM(CASE WHEN loyalty_points_balance < 0 THEN loyalty_points_balance ELSE 0 END), 0) AS negative_points,
                SUM(CASE WHEN loyalty_points_balance > 0 THEN 1 ELSE 0 END) AS customers_with_points
           FROM customers`);
      const [top] = await conn.query(
        `SELECT id, name, phone, loyalty_points_balance AS balance
           FROM customers WHERE loyalty_points_balance > 0
          ORDER BY loyalty_points_balance DESC, id ASC LIMIT 10`);
      const horizon = new Date(Date.now() + expiringDays * 24 * 3600 * 1000)
        .toISOString().slice(0, 19).replace('T', ' ');
      const [expiring] = await conn.query(
        `SELECT lot.id AS lot_id, lot.customer_id, c.name AS customer_name, c.phone,
                lot.points_remaining AS points, lot.expires_at, lot.sale_invoice_id
           FROM loyalty_points_lots lot
           JOIN customers c ON c.id = lot.customer_id
          WHERE lot.points_remaining > 0 AND lot.expires_at IS NOT NULL AND lot.expires_at <= ?
          ORDER BY lot.expires_at ASC, lot.id ASC LIMIT 50`, [horizon]);
      const [[expiringTotal]] = await conn.query(
        `SELECT COALESCE(SUM(points_remaining), 0) AS points FROM loyalty_points_lots
          WHERE points_remaining > 0 AND expires_at IS NOT NULL AND expires_at <= ?`, [horizon]);
      const since = new Date(Date.now() - 30 * 24 * 3600 * 1000)
        .toISOString().slice(0, 19).replace('T', ' ');
      const [activity] = await conn.query(
        `SELECT entry_type, COALESCE(SUM(points), 0) AS points, COUNT(*) AS entries
           FROM loyalty_points_ledger WHERE created_at >= ?
          GROUP BY entry_type ORDER BY entry_type`, [since]);
      const liabilityPoints = Math.trunc(Number(liability.points) || 0);
      return {
        loyalty_enabled: !!settings.loyalty_enabled,
        settings,
        liability: {
          points: liabilityPoints,
          value: r2(liabilityPoints * Number(settings.loyalty_point_value)),
          customers: Number(liability.customers) || 0,
        },
        balances: {
          net_points: Math.trunc(Number(balances.net_points) || 0),
          positive_points: Math.trunc(Number(balances.positive_points) || 0),
          negative_points: Math.trunc(Number(balances.negative_points) || 0),
          customers_with_points: Number(balances.customers_with_points) || 0,
        },
        top_holders: top.map((t) => ({
          ...t, balance: Math.trunc(Number(t.balance)),
          balance_value: r2(Number(t.balance) * Number(settings.loyalty_point_value)),
        })),
        expiring_days: expiringDays,
        expiring_points: Math.trunc(Number(expiringTotal.points) || 0),
        expiring: expiring.map((e) => ({ ...e, points: Math.trunc(Number(e.points)) })),
        activity_last_30_days: activity.map((a) => ({
          entry_type: a.entry_type, points: Math.trunc(Number(a.points)), entries: Number(a.entries),
        })),
      };
    });
    res.json(serialize(result));
  } catch (e) { next(e); }
});

// POST /api/loyalty/customers/:id/adjust { points, reason, idempotency_key? }
router.post('/loyalty/customers/:id/adjust', requirePerm('loyalty.adjust'), async (req, res, next) => {
  try {
    const points = Number(req.body?.points);
    const reason = String(req.body?.reason || '').trim();
    if (!Number.isInteger(points) || points === 0) {
      return validationError(res, { points: ['Points must be a non-zero whole number.'] });
    }
    if (reason.length < 3) {
      return validationError(res, { reason: ['A reason of at least 3 characters is required for a points adjustment.'] });
    }
    await loyalty.ensureLoyaltySchema();
    const customerId = Number(req.params.id);
    const result = await withTx(async (conn) => {
      const [custRows] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
      if (!custRows.length) return null;
      const customer = custRows[0];
      if (loyalty.isWalkInName(customer.name)) {
        const e = new Error('Walk-in customers cannot hold loyalty points — select a named customer.');
        e.status = 422;
        e.body = { message: e.message, errors: { customer_id: [e.message] } };
        throw e;
      }
      const out = await loyalty.adjustPoints(conn, {
        customer, points, reason,
        idempotencyKey: req.body?.idempotency_key || req.headers['idempotency-key'] || null,
        userId: req.user.id,
      });
      return {
        message: out.already_applied ? 'Adjustment already applied' : 'Loyalty points adjusted',
        customer_id: customerId,
        balance: out.balance,
        already_applied: out.already_applied,
        entry: { ...out.entry, detail: loyalty.parseJson(out.entry.detail, null) },
      };
    });
    if (!result) return res.status(404).json({ message: 'Customer not found' });
    res.status(result.already_applied ? 200 : 201).json(serialize(result));
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;
