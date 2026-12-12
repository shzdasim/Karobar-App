// Cash drawer — port of App\Http\Controllers\CashDrawerController +
// App\Services\CashDrawerService (session open / manual transactions / close
// with reconciliation, history, single-session detail).
//
// SYNCHRONISED with Cash in Hand (Malik, 2026-12-12): the drawer and the
// default Cash in Hand account are one cash truth. Every Cash in Hand
// movement mirrors into the open session (routes/accounts.js
// mirrorDrawerMovement); manual drawer cash in/out posts to Cash in Hand;
// opening aligns Cash in Hand to the counted float and closing aligns it
// to the counted cash (variance still recorded), so the two can never
// diverge. cash_in_hand_balance is the real account balance.
//
// ONE shop-wide session (Malik, 2026-12-12): one physical drawer, one open
// session for the whole shop. Whoever opens it, every user sees and uses
// that session; a second "open" returns the existing session instead of
// creating another. Any user holding cash-drawer.close may close it with a
// count. Legacy multi-open databases heal deterministically (oldest open
// session wins, later ones auto-close with history retained — see
// ensureShopDrawerSession in routes/accounts.js).
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { deposit, withdraw, getCashInHandAccount, alignDrawerToCashInHand, ensureShopDrawerSession } = require('./accounts');
const { currentTerminalId, emitActorEvent } = require('../services/actorContext');

const router = express.Router();
router.use(authMiddleware);

const CASH_IN_TYPES = ['cash_sale', 'customer_payment', 'purchase_return', 'cash_in'];
const CASH_OUT_TYPES = ['cash_purchase', 'cash_return', 'supplier_payment', 'expense', 'cash_out'];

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

function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

// Align Cash in Hand to a counted drawer figure (opening float / closing
// count) with one audited account movement. These reference types are
// excluded from drawer mirroring in accounts.js — the account is being
// aligned TO the drawer, so mirroring would double-count.
async function alignCashInHandTo(conn, target, refType, description, userId) {
  const account = await getCashInHandAccount(conn);
  if (!account) return null;
  const delta = r2(Number(target) - Number(account.current_balance));
  if (Math.abs(delta) < 0.01) return null;
  return delta > 0
    ? deposit(conn, account, delta, refType, null, description, userId)
    : withdraw(conn, account, Math.abs(delta), refType, null, description, userId, { allowNegative: true });
}

async function cashInHandBalance(conn) {
  const account = await getCashInHandAccount(conn);
  return account ? r2(account.current_balance) : null;
}

