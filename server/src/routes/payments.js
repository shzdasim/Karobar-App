// Payments — port of App\Http\Controllers\PaymentController. The heavy
// lifting lives in services/payments.js (port of PaymentService).
// syncMissingReturnCreditPayments is a no-op here: sale/purchase returns
// are not ported yet, so there are no return-credit payments to sync.
// Cash-account effects ARE applied (services/payments.js: cash payments and
// cleared cheques move the resolved account); cash-drawer session effects
// mirror automatically when the resolved account is Cash in Hand
// (accounts.js mirrorDrawerMovement, Malik 2026-12-12).
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { checkStringLengths } = require('../crud');
const { recordPayment, reversePayment, allocatePayment, applyPartyCredits, updateChequeStatus } = require('../services/payments');
const { emitActorEvent } = require('../services/actorContext');
const { getOpenInvoicesForCustomer, getOpenInvoicesForSupplier, getAvailableCreditsForParty } = require('../services/stock');

const router = express.Router();
router.use(authMiddleware);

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

async function loadPayment(conn, id) {
  const [rows] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const payment = rows[0];
  let customer = null;
  let supplier = null;
  if (payment.party_type === 'customer') {
    const [c] = await conn.query('SELECT id, name, phone, address FROM customers WHERE id = ? LIMIT 1', [payment.party_id]);
    customer = c[0] || null;
  } else {
    const [s] = await conn.query('SELECT id, name, phone, address FROM suppliers WHERE id = ? LIMIT 1', [payment.party_id]);
    supplier = s[0] || null;
  }
  let creator = null;
  if (payment.created_by_id) {
    const [u] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [payment.created_by_id]);
    creator = u[0] || null;
  }
  let reversedBy = null;
  if (payment.reversed_by_id) {
    const [u] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [payment.reversed_by_id]);
    reversedBy = u[0] || null;
  }
  const [allocRows] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ? ORDER BY id', [payment.id]);
  const allocations = [];
  for (const a of allocRows) {
    let inv = null;
    if (a.invoice_type === 'sale_invoice') {
      const [ir] = await conn.query('SELECT id, posted_number, date, total FROM sale_invoices WHERE id = ? LIMIT 1', [a.invoice_id]);
      if (ir[0]) inv = { ...ir[0], sale_invoice: ir[0] };
    } else {
      const [ir] = await conn.query('SELECT id, posted_number, invoice_number, posted_date, total_amount FROM purchase_invoices WHERE id = ? LIMIT 1', [a.invoice_id]);
      if (ir[0]) inv = { ...ir[0], purchase_invoice: ir[0] };
    }
    allocations.push({
      ...a,
      sale_invoice: a.invoice_type === 'sale_invoice' ? inv?.sale_invoice ?? null : null,
      purchase_invoice: a.invoice_type === 'purchase_invoice' ? inv?.purchase_invoice ?? null : null,
    });
  }
  return {
    ...payment,
    customer, supplier, creator, reversed_by: reversedBy, account: null,
    allocations,
  };
}