function durationLabel(openedAt, closedAt) {
  const start = new Date(openedAt).getTime();
  const end = closedAt ? new Date(closedAt).getTime() : Date.now();
  if (Number.isNaN(start) || end < start) return null;
  const mins = Math.floor((end - start) / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} minute${m === 1 ? '' : 's'}`;
  return `${h} hour${h === 1 ? '' : 's'} ${m} minute${m === 1 ? '' : 's'}`;
}

// Port of CashDrawerService::getSessionSummary.
async function sessionSummary(conn, session) {
  const [txns] = await conn.query(
    'SELECT id, session_id, type, reference_type, amount FROM cash_drawer_transactions WHERE session_id = ?',
    [session.id]);
  const sum = (pred) => r2(txns.filter(pred).reduce((s, t) => s + Number(t.amount || 0), 0));
  const cashSales = sum((t) => t.type === 'cash_sale');
  const cashReturns = sum((t) => t.type === 'cash_return');
  const cashPurchases = sum((t) => t.type === 'cash_purchase');
  const purchaseReturns = sum((t) => t.type === 'purchase_return');
  const customerPayments = sum((t) => t.type === 'customer_payment');
  const supplierPayments = sum((t) => t.type === 'supplier_payment');
  const cashIn = sum((t) => t.type === 'cash_in');
  const expenses = sum((t) => t.type === 'expense'
    || (t.type === 'cash_out' && (t.reference_type === 'expense')));
  const staffAdvances = sum((t) => t.type === 'cash_out'
    && (t.reference_type === 'employee_advance'));
  const cashOut = sum((t) => t.type === 'cash_out'
    && t.reference_type !== 'expense' && t.reference_type !== 'employee_advance');
  const totalCashIn = r2(cashSales + customerPayments + purchaseReturns + cashIn);
  const totalCashOut = r2(cashPurchases + cashReturns + supplierPayments + expenses + staffAdvances + cashOut);
  const [uRows] = await conn.query('SELECT id, name FROM users WHERE id = ? LIMIT 1', [session.user_id]);
  return {
    session_id: session.id,
    status: session.status,
    opened_at: session.opened_at,
    closed_at: session.closed_at,
    duration: durationLabel(session.opened_at, session.closed_at),
    user: uRows[0] ? { id: uRows[0].id, name: uRows[0].name } : null,
    opening_balance: Number(session.opening_balance || 0),
    cash_sales: cashSales,
    cash_returns: cashReturns,
    cash_purchases: cashPurchases,
    purchase_returns: purchaseReturns,
    customer_payments: customerPayments,
    supplier_payments: supplierPayments,
    expenses,
    staff_advances: staffAdvances,
    manual_cash_in: cashIn,
    manual_cash_out: cashOut,
    total_cash_in: totalCashIn,
    total_cash_out: totalCashOut,
    expected_balance: r2(Number(session.opening_balance || 0) + totalCashIn - totalCashOut),
    actual_balance: session.closing_balance_actual === null ? null : Number(session.closing_balance_actual),
    difference: Number(session.difference || 0),
    notes: session.notes,
    transactions_count: txns.length,
  };
}

// Port of CashDrawerService::recalculateExpectedBalance.
async function recalcExpected(conn, session) {
  const [rows] = await conn.query(
    `SELECT
       COALESCE(SUM(CASE WHEN type IN (${CASH_IN_TYPES.map(() => '?').join(',')}) THEN amount ELSE 0 END), 0) AS cash_in,
       COALESCE(SUM(CASE WHEN type IN (${CASH_OUT_TYPES.map(() => '?').join(',')}) THEN amount ELSE 0 END), 0) AS cash_out
     FROM cash_drawer_transactions WHERE session_id = ?`,
    [...CASH_IN_TYPES, ...CASH_OUT_TYPES, session.id]);
  const expected = r2(Number(session.opening_balance || 0) + Number(rows[0].cash_in) - Number(rows[0].cash_out));
  await conn.query('UPDATE cash_drawer_sessions SET closing_balance_expected = ? WHERE id = ?',
    [expected, session.id]);
  return expected;
}

// The one shop-wide open session, whoever opened it (oldest open wins;
// ensureShopDrawerSession heals legacy multi-open data inside a tx).
async function getCurrentSession(conn) {
  const [rows] = await conn.query(
    "SELECT * FROM cash_drawer_sessions WHERE status = 'open' ORDER BY opened_at ASC, id ASC LIMIT 1");
  return rows[0] || null;
}

async function getLastClosedSession(conn) {
  const [rows] = await conn.query(
    "SELECT * FROM cash_drawer_sessions WHERE status = 'closed' ORDER BY closed_at DESC, id DESC LIMIT 1");
  return rows[0] || null;
}

async function enrichTransactionsWithRefs(conn, txns) {
  if (!txns.length) return txns;
  const saleIds = new Set();
  const purchIds = new Set();
  const saleRetIds = new Set();
  const purchRetIds = new Set();
  const payIds = new Set();
  const expenseIds = new Set();
  const empAdvIds = new Set();
  const acctTxnIds = new Set();

  for (const t of txns) {
    const rt = String(t.reference_type || '');
    const id = Number(t.reference_id);
    if (!id) continue;
    if (rt === 'sale_invoice' || rt.endsWith('SaleInvoice')) saleIds.add(id);
    else if (rt === 'purchase_invoice' || rt.endsWith('PurchaseInvoice')) purchIds.add(id);
    else if (rt === 'sale_return' || rt.endsWith('SaleReturn')) saleRetIds.add(id);
    else if (rt === 'purchase_return' || rt.endsWith('PurchaseReturn')) purchRetIds.add(id);
    else if (rt === 'payment' || rt.endsWith('Payment')) payIds.add(id);
    // SWEEP2-A2-BUG-01: Expense / EmployeeAdvance / account_transfer /
    // account_adjustment refs were left unenriched (null label/party/total).
    else if (rt === 'expense' || rt.endsWith('Expense')) expenseIds.add(id);
    else if (rt === 'employee_advance' || rt.endsWith('EmployeeAdvance')) empAdvIds.add(id);
    else if (rt === 'account_transfer' || rt === 'account_adjustment') acctTxnIds.add(id);
  }

  const mapBy = async (ids, sql) => {
    const m = new Map();
    if (!ids.size) return m;
    const arr = Array.from(ids);
    const placeholders = arr.map(() => '?').join(',');
    const [rows] = await conn.query(sql.replace('__IDS__', placeholders), arr);
    for (const r of rows) m.set(Number(r.id), r);
    return m;
  };

  const [sales, purchs, saleRets, purchRets, pays, expenses, empAdvs, acctTxns] = await Promise.all([
    mapBy(saleIds, 'SELECT si.id, si.posted_number, si.total, c.name AS party_name FROM sale_invoices si LEFT JOIN customers c ON c.id = si.customer_id WHERE si.id IN (__IDS__)'),
    mapBy(purchIds, 'SELECT pi.id, pi.posted_number, pi.total_amount AS total, s.name AS party_name FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id WHERE pi.id IN (__IDS__)'),
    mapBy(saleRetIds, 'SELECT sr.id, sr.posted_number, sr.total, c.name AS party_name FROM sale_returns sr LEFT JOIN customers c ON c.id = sr.customer_id WHERE sr.id IN (__IDS__)'),
    mapBy(purchRetIds, 'SELECT pr.id, pr.posted_number, pr.total, s.name AS party_name FROM purchase_returns pr LEFT JOIN suppliers s ON s.id = pr.supplier_id WHERE pr.id IN (__IDS__)'),
    mapBy(payIds, "SELECT p.id, p.amount AS total, COALESCE(c.name, s.name) AS party_name FROM payments p LEFT JOIN customers c ON c.id = p.party_id AND p.party_type = 'customer' LEFT JOIN suppliers s ON s.id = p.party_id AND p.party_type = 'supplier' WHERE p.id IN (__IDS__)"),
    // SWEEP2-A2-BUG-01: expense / advance / account-transaction lookups.
    mapBy(expenseIds, 'SELECT id, expense_number, amount AS total, payee FROM expenses WHERE id IN (__IDS__)'),
    mapBy(empAdvIds, 'SELECT ea.id, ea.advance_number, ea.amount AS total, e.name AS party_name FROM employee_advances ea LEFT JOIN employees e ON e.id = ea.employee_id WHERE ea.id IN (__IDS__)'),
    mapBy(acctTxnIds, 'SELECT id, type, amount AS total, description FROM account_transactions WHERE id IN (__IDS__)'),
  ]);

  return txns.map((t) => {
    const rt = String(t.reference_type || '');
    const id = Number(t.reference_id);
    let reference_label = null;
    let party_name = null;
    let invoice_total = null;
    let reference_url = null;

    if (id && (rt === 'sale_invoice' || rt.endsWith('SaleInvoice'))) {
      const r = sales.get(id);
      reference_label = r?.posted_number || `SI-#${id}`;
      party_name = r?.party_name || null;
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : null;
      reference_url = `/sale-invoices/${id}`;
    } else if (id && (rt === 'purchase_invoice' || rt.endsWith('PurchaseInvoice'))) {
      const r = purchs.get(id);
      reference_label = r?.posted_number || `PI-#${id}`;
      party_name = r?.party_name || null;
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : null;
      reference_url = `/purchase-invoices/${id}`;
    } else if (id && (rt === 'sale_return' || rt.endsWith('SaleReturn'))) {
      const r = saleRets.get(id);
      reference_label = r?.posted_number || `SR-#${id}`;
      party_name = r?.party_name || null;
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : null;
      reference_url = `/sale-returns/${id}`;
    } else if (id && (rt === 'purchase_return' || rt.endsWith('PurchaseReturn'))) {
      const r = purchRets.get(id);
      reference_label = r?.posted_number || `PR-#${id}`;
      party_name = r?.party_name || null;
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : null;
      reference_url = `/purchase-returns/${id}`;
    } else if (id && (rt === 'payment' || rt.endsWith('Payment'))) {
      const r = pays.get(id);
      reference_label = `PMT-#${id}`;
      party_name = r?.party_name || null;
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : null;
      reference_url = t.type === 'customer_payment' ? '/customer-ledger' : '/supplier-ledger';
    } else if (id && (rt === 'expense' || rt.endsWith('Expense'))) {
      // SWEEP2-A2-BUG-01: labels/party/totals match the drawer page's
      // resolveTxnReference fallback, now with the real expense behind them.
      // When the expense itself was deleted (old TEST rows), the txn's own
      // amount is the cash that moved, so it stands in as the total.
      const r = expenses.get(id);
      reference_label = r?.expense_number || `EXP-#${id}`;
      party_name = r?.payee || 'Shop Expense';
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : Number(t.amount);
      reference_url = '/expenses';
    } else if (id && (rt === 'employee_advance' || rt.endsWith('EmployeeAdvance'))) {
      const r = empAdvs.get(id);
      reference_label = r?.advance_number || `ADV-#${id}`;
      party_name = r?.party_name || 'Staff Advance';
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : Number(t.amount);
      reference_url = '/hr-payroll?tab=advances';
    } else if (id && rt === 'account_transfer') {
      const r = acctTxns.get(id);
      reference_label = `TRF-#${id}`;
      party_name = r?.description || 'Treasury Transfer';
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : Number(t.amount);
      reference_url = '/accounts';
    } else if (id && rt === 'account_adjustment') {
      const r = acctTxns.get(id);
      reference_label = `ADJ-#${id}`;
      party_name = r?.description || 'Account Adjustment';
      invoice_total = r?.total !== undefined && r?.total !== null ? Number(r.total) : Number(t.amount);
      reference_url = '/accounts';
    }

    return {
      ...t,
      reference_label,
      party_name,
      invoice_total,
      reference_url,
    };
  });
}