// Static routes first so they are not swallowed by /:id.
router.get('/open-invoices', requirePerm('payment.view'), async (req, res, next) => {
  try {
    const errors = {};
    if (!['customer', 'supplier'].includes(req.query.party_type)) errors.party_type = ['The selected party type is invalid.'];
    if (!req.query.party_id) errors.party_id = ['The party id field is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const invoices = req.query.party_type === 'customer'
      ? await getOpenInvoicesForCustomer(pool, Number(req.query.party_id))
      : await getOpenInvoicesForSupplier(pool, Number(req.query.party_id));
    res.json(invoices);
  } catch (e) { next(e); }
});

router.get('/available-credits', requirePerm('payment.view'), async (req, res, next) => {
  try {
    const errors = {};
    if (!['customer', 'supplier'].includes(req.query.party_type)) errors.party_type = ['The selected party type is invalid.'];
    if (!req.query.party_id) errors.party_id = ['The party id field is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await getAvailableCreditsForParty(pool, req.query.party_type, Number(req.query.party_id));
    res.json(result);
  } catch (e) { next(e); }
});

router.post('/apply-credits', requirePerm('payment.create', 'payment.update'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!['customer', 'supplier'].includes(data.party_type)) errors.party_type = ['The selected party type is invalid.'];
    if (!data.party_id) errors.party_id = ['The party id field is required.'];
    if (!Array.isArray(data.allocations) || data.allocations.length < 1) errors.allocations = ['The allocations field is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      const out = await applyPartyCredits(conn, data.party_type, Number(data.party_id), data.allocations, req.user);
      return out;
    });
    res.json({ message: 'Available credit applied successfully', allocated_total: result.allocated_total, payments: result.payments });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/payments
router.get('/', requirePerm('payment.view'), async (req, res, next) => {
  try {
    const errors = {};
    if (req.query.party_type && !['customer', 'supplier'].includes(req.query.party_type)) errors.party_type = ['The selected party type is invalid.'];
    if (req.query.status && !['posted', 'reversed'].includes(req.query.status)) errors.status = ['The selected status is invalid.'];
    if (req.query.cheque_status && !['pending', 'deposited', 'cleared', 'bounced'].includes(req.query.cheque_status)) errors.cheque_status = ['The selected cheque status is invalid.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const { perPage, page, offset } = pageParams(req, 15, 200);
    const where = [];
    const params = [];
    if (req.query.party_type) { where.push('party_type = ?'); params.push(req.query.party_type); }
    if (req.query.party_id) { where.push('party_id = ?'); params.push(req.query.party_id); }
    if (req.query.status) { where.push('status = ?'); params.push(req.query.status); }
    if (req.query.payment_method) { where.push('payment_method = ?'); params.push(req.query.payment_method); }
    if (req.query.cheque_status) { where.push('cheque_status = ?'); params.push(req.query.cheque_status); }
    if (req.query.unapplied_only === 'true' || req.query.unapplied_only === '1') {
      where.push("status = 'posted'"); where.push('unapplied_amount > 0');
    }
    // Direct date ranges (never DATE() on the column — keeps the index usable).
    if (req.query.from) { where.push('payment_date >= ?'); params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) {
      const to = new Date(String(req.query.to).slice(0, 10) + 'T00:00:00Z');
      to.setUTCDate(to.getUTCDate() + 1);
      where.push('payment_date < ?'); params.push(to.toISOString().slice(0, 10));
    }
    if (req.query.search) {
      const s = `%${req.query.search}%`;
      where.push('(payment_number LIKE ? OR reference LIKE ? OR notes LIKE ?)');
      params.push(s, s, s);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const summaryBase = whereSql;
    const [[custTotal]] = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS t FROM payments${summaryBase}${whereSql ? ' AND ' : ' WHERE '}status = 'posted' AND party_type = 'customer' AND payment_method != 'credit_note' AND (cheque_status IS NULL OR cheque_status = 'cleared')`,
      params);
    const [[suppTotal]] = await pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS t FROM payments${summaryBase}${whereSql ? ' AND ' : ' WHERE '}status = 'posted' AND party_type = 'supplier' AND payment_method != 'credit_note' AND (cheque_status IS NULL OR cheque_status = 'cleared')`,
      params);
    const [[rev]] = await pool.query(`SELECT COUNT(*) AS n FROM payments${summaryBase}${whereSql ? ' AND ' : ' WHERE '}status = 'reversed'`, params);
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM payments${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT * FROM payments${whereSql} ORDER BY payment_date DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const out = [];
    for (const row of rows) out.push(await loadPayment(pool, row.id));
    const payload = paginate(req, Number(cnt.n), out, perPage, page);
    payload.summary = {
      customer_total: Math.round(Number(custTotal.t) * 100) / 100,
      supplier_total: Math.round(Number(suppTotal.t) * 100) / 100,
      net_cash_flow: Math.round((Number(custTotal.t) - Number(suppTotal.t)) * 100) / 100,
      reversals: Number(rev.n),
    };
    res.json(payload);
  } catch (e) { next(e); }
});

// GET /api/payments/:id
router.get('/:id', requirePerm('payment.view'), async (req, res, next) => {
  try {
    const payment = await loadPayment(pool, req.params.id);
    if (!payment) return res.status(404).json({ message: 'Not found' });
    res.json(serialize(payment));
  } catch (e) { next(e); }
});

// POST /api/payments
router.post('/', requirePerm('payment.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    // Phase 0.5: accept the Idempotency-Key header as well as the body
    // field (sale-invoice convention); body wins when both are sent.
    if (!data.idempotency_key && req.headers['idempotency-key']) {
      data.idempotency_key = String(req.headers['idempotency-key']).trim() || null;
    }
    const errors = {};
    if (!['customer', 'supplier'].includes(data.party_type)) errors.party_type = ['The selected party type is invalid.'];
    if (!data.party_id) errors.party_id = ['The party id field is required.'];
    if (data.amount === undefined || data.amount === null || data.amount === '' || Number(data.amount) < 0.01) errors.amount = ['The amount field is required and must be at least 0.01.'];
    if (!data.payment_date) errors.payment_date = ['The payment date field is required.'];
    // SQ12 sweep: presence-only check stored any string verbatim (sliced
    // to 10 chars by recordPayment), so 2026-02-30 became a real payment
    // date feeding ledger/report periods. Same strict calendar contract.
    else if (!isCalendarDate(String(data.payment_date).slice(0, 10))) errors.payment_date = ['The payment date is not a valid date.'];
    if (!data.payment_method) errors.payment_method = ['The payment method field is required.'];
    // SQ2-BUG-04: any string (e.g. 'barter') was accepted and stored verbatim,
    // then sat as spendable unapplied credit. Same enum as the sale route
    // (saleInvoices.js); credit_note rows are created internally by returns.js
    // via SQL, never through this endpoint, so it is not in the list.
    if (data.payment_method && !['cash', 'card', 'bank_transfer', 'cheque', 'mobile_wallet', 'other'].includes(data.payment_method)) errors.payment_method = ['The selected payment method is invalid.'];
    if (data.cheque_status && !['pending', 'deposited', 'cleared'].includes(data.cheque_status)) errors.cheque_status = ['The selected cheque status is invalid.'];
    if (data.payment_method === 'cheque') {
      if (!String(data.cheque_number ?? data.reference ?? '').trim()) errors.cheque_number = ['Enter the cheque number.'];
      if (!String(data.bank_name || '').trim()) errors.bank_name = ['Enter the bank name on the cheque.'];
      if (!data.cheque_date || !isCalendarDate(String(data.cheque_date).slice(0, 10))) errors.cheque_date = ['Enter a correct cheque date.'];
      else if (String(data.cheque_date).slice(0, 10) > new Date().toISOString().slice(0, 10)
        && ['cleared', 'deposited'].includes(data.cheque_status)) {
        errors.cheque_status = ['A future-dated cheque cannot be deposited or cleared yet.'];
      }
    } else if (data.cheque_status) {
      errors.cheque_status = ['Cheque status is only valid for cheque payments.'];
    }
    if (Array.isArray(data.allocations)) {
      data.allocations.forEach((a, i) => {
        if (!a || !a.invoice_id) errors[`allocations.${i}.invoice_id`] = ['The allocations.' + i + '.invoice id field is required.'];
        if (!a || a.amount === undefined || Number(a.amount) < 0.01) errors[`allocations.${i}.amount`] = ['The allocations.' + i + '.amount field is required.'];
      });
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    // R15-BUG-02: per-column lengths (shared validator, R13-BUG-03). Without
    // this, overlong reference/cheque_number/bank_name/idempotency_key 500'd
    // with raw MySQL errors — and `recordPayment` stores
    // `reference ?? cheque_number` into the reference column, so an overlong
    // cheque_number 500'd even on cash payments. `notes` is TEXT (65,535
    // cap via the shared check); the ledger-description cliff at 237/238
    // chars is handled at the source in services/payments.js instead.
    if (await checkStringLengths(res, 'payments', {
      reference: data.reference, cheque_number: data.cheque_number,
      bank_name: data.bank_name, idempotency_key: data.idempotency_key, notes: data.notes,
    })) return;
    const partyTable = data.party_type === 'customer' ? 'customers' : 'suppliers';
    const [party] = await pool.query(`SELECT * FROM ${partyTable} WHERE id = ? LIMIT 1`, [data.party_id]);
    if (!party.length) return res.status(404).json({ message: 'Not found' });
    // R17-BUG-02: the payment number is MAX+1 with no lock, so two
    // concurrent creates compute the same number and the loser 500s on
    // the unique key. The number is system-generated, so a collision is
    // the system's problem, not the caller's: retry the whole transaction
    // — recordPayment regenerates the number from MAX+1, which then sees
    // the winner's committed row. Up to 3 attempts; any other error (a
    // validation 422, the overdraw guard) rethrows immediately.
    let result;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        result = await withTx(async (conn) => {
          const created = await recordPayment(conn, data.party_type, Number(data.party_id), data, req.user);
          const full = await loadPayment(conn, created.id);
          // SQ6-BUG-07: a same-key + same-payload retry is a replay, not a
          // new payment — answer 200 already_posted (sales precedent),
          // never a second 201.
          if (created._idempotentReplay) {
            return { status: 200, body: { message: 'Payment already posted', payment: serialize(full), already_posted: true } };
          }
          return { status: 201, body: { message: 'Payment posted successfully', payment: serialize(full) } };
        });
        break;
      } catch (e) {
        const isNumberCollision = e.code === 'ER_DUP_ENTRY' && String(e.message || '').includes('payments_payment_number_unique');
        if (!isNumberCollision || attempt === 3) throw e;
      }
    }
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/payments/:id/reverse
router.post('/:id/reverse', requirePerm('payment.delete'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) {
      return validationError(res, { reason: ['The reason field is required and must be at least 3 characters.'] });
    }
    const [rows] = await pool.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const result = await withTx(async (conn) => {
      const reversed = await reversePayment(conn, rows[0], reason, req.user);
      await emitActorEvent(conn, {
        action: 'void', entityType: 'payment', entityId: reversed.id,
        detail: { payment_number: rows[0].payment_number, amount: rows[0].amount, reason },
      });
      const full = await loadPayment(conn, reversed.id);
      return { status: 200, body: { message: 'Payment reversed successfully', payment: serialize(full) } };
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/payments/:id/allocate
router.post('/:id/allocate', requirePerm('payment.create', 'payment.update'), async (req, res, next) => {
  try {
    const data = req.body || {};
    if (!Array.isArray(data.allocations) || data.allocations.length < 1) {
      return validationError(res, { allocations: ['The allocations field is required.'] });
    }
    const [rows] = await pool.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const result = await withTx(async (conn) => {
      const updated = await allocatePayment(conn, rows[0], data.allocations, req.user);
      const full = await loadPayment(conn, updated.id);
      return { status: 200, body: { message: 'Credit allocated successfully', payment: serialize(full) } };
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/payments/:id/cheque-status
router.post('/:id/cheque-status', requirePerm('payment.create', 'payment.update'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const status = body.status || body.cheque_status;
    if (!['deposited', 'cleared', 'bounced'].includes(status)) {
      return validationError(res, { status: ['The selected status is invalid.'] });
    }
    const [rows] = await pool.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const result = await withTx(async (conn) => {
      const updated = await updateChequeStatus(conn, rows[0], status, body.account_id ? Number(body.account_id) : null, body.reason || null, req.user);
      const full = await loadPayment(conn, updated.id);
      return { status: 200, body: { message: `Cheque status updated to ${status}`, payment: serialize(full) } };
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;