async function loadSessionWithTxns(conn, id) {
  const [rows] = await conn.query('SELECT * FROM cash_drawer_sessions WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const session = rows[0];
  const [uRows] = await conn.query('SELECT id, name, email FROM users WHERE id = ? LIMIT 1', [session.user_id]);
  const [txns] = await conn.query(
    `SELECT t.*, u.id AS u_id, u.name AS u_name
     FROM cash_drawer_transactions t LEFT JOIN users u ON u.id = t.user_id
     WHERE t.session_id = ? ORDER BY t.created_at ASC, t.id ASC`, [id]);
  session.user = uRows[0] || null;
  const mapped = txns.map((t) => ({
    ...t,
    user: t.u_id ? { id: t.u_id, name: t.u_name } : null,
    u_id: undefined, u_name: undefined,
  }));
  session.transactions = await enrichTransactionsWithRefs(conn, mapped);
  return session;
}

// GET /api/cash-drawer/current
router.get('/cash-drawer/current',
  requirePerm('cash-drawer.view', 'cash-drawer.open', 'cash-drawer.close', 'cash-drawer.transaction',
    'sale-invoice.create', 'barcode-pos.view', 'barcode-pos.create'),
  async (req, res, next) => {
    try {
      const summaryOnly = req.query.summary_only === 'true' || req.query.summary_only === '1';
      // One shop-wide session: heal legacy multi-open data and any
      // pre-sync divergence so every user sees the same drawer, agreeing
      // with Cash in Hand on sight (audited rows; closed history kept).
      let session = await withTx(async (conn) => {
        const shop = await ensureShopDrawerSession(conn);
        if (shop) await alignDrawerToCashInHand(conn, shop, req.user.id);
        return shop;
      });
      if (!session) {
        const lastClosed = await getLastClosedSession(pool);
        return res.json({
          is_open: false,
          session: null,
          summary: null,
          last_closed_session: summaryOnly ? null : serialize(lastClosed),
          last_closed_summary: (summaryOnly || !lastClosed) ? null : await sessionSummary(pool, lastClosed),
          cash_in_hand_balance: await cashInHandBalance(pool),
        });
      }
      session = await getCurrentSession(pool) || session;
      const summary = await sessionSummary(pool, session);
      if (summaryOnly) {
        return res.json({ is_open: true, session: null, summary, cash_in_hand_balance: await cashInHandBalance(pool) });
      }
      const full = await loadSessionWithTxns(pool, session.id);
      return res.json({ is_open: true, session: serialize(full), summary, cash_in_hand_balance: await cashInHandBalance(pool) });
    } catch (e) { next(e); }
  });

// GET /api/cash-drawer/session/:id
router.get('/cash-drawer/session/:id', requirePerm('cash-drawer.view'), async (req, res, next) => {
  try {
    const session = await loadSessionWithTxns(pool, req.params.id);
    if (!session) return res.status(404).json({ message: 'Not found' });
    const summary = await sessionSummary(pool, session);
    res.json({ session: serialize(session), summary, transactions: serialize(session.transactions) });
  } catch (e) { next(e); }
});

// POST /api/cash-drawer/open
router.post('/cash-drawer/open', requirePerm('cash-drawer.open'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    // Opening float is the counted cash; it may be negative on the books
    // when Cash in Hand is negative and stored cash has not been introduced
    // yet (Malik, 2026-12-12) — the drawer and Cash in Hand must agree.
    if (data.opening_balance === undefined || data.opening_balance === null || data.opening_balance === ''
      || Number.isNaN(Number(data.opening_balance))) {
      errors.opening_balance = ['The opening balance field is required and must be a number.'];
    }
    if (data.notes !== undefined && data.notes !== null && String(data.notes).length > 500) {
      errors.notes = ['The notes must not be greater than 500 characters.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      // One shop-wide session: if the drawer is already open (by anyone),
      // hand back THAT session — never create a second, and never align
      // Cash in Hand to a second user's float. The submitted opening
      // balance is ignored in that case.
      const existing = await ensureShopDrawerSession(conn);
      if (existing) {
        await alignDrawerToCashInHand(conn, existing, req.user.id);
        return { id: existing.id, alreadyOpen: true };
      }
      const opening = r2(Number(data.opening_balance));
      const [ins] = await conn.query(
        `INSERT INTO cash_drawer_sessions
           (user_id, terminal_id, opened_at, status, opening_balance, closing_balance_expected, closing_balance_actual, difference, notes)
         VALUES (?, ?, NOW(), 'open', ?, ?, NULL, 0, ?)`,
        [req.user.id, currentTerminalId(), opening, opening, data.notes ?? null]);
      await emitActorEvent(conn, {
        action: 'drawer_open', entityType: 'cash_drawer_session', entityId: ins.insertId,
        detail: { opening_balance: opening },
      });
      // Counted float is the physical truth at open: align Cash in Hand to
      // it (cash introduced/removed, audited).
      await alignCashInHandTo(conn, opening, 'cash_drawer_open',
        'Cash drawer opened — Cash in Hand aligned to opening float', req.user.id);
      return { id: ins.insertId, alreadyOpen: false };
    });
    const session = await loadSessionWithTxns(pool, result.id);
    const summary = await sessionSummary(pool, session);
    if (result.alreadyOpen) {
      const opener = session.user?.name || 'another user';
      return res.status(200).json({
        message: `Cash drawer is already open (opened by ${opener}). You are using the shop session.`,
        already_open: true, session: serialize(session), summary,
      });
    }
    res.status(201).json({ message: 'Cash drawer opened successfully.', session: serialize(session), summary });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/cash-drawer/transaction
router.post('/cash-drawer/transaction', requirePerm('cash-drawer.transaction'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!['cash_in', 'cash_out'].includes(data.type)) errors.type = ['The selected type is invalid.'];
    if (data.amount === undefined || data.amount === null || data.amount === ''
      || Number.isNaN(Number(data.amount)) || Number(data.amount) < 0.01) {
      errors.amount = ['The amount field is required and must be at least 0.01.'];
    }
    if (!data.notes || String(data.notes).trim() === '') errors.notes = ['The notes field is required.'];
    else if (String(data.notes).length > 255) errors.notes = ['The notes must not be greater than 255 characters.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      const session = await ensureShopDrawerSession(conn);
      if (!session) {
        const e = new Error('No active drawer');
        e.status = 422;
        e.body = { message: 'No active cash drawer is open. Please open the drawer first.' };
        throw e;
      }
      const [locked] = await conn.query(
        'SELECT * FROM cash_drawer_sessions WHERE id = ? FOR UPDATE', [session.id]);
      if (!locked.length || locked[0].status !== 'open') {
        const e = new Error('No active drawer');
        e.status = 422;
        e.body = { message: 'No active cash drawer is open. Please open the drawer first.' };
        throw e;
      }
      const account = await getCashInHandAccount(conn);
      if (!account) {
        const e = new Error('No Cash in Hand account');
        e.status = 422;
        e.body = { message: 'Cash in Hand account not found.' };
        throw e;
      }
      // Post through Cash in Hand; the account movement mirrors into this
      // drawer session exactly once (accounts.js mirrorDrawerMovement), so
      // a payout/deposit moves both sides together. A payout may take the
      // book balance negative, like a purchase invoice (stored cash can be
      // introduced later) — no snag at the counter.
      const amount = r2(Math.abs(Number(data.amount)));
      if (data.type === 'cash_in') {
        await deposit(conn, account, amount, 'cash_drawer_manual', null, data.notes, req.user.id);
      } else {
        await withdraw(conn, account, amount, 'cash_drawer_manual', null, data.notes, req.user.id, { allowNegative: true });
      }
      await recalcExpected(conn, locked[0]);
      await emitActorEvent(conn, {
        action: data.type === 'cash_in' ? 'drawer_deposit' : 'drawer_payout',
        entityType: 'cash_drawer_session', entityId: session.id,
        detail: { amount, notes: data.notes },
      });
      const [tRows] = await conn.query(
        'SELECT * FROM cash_drawer_transactions WHERE session_id = ? ORDER BY id DESC LIMIT 1', [session.id]);
      const [fresh] = await conn.query('SELECT * FROM cash_drawer_sessions WHERE id = ? LIMIT 1', [session.id]);
      return { txn: tRows[0], session: fresh[0] };
    });
    const summary = await sessionSummary(pool, result.session);
    res.json({
      message: (data.type === 'cash_in' ? 'Cash in' : 'Cash out') + ' recorded successfully.',
      transaction: serialize({ ...result.txn, user: { id: req.user.id, name: req.user.name } }),
      summary,
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/cash-drawer/close
router.post('/cash-drawer/close', requirePerm('cash-drawer.close'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (data.closing_balance_actual === undefined || data.closing_balance_actual === null || data.closing_balance_actual === ''
      || Number.isNaN(Number(data.closing_balance_actual)) || Number(data.closing_balance_actual) < 0) {
      errors.closing_balance_actual = ['The closing balance actual field is required and must be at least 0.'];
    }
    if (data.notes !== undefined && data.notes !== null && String(data.notes).length > 500) {
      errors.notes = ['The notes must not be greater than 500 characters.'];
    }
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await withTx(async (conn) => {
      // One shop-wide session: any user holding cash-drawer.close may close
      // it with a count, whoever opened it (permission unchanged — the
      // route still requires cash-drawer.close). Legacy extras heal first.
      let session = await ensureShopDrawerSession(conn);
      if (data.session_id && session && Number(data.session_id) !== Number(session.id)) {
        const [rows] = await conn.query(
          'SELECT * FROM cash_drawer_sessions WHERE id = ? LIMIT 1', [data.session_id]);
        const e = new Error(rows.length ? 'Already closed' : 'No active drawer');
        e.status = 422;
        e.body = rows.length
          ? { message: 'This cash drawer session has already been closed.', errors: { session: ['This cash drawer session has already been closed.'] } }
          : { message: 'No active cash drawer session is open to close.' };
        throw e;
      }
      if (!session) {
        const e = new Error('No active drawer');
        e.status = 422;
        e.body = { message: 'No active cash drawer session is open to close.' };
        throw e;
      }
      const [locked] = await conn.query(
        'SELECT * FROM cash_drawer_sessions WHERE id = ? FOR UPDATE', [session.id]);
      session = locked[0] || null;
      if (!session || session.status !== 'open') {
        const e = new Error('Already closed');
        e.status = 422;
        e.body = { message: 'This cash drawer session has already been closed.', errors: { session: ['This cash drawer session has already been closed.'] } };
        throw e;
      }
      // Heal any divergence first so expected/variance are against the
      // Cash in Hand truth, then count.
      await alignDrawerToCashInHand(conn, session, req.user.id);
      const expected = await recalcExpected(conn, session);
      const actual = r2(Number(data.closing_balance_actual));
      const difference = r2(actual - expected);
      const notes = [session.notes, data.notes].filter((n) => n && String(n).trim() !== '').join('\n') || null;
      await conn.query(
        `UPDATE cash_drawer_sessions
         SET status = 'closed', closed_at = NOW(), closing_balance_expected = ?, closing_balance_actual = ?, difference = ?, notes = ?
         WHERE id = ?`,
        [expected, actual, difference, notes, session.id]);
      // Counted cash is the physical truth at close: align Cash in Hand to
      // it (variance above stays exact and audited). This was the one shop
      // session, so alignment always applies.
      await alignCashInHandTo(conn, actual, 'cash_drawer_close',
        'Cash drawer closed — Cash in Hand aligned to counted cash', req.user.id);
      await emitActorEvent(conn, {
        action: 'drawer_close', entityType: 'cash_drawer_session', entityId: session.id,
        detail: { expected, actual, difference },
      });
      return session.id;
    });
    const session = await loadSessionWithTxns(pool, result);
    const summary = await sessionSummary(pool, session);
    res.json({ message: 'Cash drawer closed successfully.', session: serialize(session), summary });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/cash-drawer/history
router.get('/cash-drawer/history', requirePerm('cash-drawer.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 15, 100);
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match the session
    // user's name or the session notes.
    const searchSql = String(req.query.search || '').trim() !== ''
      ? ` WHERE (u.name LIKE ? OR s.notes LIKE ?)` : '';
    const searchParams = String(req.query.search || '').trim() !== ''
      ? [`%${String(req.query.search).trim()}%`, `%${String(req.query.search).trim()}%`] : [];
    const [[cnt]] = await pool.query(
      `SELECT COUNT(*) AS n FROM cash_drawer_sessions s LEFT JOIN users u ON u.id = s.user_id${searchSql}`,
      searchParams);
    const [rows] = await pool.query(
      `SELECT s.*, u.id AS u_id, u.name AS u_name,
              (SELECT COUNT(*) FROM cash_drawer_transactions t WHERE t.session_id = s.id) AS transactions_count,
              (SELECT COALESCE(SUM(t.amount), 0) FROM cash_drawer_transactions t
                WHERE t.session_id = s.id AND t.type IN ('cash_sale','customer_payment','purchase_return','cash_in')) AS total_cash_in,
              (SELECT COALESCE(SUM(t.amount), 0) FROM cash_drawer_transactions t
                WHERE t.session_id = s.id AND t.type IN ('cash_purchase','supplier_payment','cash_return','expense','cash_out')) AS total_cash_out
       FROM cash_drawer_sessions s LEFT JOIN users u ON u.id = s.user_id
       ${searchSql}
       ORDER BY s.id DESC LIMIT ? OFFSET ?`,
      [...searchParams, perPage, offset]);
    const out = rows.map((r) => ({
      ...r,
      user: r.u_id ? { id: r.u_id, name: r.u_name } : null,
      transactions_count: Number(r.transactions_count),
      total_cash_in: Number(r.total_cash_in),
      total_cash_out: Number(r.total_cash_out),
      u_id: undefined, u_name: undefined,
    }));
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

module.exports = router;
