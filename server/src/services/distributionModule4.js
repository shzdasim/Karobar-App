// Distribution Module 4 (2026-12-27, Malik-approved design + decisions):
// Period Close/Lock, Principal Excel Pack, Urdu print data.
//
// MONEY RULES (core, test-pinned):
// - Close posts NOTHING: no journal, no balance change. It snapshots
//   closing balances (receivable / payable / stock at cost / cash+bank
//   / claims waiting) and locks the period. Opening = closing by
//   construction; if the wizard's expected totals no longer match the
//   server recompute, close is BLOCKED (mismatch = stale screen/bug).
// - Lock policy Off (default) / Warn / Enforce — enforcement lives in
//   services/periodLock.js on every dated posting path.
// - Unlock: manager PIN (operator_pins, Admin/Manager or period.unlock
//   holder) + reason, audited with before/after snapshots. Re-close
//   runs the same checklist + balance match.
// - Year close requires all 12 months closed; archive is a view/state,
//   data is never deleted or moved.
// - Excel pack definitions = Module 2 group-by (Net = Gross -
//   Discount - Returns, bonus separate never in amount, stock at cost,
//   claims waiting = Sent+Approved unsettled). Recovery sheet off by
//   default. Share is manual only; auto-send OFF, reminder only.
// - Urdu print: product names English exactly as on pack, English
//   digits, customer Urdu name/address optional (empty = English name
//   inside the Urdu bill, bill never breaks), CNIC never prints.
'use strict';

const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');
const periodLock = require('./periodLock');
const { buildXlsx } = require('./xlsxWriter');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const r3 = (v) => Math.round(n(v) * 1000) / 1000;
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
function fail(status, message, errors, extra) {
  const e = new Error(message);
  e.status = status;
  e.body = { message, ...(errors ? { errors } : {}), ...(extra || {}) };
  throw e;
}
const vfail = (field, message) => fail(422, message, { [field]: [message] });
const cleanStr = (v, max = 255) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s.slice(0, max);
};
const addDays = (dateStr, days) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const daysBetween = (a, b) => Math.floor(
  (Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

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
async function requireDistributionMode(conn = pool) {
  const m2 = require('./distributionModule2');
  return m2.requireDistributionMode(conn);
}

// ============================ BALANCES ============================
// Same definitions as the existing reports (reports.js operational
// metrics + Module 2 stock/claims), so the snapshot reconciles with
// what the shop already sees.
async function receivableTotal(conn) {
  const [walkIn] = await conn.query(
    `SELECT id FROM customers WHERE UPPER(name) LIKE '%WALK-IN%' OR UPPER(name) LIKE '%WALK IN%'
      OR UPPER(name) LIKE '%WALK_IN%' OR UPPER(name) LIKE '%WALKIN%'`).catch(() => [[]]);
  const walkInIds = walkIn.map((r) => r.id);
  const notIn = walkInIds.length
    ? ` AND cl.customer_id NOT IN (${walkInIds.map(() => '?').join(',')})` : '';
  const [invRows] = await conn.query(
    `SELECT cl.customer_id,
            COALESCE(SUM(cl.invoice_total), 0) AS total_inv,
            COALESCE(SUM(CASE WHEN si.id IS NOT NULL
              THEN LEAST(COALESCE(cl.invoice_total, 0), GREATEST(COALESCE(si.total_receive, 0), 0))
              WHEN COALESCE(cl.total_received, 0) < COALESCE(cl.invoice_total, 0)
              THEN COALESCE(cl.total_received, 0) ELSE COALESCE(cl.invoice_total, 0) END), 0)
              AS received_on_inv
       FROM customer_ledgers cl
       LEFT JOIN sale_invoices si ON si.id = cl.sale_invoice_id
      WHERE cl.customer_id IS NOT NULL AND cl.entry_type IN ('invoice', 'manual')
        AND (cl.sale_invoice_id IS NULL OR si.status IS NULL OR si.status != 'reversed')${notIn}
      GROUP BY cl.customer_id`, walkInIds).catch(() => [[]]);
  const [payRows] = await conn.query(
    `SELECT cl.customer_id,
            COALESCE(SUM(CASE WHEN cl.money_direction = 'paid'
              THEN -GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0))
              ELSE GREATEST(0, COALESCE(cl.credited_amount, 0) - COALESCE(pay.allocated_amount, 0))
              END), 0) AS total_credited
       FROM customer_ledgers cl
       LEFT JOIN payments pay ON pay.id = cl.payment_id
      WHERE cl.customer_id IS NOT NULL AND cl.entry_type = 'payment'
        AND (pay.status IS NULL OR pay.status != 'reversed')${notIn}
      GROUP BY cl.customer_id`, walkInIds).catch(() => [[]]);
  const payMap = new Map(payRows.map((r) => [r.customer_id, n(r.total_credited)]));
  const invByCustomer = new Map(invRows.map((inv) => [inv.customer_id, inv]));
  let total = 0;
  for (const customerId of new Set([...invByCustomer.keys(), ...payMap.keys()])) {
    const inv = invByCustomer.get(customerId);
    const net = (inv ? n(inv.total_inv) - n(inv.received_on_inv) : 0)
      - (payMap.get(customerId) || 0);
    if (net > 0) total = r2(total + net);
  }
  return r2(total);
}

async function payableTotal(conn) {
  const [ledgerSupIds] = await conn.query(
    'SELECT DISTINCT supplier_id FROM supplier_ledgers WHERE supplier_id IS NOT NULL')
    .catch(() => [[]]);
  const [creditInvSupIds] = await conn.query(
    `SELECT DISTINCT supplier_id FROM purchase_invoices
      WHERE invoice_type = 'credit' AND supplier_id IS NOT NULL
        AND (status IS NULL OR status != 'reversed')`).catch(() => [[]]);
  const supplierIds = [...new Set(
    [...ledgerSupIds, ...creditInvSupIds].map((r) => Number(r.supplier_id)).filter((x) => x > 0))];
  if (!supplierIds.length) return 0;
  const inList = supplierIds.map(() => '?').join(',');
  const [ledgerRows] = await conn.query(
    `SELECT sl.*, pi.total_amount AS pi_total_amount, pi.total_paid AS pi_total_paid,
            pi.status AS pi_status
       FROM supplier_ledgers sl
       LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
      WHERE sl.supplier_id IN (${inList})`, supplierIds).catch(() => [[]]);
  const linkedInvIds = [...new Set(ledgerRows.map((r) => r.purchase_invoice_id).filter(Boolean))];
  const [unlinked] = await conn.query(
    `SELECT id, supplier_id, total_amount, total_paid FROM purchase_invoices
      WHERE supplier_id IN (${inList}) AND invoice_type = 'credit'
        AND (status IS NULL OR status != 'reversed')`, supplierIds).catch(() => [[]]);
  const allInvIds = [...new Set([...linkedInvIds, ...unlinked.map((u) => u.id)])];
  let allocated = {};
  if (allInvIds.length) {
    const [rows] = await conn.query(
      `SELECT pa.invoice_id, COALESCE(SUM(pa.amount), 0) AS total_allocated
         FROM payment_allocations pa JOIN payments p ON p.id = pa.payment_id
        WHERE pa.invoice_type = 'purchase_invoice'
          AND pa.invoice_id IN (${allInvIds.map(() => '?').join(',')})
          AND p.status = 'posted' GROUP BY pa.invoice_id`, allInvIds).catch(() => [[]]);
    allocated = Object.fromEntries(rows.map((r) => [r.invoice_id, n(r.total_allocated)]));
  }
  let grand = 0;
  for (const sid of supplierIds) {
    let totalInvoiced = 0; let paidOnInvoice = 0; let paymentsDebited = 0;
    for (const row of ledgerRows.filter((r) => Number(r.supplier_id) === sid)) {
      if (row.entry_type === 'invoice' && row.purchase_invoice_id) {
        if (row.pi_status === 'reversed') continue;
        const invTotal = n(row.pi_total_amount ?? row.invoice_total);
        const rawPaid = n(row.pi_total_paid ?? row.total_paid);
        paidOnInvoice += Math.max(0, Math.min(rawPaid - (allocated[row.purchase_invoice_id] || 0), invTotal));
        totalInvoiced += invTotal;
      } else if (row.entry_type === 'invoice' || row.entry_type === 'manual') {
        const invTotal = n(row.invoice_total);
        totalInvoiced += invTotal;
        paidOnInvoice += Math.min(n(row.total_paid), invTotal);
      } else if (row.entry_type === 'payment') {
        paymentsDebited += n(row.debited_amount);
      }
    }
    for (const u of unlinked.filter(
      (x) => Number(x.supplier_id) === sid && !linkedInvIds.includes(x.id))) {
      const uTotal = n(u.total_amount);
      paidOnInvoice += Math.max(0, Math.min(n(u.total_paid) - (allocated[u.id] || 0), uTotal));
      totalInvoiced += uTotal;
    }
    const net = (totalInvoiced - paidOnInvoice) - paymentsDebited;
    if (net > 0) grand = r2(grand + net);
  }
  return r2(grand);
}

const EFFECTIVE_COST = `CASE WHEN COALESCE(p.avg_price, 0) > 0 THEN p.avg_price
  WHEN COALESCE(p.unit_purchase_price, 0) > 0 THEN p.unit_purchase_price
  WHEN COALESCE(p.pack_size, 0) > 0 THEN p.pack_purchase_price / p.pack_size ELSE 0 END`;

async function computeBalances(conn = pool) {
  const [receivable, payable] = await Promise.all([
    receivableTotal(conn), payableTotal(conn),
  ]);
  const [[stock]] = await conn.query(
    `SELECT COALESCE(SUM(p.quantity), 0) AS qty,
            COALESCE(SUM(p.quantity * (${EFFECTIVE_COST})), 0) AS value,
            COUNT(*) AS products
       FROM products p WHERE COALESCE(p.quantity, 0) > 0`).catch(() => [[{}]]);
  const [accounts] = await conn.query(
    `SELECT id, name, type, COALESCE(current_balance, 0) AS current_balance
       FROM accounts WHERE is_active = 1 ORDER BY type, name`).catch(() => [[]]);
  const cash = r2(accounts.filter((a) => a.type === 'cash')
    .reduce((s, a) => s + n(a.current_balance), 0));
  const bank = r2(accounts.filter((a) => a.type !== 'cash')
    .reduce((s, a) => s + n(a.current_balance), 0));
  const [[claims]] = await conn.query(
    `SELECT COUNT(*) AS c,
            COALESCE(SUM(GREATEST(expected_amount - settled_amount, 0)), 0) AS waiting
       FROM distribution_claims WHERE status IN ('sent', 'approved')`).catch(() => [[{}]]);
  return {
    receivable: r2(receivable),
    payable: r2(payable),
    stock_value: r2(stock?.value),
    stock_qty: r3(stock?.qty),
    stock_products: Number(stock?.products || 0),
    cash,
    bank,
    cash_bank: r2(cash + bank),
    claims_waiting: r2(claims?.waiting),
    claims_open_count: Number(claims?.c || 0),
    accounts: accounts.map((a) => ({
      id: Number(a.id), name: a.name, type: a.type,
      current_balance: r2(a.current_balance),
    })),
    computed_at: new Date().toISOString(),
  };
}

const BALANCE_KEYS = ['receivable', 'payable', 'stock_value', 'cash_bank', 'claims_waiting'];
function balanceRows(closing, opening) {
  const labels = {
    receivable: 'Customer receivable (udhar)',
    payable: 'Supplier payable',
    stock_value: 'Stock value at cost',
    cash_bank: 'Cash + bank',
    claims_waiting: 'Company claims waiting',
  };
  return BALANCE_KEYS.map((key) => ({
    key,
    label: labels[key],
    closing: r2(closing[key]),
    opening: r2(opening[key]),
    difference: r2(n(opening[key]) - n(closing[key])),
    matches: Math.abs(n(opening[key]) - n(closing[key])) <= 0.005,
  }));
}

// ============================ PERIOD CLOSE ============================
function serializePeriod(row) {
  if (!row) return null;
  let snapshot = null;
  try { snapshot = row.opening_snapshot ? JSON.parse(row.opening_snapshot) : null; } catch (_) { snapshot = null; }
  return {
    id: Number(row.id),
    period: row.period,
    period_label: periodLock.periodLabel(row.period),
    status: row.status,
    locked: row.status === 'closed',
    closed_by: row.closed_by ? Number(row.closed_by) : null,
    closed_at: row.closed_at || null,
    reopened_by: row.reopened_by ? Number(row.reopened_by) : null,
    reopened_at: row.reopened_at || null,
    unlock_authorized_by: row.unlock_authorized_by ? Number(row.unlock_authorized_by) : null,
    unlock_reason: row.unlock_reason || null,
    close_count: Number(row.close_count || 0),
    unlock_count: Number(row.unlock_count || 0),
    receivable_total: r2(row.receivable_total),
    payable_total: r2(row.payable_total),
    stock_value_total: r2(row.stock_value_total),
    cash_bank_total: r2(row.cash_bank_total),
    claims_waiting_total: r2(row.claims_waiting_total),
    opening_snapshot: snapshot,
    backup_ref: row.backup_ref || null,
    notes: row.notes || null,
  };
}

async function periodRow(conn, period) {
  const [rows] = await conn.query(
    'SELECT * FROM distribution_periods WHERE period = ? LIMIT 1', [period]);
  return rows[0] || null;
}

async function listPeriods(conn = pool, { year = null } = {}) {
  await periodLock.ensureModule4Schema().catch(() => {});
  const settings = await periodLock.loadModule4Settings(conn);
  let rows;
  if (year) {
    [rows] = await conn.query(
      'SELECT * FROM distribution_periods WHERE period LIKE ? ORDER BY period',
      [`${year}-%`]);
  } else {
    [rows] = await conn.query(
      'SELECT * FROM distribution_periods ORDER BY period DESC LIMIT 60');
  }
  const current = todayStr().slice(0, 7);
  const currentRow = await periodRow(conn, current).catch(() => null);
  return {
    periods: rows.map(serializePeriod),
    current_period: current,
    current_period_label: periodLock.periodLabel(current),
    current_locked: currentRow?.status === 'closed',
    policy: settings.period_lock_policy,
    settings,
  };
}

async function periodChecklist(conn, period) {
  if (!periodLock.isPeriod(period)) vfail('period', 'Choose a month like 2026-12.');
  await periodLock.ensureModule4Schema().catch(() => {});
  const settings = await periodLock.loadModule4Settings(conn);
  const { from, to } = periodLock.periodRange(period);
  const existing = await periodRow(conn, period);

  // Backup recency (required, must-fix when missing/stale).
  const [backups] = await conn.query(
    `SELECT id, filename, status, created_at FROM backup_logs
      WHERE status = 'completed' ORDER BY created_at DESC, id DESC LIMIT 1`)
    .catch(() => [[]]);
  const lastBackup = backups[0] || null;
  const backupAgeDays = lastBackup
    ? Math.max(0, daysBetween(dateOnly(lastBackup.created_at), todayStr())) : null;
  const backupOk = !!lastBackup && backupAgeDays <= settings.period_backup_max_age_days;

  // Day book counted: latest day close inside the period; difference
  // is shown plainly, never hidden (yellow carry-forward).
  const [dayCloses] = await conn.query(
    `SELECT close_date, expected_amount, counted_amount, difference, difference_posted
       FROM distribution_day_closes
      WHERE close_date >= ? AND close_date <= ? ORDER BY close_date DESC, id DESC`,
    [from, to]).catch(() => [[]]);
  const lastDayClose = dayCloses[0] || null;
  const dayDifference = r2(dayCloses.reduce((s, d) => s + n(d.difference), 0));

  // Claims open (carry forward, allowed) + recovery due (opening).
  const [[claims]] = await conn.query(
    `SELECT COUNT(*) AS c,
            COALESCE(SUM(GREATEST(expected_amount - settled_amount, 0)), 0) AS waiting
       FROM distribution_claims WHERE status IN ('draft', 'sent', 'approved')`)
    .catch(() => [[{}]]);
  let recoveryDue = 0; let recoveryCustomers = 0;
  try {
    const m2 = require('./distributionModule2');
    const sheet = await m2.recoverySheet(conn, { asOf: todayStr() });
    recoveryDue = r2(sheet.totals.total_due);
    recoveryCustomers = Number(sheet.totals.customer_count || 0);
  } catch (_) { /* recovery unavailable on a bare DB */ }

  // Stock count: optional by default; Settings can require a
  // finalized stocktake inside the period.
  const [stocktakes] = await conn.query(
    `SELECT id, reference_no, status, completed_at FROM stocktake_sessions
      WHERE status = 'finalized'
        AND substr(COALESCE(completed_at, created_at), 1, 10) >= ?
        AND substr(COALESCE(completed_at, created_at), 1, 10) <= ?
      ORDER BY id DESC LIMIT 1`, [from, to]).catch(() => [[]]);
  const stockCount = stocktakes[0] || null;
  const stockOk = !settings.period_stock_count_required || !!stockCount;

  const items = [
    {
      key: 'backup', label: 'Backup taken',
      status: backupOk ? 'done' : 'must_fix',
      detail: lastBackup
        ? `Last backup ${dateOnly(lastBackup.created_at)} (${backupAgeDays} day(s) ago)`
          + (backupOk ? '' : ` — older than ${settings.period_backup_max_age_days} day(s). Take a fresh backup first.`)
        : 'No completed backup found. Take a backup before closing.',
      last_backup_at: lastBackup?.created_at || null,
      backup_ref: lastBackup?.filename || null,
      age_days: backupAgeDays,
      max_age_days: settings.period_backup_max_age_days,
    },
    {
      key: 'day_book', label: 'Day book counted',
      status: lastDayClose ? (Math.abs(dayDifference) > 0.005 ? 'carry_forward' : 'done') : 'carry_forward',
      detail: lastDayClose
        ? `Last counted ${dateOnly(lastDayClose.close_date)}; difference Rs ${dayDifference.toLocaleString('en-US')}`
          + (Math.abs(dayDifference) > 0.005 ? ' (shown, carries forward — never hidden).' : '.')
        : 'No day-book count in this month. Count cash in Day/Cash Book, or close anyway — the difference stays visible.',
      last_close_date: lastDayClose ? dateOnly(lastDayClose.close_date) : null,
      difference: dayDifference,
      closes_in_period: dayCloses.length,
    },
    {
      key: 'claims', label: 'Company claims open',
      status: Number(claims?.c || 0) > 0 ? 'carry_forward' : 'done',
      detail: Number(claims?.c || 0) > 0
        ? `${claims.c} claim(s) open, Rs ${r2(claims.waiting).toLocaleString('en-US')} waiting — they carry forward unchanged.`
        : 'No open claims.',
      open_count: Number(claims?.c || 0),
      waiting_amount: r2(claims?.waiting),
    },
    {
      key: 'recovery', label: 'Recovery due',
      status: recoveryDue > 0 ? 'carry_forward' : 'done',
      detail: recoveryDue > 0
        ? `Rs ${recoveryDue.toLocaleString('en-US')} due from ${recoveryCustomers} customer(s) — carries as opening udhar.`
        : 'No recovery due.',
      total_due: recoveryDue,
      customer_count: recoveryCustomers,
    },
    {
      key: 'stock_count', label: settings.period_stock_count_required
        ? 'Stock count (required)' : 'Stock count (optional)',
      status: stockCount ? 'done' : (settings.period_stock_count_required ? 'must_fix' : 'carry_forward'),
      detail: stockCount
        ? `Stocktake ${stockCount.reference_no} finalized in this month.`
        : settings.period_stock_count_required
          ? 'Settings require a stock count before close. Finalize a stocktake in this month first.'
          : 'No stock count this month (optional). Any difference found later posts in the new month, never backdated.',
      required: settings.period_stock_count_required,
      stocktake_ref: stockCount?.reference_no || null,
    },
  ];
  return {
    period,
    period_label: periodLock.periodLabel(period),
    from, to,
    status: existing?.status || 'open',
    locked: existing?.status === 'closed',
    policy: settings.period_lock_policy,
    items,
    can_close: items.every((i) => i.status !== 'must_fix') && existing?.status !== 'closed',
    must_fix: items.filter((i) => i.status === 'must_fix').map((i) => i.key),
    backup_ref: lastBackup?.filename || null,
    settings,
  };
}

async function openingBalances(conn, period) {
  if (!periodLock.isPeriod(period)) vfail('period', 'Choose a month like 2026-12.');
  await periodLock.ensureModule4Schema().catch(() => {});
  const closing = await computeBalances(conn);
  // Opening = closing by construction (close posts nothing). The
  // wizard shows both columns; close re-checks the expected totals.
  const opening = { ...closing };
  const rows = balanceRows(closing, opening);
  return {
    period,
    period_label: periodLock.periodLabel(period),
    next_period: periodLock.nextPeriod(period),
    next_period_label: periodLock.periodLabel(periodLock.nextPeriod(period)),
    closing, opening, rows,
    matches: rows.every((r) => r.matches),
  };
}

async function verifyOwnPassword(conn, userId, password) {
  if (!password) return false;
  const [rows] = await conn.query(
    'SELECT id, password, status FROM users WHERE id = ? LIMIT 1', [userId]);
  const u = rows[0];
  if (!u || (u.status || 'active') !== 'active') return false;
  return bcrypt.compare(String(password), u.password);
}

// Manager PIN authorizer for unlock: operator_pins (module
// period_unlock / all / sale_invoice) owned by an active Admin,
// Manager, or period.unlock holder. Counter staff never unlock.
async function resolveUnlockPinAuthorizer(conn, pin) {
  const value = String(pin || '').trim();
  if (!/^\d{4}$/.test(value)) return null;
  let rows;
  try {
    [rows] = await conn.query(
      `SELECT owner_type, owner_id, pin_hash FROM operator_pins
        WHERE module IN ('period_unlock', 'all', 'sale_invoice')`);
  } catch (_) { return null; }
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await bcrypt.compare(value, row.pin_hash))) continue;
    let userId = null;
    if (row.owner_type === 'user') userId = Number(row.owner_id);
    else if (row.owner_type === 'employee') {
      const [emp] = await conn.query(
        'SELECT user_id FROM employees WHERE id = ? LIMIT 1', [row.owner_id]).catch(() => [[]]);
      userId = emp[0]?.user_id ? Number(emp[0].user_id) : null;
    }
    if (!userId) continue;
    const [urows] = await conn.query(
      'SELECT id, name, status FROM users WHERE id = ? LIMIT 1', [userId]);
    const u = urows[0];
    if (!u || (u.status || 'active') !== 'active') continue;
    const [roles] = await conn.query(
      `SELECT r.name FROM roles r JOIN model_has_roles mhr ON mhr.role_id = r.id
        WHERE mhr.model_type IN (?, ?) AND mhr.model_id = ?`,
      ['App\\Models\\User', 'AppModelsUser', userId]).catch(() => [[]]);
    if (roles.some((r) => ['Admin', 'admin', 'super-admin', 'Manager', 'manager'].includes(r.name))) {
      return { id: Number(u.id), name: u.name };
    }
    const [perms] = await conn.query(
      `SELECT p.name FROM permissions p
        WHERE p.name = 'period.unlock' AND (
          p.id IN (SELECT permission_id FROM model_has_permissions
                    WHERE model_type IN (?, ?) AND model_id = ?)
          OR p.id IN (SELECT permission_id FROM role_has_permissions
                       WHERE role_id IN (SELECT role_id FROM model_has_roles
                                          WHERE model_type IN (?, ?) AND model_id = ?)))`,
      ['App\\Models\\User', 'AppModelsUser', userId,
        'App\\Models\\User', 'AppModelsUser', userId]).catch(() => [[]]);
    if (perms.length) return { id: Number(u.id), name: u.name };
  }
  return null;
}

async function closePeriod(conn, period, body = {}, user) {
  if (!periodLock.isPeriod(period)) vfail('period', 'Choose a month like 2026-12.');
  // Fix E-B4: a future month cannot be closed (under Enforce it would
  // be locked before it starts).
  if (period > todayStr().slice(0, 7)) {
    vfail('period', `${periodLock.periodLabel(period)} has not happened yet. A future month cannot be closed.`);
  }
  await periodLock.ensureModule4Schema().catch(() => {});
  if (String(body.confirm_text || body.confirm || '').trim() !== 'CLOSE') {
    vfail('confirm_text', 'Type CLOSE to confirm closing this month.');
  }
  if (!(await verifyOwnPassword(conn, user?.id, body.password))) {
    fail(422, 'Your password is not correct. Month was not closed.',
      { password: ['Password is not correct.'] });
  }
  const existing = await periodRow(conn, period);
  if (existing?.status === 'closed') {
    fail(409, `${periodLock.periodLabel(period)} is already closed.`,
      null, { code: 'period_already_closed', period });
  }
  const checklist = await periodChecklist(conn, period);
  if (checklist.must_fix.length) {
    const labels = checklist.items
      .filter((i) => i.status === 'must_fix').map((i) => i.label).join(', ');
    fail(422, `Fix these before closing: ${labels}.`, null,
      { code: 'period_checklist_blocked', must_fix: checklist.must_fix, checklist });
  }
  const balances = await computeBalances(conn);
  // Mismatch gate: totals the wizard showed must still be true.
  const expected = body.expected_opening || body.expected || null;
  if (expected && typeof expected === 'object') {
    const mismatches = [];
    for (const key of BALANCE_KEYS) {
      if (expected[key] === undefined || expected[key] === null) continue;
      if (Math.abs(n(expected[key]) - balances[key]) > 0.005) {
        mismatches.push({ key, expected: r2(expected[key]), actual: balances[key] });
      }
    }
    if (mismatches.length) {
      fail(409, 'Opening balances do not match the closing balances. '
        + 'Refresh the opening balances screen and check again — month was not closed.',
      null, { code: 'opening_balance_mismatch', mismatches, balances });
    }
  }
  const snapshot = {
    period, ...balances,
    checklist: checklist.items.map((i) => ({ key: i.key, status: i.status })),
  };
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const before = existing ? serializePeriod(existing) : null;
  if (existing) {
    await conn.query(
      `UPDATE distribution_periods
          SET status = 'closed', closed_by = ?, closed_at = ?,
              close_count = close_count + 1,
              receivable_total = ?, payable_total = ?, stock_value_total = ?,
              cash_bank_total = ?, claims_waiting_total = ?,
              opening_snapshot = ?, backup_ref = ?, notes = ?
        WHERE period = ?`,
      [user.id, now, balances.receivable, balances.payable, balances.stock_value,
        balances.cash_bank, balances.claims_waiting, JSON.stringify(snapshot),
        checklist.backup_ref, cleanStr(body.notes, 1000), period]);
  } else {
    await conn.query(
      `INSERT INTO distribution_periods
         (period, status, closed_by, closed_at, close_count,
          receivable_total, payable_total, stock_value_total,
          cash_bank_total, claims_waiting_total, opening_snapshot, backup_ref, notes)
       VALUES (?, 'closed', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [period, user.id, now, balances.receivable, balances.payable,
        balances.stock_value, balances.cash_bank, balances.claims_waiting,
        JSON.stringify(snapshot), checklist.backup_ref, cleanStr(body.notes, 1000)]);
  }
  const after = serializePeriod(await periodRow(conn, period));
  await periodLock.recordPeriodEvent(conn, {
    period, event: existing?.close_count > 0 ? 'reclose' : 'close',
    userId: user.id, before, after: snapshot,
    detail: { backup_ref: checklist.backup_ref },
  });
  return { period: after, balances, checklist, message: `${periodLock.periodLabel(period)} closed and locked. Opening balances carried forward.` };
}

// Unlock PIN rate limit: 5 wrong PINs by one user locks unlock
// attempts for 15 minutes (in-memory; restart clears it, the PIN +
// reason + audit still apply). Exported for tests.
const unlockPinAttempts = new Map(); // userId -> { fails, lockedUntil }
function unlockPinLocked(userId, nowMs = Date.now()) {
  const rec = unlockPinAttempts.get(Number(userId) || 0);
  return !!(rec && rec.lockedUntil > nowMs);
}
function recordUnlockPinResult(userId, ok, nowMs = Date.now()) {
  const key = Number(userId) || 0;
  if (ok) { unlockPinAttempts.delete(key); return; }
  const rec = unlockPinAttempts.get(key) || { fails: 0, lockedUntil: 0 };
  rec.fails += 1;
  if (rec.fails >= 5) { rec.lockedUntil = nowMs + 15 * 60 * 1000; rec.fails = 0; }
  unlockPinAttempts.set(key, rec);
}

async function unlockPeriod(conn, period, body = {}, user) {
  if (!periodLock.isPeriod(period)) vfail('period', 'Choose a month like 2026-12.');
  await periodLock.ensureModule4Schema().catch(() => {});
  const reason = cleanStr(body.reason, 1000);
  if (!reason || reason.length < 3) {
    vfail('reason', 'Write the reason for unlocking (for the audit record).');
  }
  const existing = await periodRow(conn, period);
  if (!existing || existing.status !== 'closed') {
    fail(409, `${periodLock.periodLabel(period)} is not closed, so it cannot be unlocked.`,
      null, { code: 'period_not_closed', period });
  }
  if (unlockPinLocked(user?.id)) {
    fail(429, 'Too many wrong manager PINs. Wait 15 minutes, then try unlocking again.',
      { manager_pin: ['Too many wrong PIN attempts.'] },
      { code: 'manager_pin_rate_limited', requires_manager_pin: true });
  }
  const authorizer = await resolveUnlockPinAuthorizer(
    conn, body.manager_pin || body.pin || body.operator_pin);
  recordUnlockPinResult(user?.id, !!authorizer);
  if (!authorizer) {
    fail(422, 'Manager PIN is not correct. Only a manager can unlock a closed month.',
      { manager_pin: ['Manager PIN is not correct.'] },
      { code: 'manager_pin_required', requires_manager_pin: true });
  }
  const beforeBalances = await computeBalances(conn);
  const before = serializePeriod(existing);
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await conn.query(
    `UPDATE distribution_periods
        SET status = 'open', reopened_by = ?, reopened_at = ?,
            unlock_authorized_by = ?, unlock_reason = ?,
            unlock_count = unlock_count + 1
      WHERE period = ?`,
    [user.id, now, authorizer.id, reason, period]);
  const after = serializePeriod(await periodRow(conn, period));
  await periodLock.recordPeriodEvent(conn, {
    period, event: 'unlock', userId: user.id, authorizerId: authorizer.id,
    reason, before: { period: before, balances: beforeBalances },
    after: { period: after, balances: beforeBalances },
  });
  return {
    period: after, authorized_by: authorizer,
    message: `${periodLock.periodLabel(period)} unlocked by manager PIN. Every change is audited; re-close when done.`,
  };
}

async function periodEvents(conn, period, { limit = 100 } = {}) {
  await periodLock.ensureModule4Schema().catch(() => {});
  const where = period ? 'WHERE period = ?' : '';
  const params = period ? [period] : [];
  const [rows] = await conn.query(
    `SELECT e.*, u.name AS user_name, a.name AS authorizer_name
       FROM distribution_period_events e
       LEFT JOIN users u ON u.id = e.user_id
       LEFT JOIN users a ON a.id = e.authorizer_id
      ${where} ORDER BY e.id DESC LIMIT ${Math.min(Math.max(Number(limit) || 100, 1), 500)}`,
    params);
  return rows.map((r) => ({
    id: Number(r.id), period: r.period,
    period_label: periodLock.periodLabel(r.period),
    event: r.event, user_id: r.user_id ? Number(r.user_id) : null,
    user_name: r.user_name || null,
    authorizer_id: r.authorizer_id ? Number(r.authorizer_id) : null,
    authorizer_name: r.authorizer_name || null,
    reason: r.reason || null,
    before_snapshot: (() => { try { return r.before_snapshot ? JSON.parse(r.before_snapshot) : null; } catch (_) { return null; } })(),
    after_snapshot: (() => { try { return r.after_snapshot ? JSON.parse(r.after_snapshot) : null; } catch (_) { return null; } })(),
    detail: (() => { try { return r.detail ? JSON.parse(r.detail) : null; } catch (_) { return r.detail; } })(),
    created_at: r.created_at,
  }));
}

async function yearSummary(conn, year) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) vfail('year', 'Choose a year like 2026.');
  await periodLock.ensureModule4Schema().catch(() => {});
  const [rows] = await conn.query(
    'SELECT * FROM distribution_periods WHERE period LIKE ? ORDER BY period', [`${y}-%`]);
  const byPeriod = new Map(rows.map((r) => [r.period, serializePeriod(r)]));
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const period = `${y}-${String(m).padStart(2, '0')}`;
    const row = byPeriod.get(period);
    months.push(row || {
      period, period_label: periodLock.periodLabel(period),
      status: 'open', locked: false, opening_snapshot: null,
    });
  }
  const closedCount = months.filter((m) => m.locked).length;
  const [yearRows] = await conn.query(
    'SELECT * FROM distribution_year_closes WHERE year = ? LIMIT 1', [y]).catch(() => [[]]);
  const yearClose = yearRows[0] || null;
  return {
    year: y, months,
    closed_count: closedCount,
    open_count: 12 - closedCount,
    can_close_year: closedCount === 12 && !yearClose,
    year_closed: !!yearClose,
    year_closed_by: yearClose?.closed_by ? Number(yearClose.closed_by) : null,
    year_closed_at: yearClose?.closed_at || null,
    // Archive is a view/state only: data stays, reports keep working.
    archive_note: 'Previous years stay fully reportable. Year close deletes and moves nothing.',
  };
}

async function closeYear(conn, year, body = {}, user) {
  const summary = await yearSummary(conn, year);
  if (summary.year_closed) {
    fail(409, `Year ${summary.year} is already closed.`, null, { code: 'year_already_closed' });
  }
  if (summary.closed_count !== 12) {
    const open = summary.months.filter((m) => !m.locked).map((m) => m.period_label);
    fail(422, `Close all 12 months first. Still open: ${open.join(', ')}.`,
      null, { code: 'year_months_open', open_months: open });
  }
  if (String(body.confirm_text || body.confirm || '').trim() !== 'CLOSE') {
    vfail('confirm_text', 'Type CLOSE to confirm closing the year.');
  }
  if (!(await verifyOwnPassword(conn, user?.id, body.password))) {
    fail(422, 'Your password is not correct. Year was not closed.',
      { password: ['Password is not correct.'] });
  }
  const december = summary.months[11];
  const snapshot = december.opening_snapshot || await computeBalances(conn);
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  await conn.query(
    `INSERT INTO distribution_year_closes (year, closed_by, closed_at, opening_snapshot, notes)
     VALUES (?, ?, ?, ?, ?)`,
    [summary.year, user.id, now, JSON.stringify(snapshot), cleanStr(body.notes, 1000)]);
  await periodLock.recordPeriodEvent(conn, {
    period: `${summary.year}-12`, event: 'year_close', userId: user.id,
    after: snapshot, detail: { year: summary.year },
  });
  return {
    ...(await yearSummary(conn, summary.year)),
    opening_snapshot: snapshot,
    message: `Year ${summary.year} closed. Opening balances carried to ${summary.year + 1}; old year stays reportable.`,
  };
}

async function periodReminders(conn = pool) {
  await periodLock.ensureModule4Schema().catch(() => {});
  const settings = await periodLock.loadModule4Settings(conn);
  const today = todayStr();
  const current = today.slice(0, 7);
  const previous = (() => {
    const [y, m] = current.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 2, 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  })();
  const prevRow = await periodRow(conn, previous).catch(() => null);
  const dayOfMonth = Number(today.slice(8, 10));
  const closeDue = settings.period_close_reminder
    && prevRow?.status !== 'closed';
  // Excel pack reminder: monthly, from the 1st, until a pack for the
  // previous month was generated (any company) this month.
  const [packLogs] = await conn.query(
    `SELECT COUNT(*) AS c FROM distribution_excel_pack_logs
      WHERE substr(created_at, 1, 7) = ? AND channel IN ('download', 'email', 'whatsapp', 'whatsapp_payload')`,
    [current]).catch(() => [[{ c: 0 }]]);
  const excelDue = settings.excel_reminder_enabled && Number(packLogs[0]?.c || 0) === 0;
  return {
    today,
    current_period: current,
    current_period_label: periodLock.periodLabel(current),
    previous_period: previous,
    previous_period_label: periodLock.periodLabel(previous),
    policy: settings.period_lock_policy,
    close_reminder: {
      enabled: settings.period_close_reminder,
      due: !!closeDue,
      period: previous,
      period_label: periodLock.periodLabel(previous),
      message: closeDue
        ? `${periodLock.periodLabel(previous)} is still open. Close it when the month's work is done.`
        : null,
    },
    excel_reminder: {
      enabled: settings.excel_reminder_enabled,
      due: !!excelDue,
      period: previous,
      period_label: periodLock.periodLabel(previous),
      auto_send_enabled: settings.excel_auto_send_enabled,
      message: excelDue
        ? `Principal Excel packs for ${periodLock.periodLabel(previous)} are due. Preview first — nothing sends by itself.`
        : null,
    },
    day_of_month: dayOfMonth,
    settings,
  };
}

// ============================ PRINCIPAL EXCEL PACK ============================
const PACK_SHEETS = ['summary', 'sales', 'stock', 'expiry', 'claims', 'scheme', 'recovery'];
const PACK_SHEET_LABELS = {
  summary: 'Summary', sales: 'Sales', stock: 'Stock in Hand',
  expiry: 'Expiry', claims: 'Claims Status', scheme: 'Scheme & Rest-Bonus',
  recovery: 'Recovery',
};

async function shopHeader(conn) {
  const [rows] = await conn.query(
    'SELECT store_name, address, phone_number FROM settings WHERE id = 1 LIMIT 1')
    .catch(() => [[]]);
  return {
    shop_name: rows[0]?.store_name || 'Karobar',
    address: rows[0]?.address || null,
    phone: rows[0]?.phone_number || null,
  };
}

async function companyForPack(conn, companyId) {
  const id = Number(companyId);
  if (!Number.isInteger(id) || id <= 0) vfail('company_id', 'Choose the company (principal) first.');
  const [rows] = await conn.query(
    'SELECT * FROM distribution_companies WHERE id = ? LIMIT 1', [id]).catch(() => [[]]);
  if (!rows.length) fail(404, 'Company not found.');
  return rows[0];
}

function packRange(body = {}) {
  const today = todayStr();
  let from = body.from || body.period_from || null;
  let to = body.to || body.period_to || null;
  if (body.period && periodLock.isPeriod(String(body.period))) {
    ({ from, to } = periodLock.periodRange(String(body.period)));
  }
  from = from ? dateOnly(from) : `${today.slice(0, 8)}01`;
  to = to ? dateOnly(to) : today;
  if (!isCalendarDate(from) || !isCalendarDate(to)) {
    vfail('from', 'Choose correct from/to dates (YYYY-MM-DD).');
  }
  if (from > to) vfail('from', 'The from date must be on or before the to date.');
  return { from, to };
}

function packSheetsRequested(body = {}, settings) {
  let sheets = body.sheets;
  if (typeof sheets === 'string') sheets = sheets.split(',').map((s) => s.trim());
  if (!Array.isArray(sheets) || !sheets.length) {
    sheets = ['summary', 'sales', 'stock', 'expiry', 'claims', 'scheme'];
    if (body.include_recovery === true || body.include_recovery === 1
      || body.include_recovery === '1' || settings.excel_recovery_sheet_default) {
      sheets.push('recovery');
    }
  }
  const clean = [...new Set(sheets.map((s) => String(s).toLowerCase().trim())
    .filter((s) => PACK_SHEETS.includes(s)))];
  if (!clean.length) vfail('sheets', 'Choose at least one sheet for the pack.');
  // Summary always first, then canonical order.
  return PACK_SHEETS.filter((s) => clean.includes(s));
}

// Product-wise sales for one company — Module 2 item-level formulas
// (gross, item+bill discount pro-rata, returns) filtered to the
// company's brands, so product rows sum exactly to the Module 2
// group-by company row. Bonus units are separate, never in amount.
async function packSalesRows(conn, companyId, from, to) {
  const toP = addDays(to, 1);
  const companyJoin = `JOIN distribution_company_brands cb ON cb.brand_id = p.brand_id
                       AND cb.company_id = ?`;
  const [saleRows] = await conn.query(
    `SELECT p.id AS product_id, p.name AS product_name, p.product_code,
            br.name AS brand_name,
            COALESCE(SUM(sii.quantity), 0) AS qty,
            COALESCE(SUM(COALESCE(sii.bonus, 0)), 0) AS bonus_qty,
            COALESCE(SUM(sii.quantity * sii.price), 0) AS gross,
            COALESCE(SUM(sii.quantity * sii.price - sii.sub_total
              + CASE WHEN (si.gross_amount - COALESCE(si.item_discount, 0)) > 0
                     THEN COALESCE(si.discount_amount, 0) * sii.sub_total
                          / (si.gross_amount - COALESCE(si.item_discount, 0))
                     ELSE 0 END), 0) AS discount,
            COALESCE(SUM(CASE WHEN (si.gross_amount - COALESCE(si.item_discount, 0)
                                     - COALESCE(si.discount_amount, 0)) > 0
                     THEN COALESCE(si.tax_amount, 0)
                          * (sii.sub_total - CASE WHEN (si.gross_amount - COALESCE(si.item_discount, 0)) > 0
                               THEN COALESCE(si.discount_amount, 0) * sii.sub_total
                                    / (si.gross_amount - COALESCE(si.item_discount, 0))
                               ELSE 0 END)
                          / (si.gross_amount - COALESCE(si.item_discount, 0)
                             - COALESCE(si.discount_amount, 0))
                     ELSE 0 END), 0) AS tax,
            p.quantity AS stock_left
       FROM sale_invoice_items sii
       JOIN sale_invoices si ON si.id = sii.sale_invoice_id
       JOIN products p ON p.id = sii.product_id
       ${companyJoin}
       LEFT JOIN brands br ON br.id = p.brand_id
      WHERE si.date >= ? AND si.date < ?
        AND (si.status IS NULL OR si.status != 'reversed')
      GROUP BY p.id, p.name, p.product_code, br.name, p.quantity
      ORDER BY gross DESC`, [companyId, from, toP]);
  const [returnRows] = await conn.query(
    `SELECT p.id AS product_id, p.name AS product_name, p.product_code,
            br.name AS brand_name,
            COALESCE(SUM(sri.unit_return_quantity), 0) AS return_qty,
            COALESCE(SUM(sri.sub_total), 0) AS returns,
            p.quantity AS stock_left
       FROM sale_return_items sri
       JOIN sale_returns sr ON sr.id = sri.sale_return_id
       JOIN products p ON p.id = sri.product_id
       ${companyJoin}
       LEFT JOIN brands br ON br.id = p.brand_id
      WHERE sr.date >= ? AND sr.date < ?
      GROUP BY p.id, p.name, p.product_code, br.name, p.quantity`,
    [companyId, from, toP]).catch(() => [[]]);
  const byProduct = new Map();
  for (const r of saleRows) {
    byProduct.set(Number(r.product_id), {
      product_id: Number(r.product_id), product_code: r.product_code || '',
      product_name: r.product_name, brand_name: r.brand_name || '',
      qty: r3(r.qty), bonus_qty: r3(r.bonus_qty),
      gross: r2(r.gross), discount: r2(r.discount), tax: r2(r.tax),
      return_qty: 0, returns: 0, stock_left: r3(r.stock_left),
    });
  }
  for (const r of returnRows) {
    const existing = byProduct.get(Number(r.product_id));
    if (existing) {
      existing.return_qty = r3(r.return_qty);
      existing.returns = r2(r.returns);
    } else {
      byProduct.set(Number(r.product_id), {
        product_id: Number(r.product_id), product_code: r.product_code || '',
        product_name: r.product_name, brand_name: r.brand_name || '',
        qty: 0, bonus_qty: 0, gross: 0, discount: 0, tax: 0,
        return_qty: r3(r.return_qty), returns: r2(r.returns),
        stock_left: r3(r.stock_left),
      });
    }
  }
  const rows = [...byProduct.values()].map((r) => ({
    ...r,
    net: r2(r.gross - r.discount - r.returns),
  })).sort((a, b) => b.net - a.net);
  const totals = {
    qty: r3(rows.reduce((s, r) => s + r.qty, 0)),
    bonus_qty: r3(rows.reduce((s, r) => s + r.bonus_qty, 0)),
    gross: r2(rows.reduce((s, r) => s + r.gross, 0)),
    discount: r2(rows.reduce((s, r) => s + r.discount, 0)),
    returns: r2(rows.reduce((s, r) => s + r.returns, 0)),
    tax: r2(rows.reduce((s, r) => s + r.tax, 0)),
    return_qty: r3(rows.reduce((s, r) => s + r.return_qty, 0)),
    stock_left: r3(rows.reduce((s, r) => s + r.stock_left, 0)),
  };
  totals.net = r2(totals.gross - totals.discount - totals.returns);
  return { rows, totals };
}

async function packStockRows(conn, companyId) {
  const [rows] = await conn.query(
    `SELECT p.id AS product_id, p.product_code, p.name AS product_name,
            br.name AS brand_name, p.quantity AS qty,
            (${EFFECTIVE_COST}) AS cost,
            p.quantity * (${EFFECTIVE_COST}) AS value,
            COALESCE(p.unit_sale_price, 0) AS sale_price
       FROM products p
       JOIN distribution_company_brands cb ON cb.brand_id = p.brand_id
        AND cb.company_id = ?
       LEFT JOIN brands br ON br.id = p.brand_id
      WHERE COALESCE(p.quantity, 0) > 0
      ORDER BY value DESC`, [companyId]);
  const out = rows.map((r) => ({
    product_id: Number(r.product_id), product_code: r.product_code || '',
    product_name: r.product_name, brand_name: r.brand_name || '',
    qty: r3(r.qty), cost: r2(r.cost), value: r2(r.value),
    sale_price: r2(r.sale_price),
  }));
  return {
    rows: out,
    totals: {
      qty: r3(out.reduce((s, r) => s + r.qty, 0)),
      value: r2(out.reduce((s, r) => s + r.value, 0)),
      products: out.length,
    },
  };
}

async function packExpiryRows(conn, companyId, { expiryDays = 90 } = {}) {
  const today = todayStr();
  const horizon = addDays(today, Math.min(Math.max(Number(expiryDays) || 90, 0), 3650));
  const [rows] = await conn.query(
    `SELECT p.id AS product_id, p.product_code, p.name AS product_name,
            b.batch_number, b.expiry_date, b.quantity AS qty,
            COALESCE(NULLIF(b.unit_purchase_price, 0), (${EFFECTIVE_COST})) AS cost
       FROM batches b
       JOIN products p ON p.id = b.product_id
       JOIN distribution_company_brands cb ON cb.brand_id = p.brand_id
        AND cb.company_id = ?
      WHERE COALESCE(b.quantity, 0) > 0
        AND b.expiry_date IS NOT NULL AND b.expiry_date != ''
        AND substr(b.expiry_date, 1, 10) <= ?
      ORDER BY b.expiry_date ASC, p.name ASC`, [companyId, horizon]).catch(() => [[]]);
  const out = rows.map((r) => {
    const expiry = dateOnly(r.expiry_date);
    const daysLeft = daysBetween(today, expiry);
    return {
      product_id: Number(r.product_id), product_code: r.product_code || '',
      product_name: r.product_name, batch_number: r.batch_number || '',
      expiry_date: expiry, qty: r3(r.qty), cost: r2(r.cost),
      value: r2(n(r.qty) * n(r.cost)),
      days_left: daysLeft,
      status: daysLeft < 0 ? 'Expired' : daysLeft <= 30 ? 'Expiring soon' : 'Near expiry',
    };
  });
  return {
    rows: out,
    totals: {
      qty: r3(out.reduce((s, r) => s + r.qty, 0)),
      value: r2(out.reduce((s, r) => s + r.value, 0)),
      expired_value: r2(out.filter((r) => r.days_left < 0)
        .reduce((s, r) => s + r.value, 0)),
      batches: out.length,
    },
    expiry_days: Math.min(Math.max(Number(expiryDays) || 90, 0), 3650),
    horizon,
  };
}

async function packClaimsRows(conn, companyId) {
  const today = todayStr();
  const [rows] = await conn.query(
    `SELECT id, claim_number, claim_type, status, claim_date, sent_date,
            approved_date, claim_amount, expected_amount, approved_amount,
            settled_amount, company_reference
       FROM distribution_claims
      WHERE company_id = ? AND status IN ('sent', 'approved')
      ORDER BY COALESCE(sent_date, claim_date) ASC, id ASC`, [companyId])
    .catch(() => [[]]);
  const out = rows.map((r) => {
    const since = dateOnly(r.sent_date) || dateOnly(r.claim_date);
    return {
      claim_id: Number(r.id), claim_number: r.claim_number,
      claim_type: r.claim_type, status: r.status,
      claim_date: dateOnly(r.claim_date), sent_date: dateOnly(r.sent_date),
      approved_date: dateOnly(r.approved_date),
      claim_amount: r2(r.claim_amount), expected_amount: r2(r.expected_amount),
      approved_amount: r2(r.approved_amount), settled_amount: r2(r.settled_amount),
      waiting_amount: r2(Math.max(n(r.expected_amount) - n(r.settled_amount), 0)),
      days_waiting: since ? Math.max(0, daysBetween(since, today)) : 0,
      company_reference: r.company_reference || '',
    };
  });
  return {
    rows: out,
    totals: {
      claims: out.length,
      claim_amount: r2(out.reduce((s, r) => s + r.claim_amount, 0)),
      expected_amount: r2(out.reduce((s, r) => s + r.expected_amount, 0)),
      approved_amount: r2(out.reduce((s, r) => s + r.approved_amount, 0)),
      settled_amount: r2(out.reduce((s, r) => s + r.settled_amount, 0)),
      waiting_amount: r2(out.reduce((s, r) => s + r.waiting_amount, 0)),
    },
  };
}

async function packSchemeRows(conn, companyId, from, to) {
  const toP = addDays(to, 1);
  const [apps] = await conn.query(
    `SELECT a.id, a.invoice_id, a.kind, a.paid_qty, a.bonus_units,
            a.discount_amount, a.bonus_value, a.rest_after, a.status,
            a.created_at, sch.scheme_number, sch.name AS scheme_name,
            p.name AS product_name, c.name AS customer_name,
            si.posted_number AS invoice_number, si.date AS invoice_date
       FROM distribution_scheme_applications a
       JOIN distribution_scheme_declarations sch ON sch.id = a.scheme_id
       LEFT JOIN products p ON p.id = a.product_id
       LEFT JOIN customers c ON c.id = a.customer_id
       LEFT JOIN sale_invoices si ON si.id = a.invoice_id
      WHERE sch.company_id = ? AND a.status != 'reversed'
        AND COALESCE(si.date, substr(a.created_at, 1, 10)) >= ?
        AND COALESCE(si.date, substr(a.created_at, 1, 10)) < ?
      ORDER BY si.date ASC, a.id ASC`, [companyId, from, toP]).catch(() => [[]]);
  const rows = apps.map((r) => ({
    scheme_number: r.scheme_number || '', scheme_name: r.scheme_name || '',
    kind: r.kind, invoice_number: r.invoice_number || '',
    invoice_date: dateOnly(r.invoice_date),
    customer_name: r.customer_name || '', product_name: r.product_name || '',
    paid_qty: r3(r.paid_qty), bonus_units: r3(r.bonus_units),
    discount_amount: r2(r.discount_amount), bonus_value: r2(r.bonus_value),
    rest_after: r3(r.rest_after),
  }));
  const [rest] = await conn.query(
    `SELECT rb.progress_qty, rb.owed_units, sch.scheme_number,
            sch.name AS scheme_name, sch.buy_qty, sch.get_qty,
            p.name AS product_name, c.name AS customer_name
       FROM distribution_rest_bonus_balances rb
       JOIN distribution_scheme_declarations sch ON sch.id = rb.scheme_id
       LEFT JOIN products p ON p.id = rb.product_id
       LEFT JOIN customers c ON c.id = rb.customer_id
      WHERE sch.company_id = ? AND (rb.progress_qty > 0 OR rb.owed_units > 0)
      ORDER BY c.name ASC, p.name ASC`, [companyId]).catch(() => [[]]);
  const restRows = rest.map((r) => ({
    scheme_number: r.scheme_number || '', scheme_name: r.scheme_name || '',
    customer_name: r.customer_name || '', product_name: r.product_name || '',
    buy_qty: r3(r.buy_qty), get_qty: r3(r.get_qty),
    progress_qty: r3(r.progress_qty), owed_units: r3(r.owed_units),
  }));
  const [late] = await conn.query(
    `SELECT document_number, discount_date, kind, amount, bonus_units, status,
            c.name AS customer_name
       FROM distribution_late_discounts ld
       LEFT JOIN customers c ON c.id = ld.customer_id
      WHERE ld.company_id = ? AND ld.discount_date >= ? AND ld.discount_date < ?
        AND ld.status IN ('approved', 'posted')
      ORDER BY ld.discount_date ASC`, [companyId, from, toP]).catch(() => [[]]);
  const lateRows = late.map((r) => ({
    document_number: r.document_number, discount_date: dateOnly(r.discount_date),
    kind: r.kind, customer_name: r.customer_name || '',
    amount: r2(r.amount), bonus_units: r3(r.bonus_units), status: r.status,
  }));
  return {
    rows, rest_rows: restRows, late_rows: lateRows,
    totals: {
      applications: rows.length,
      paid_qty: r3(rows.reduce((s, r) => s + r.paid_qty, 0)),
      bonus_units: r3(rows.reduce((s, r) => s + r.bonus_units, 0)),
      discount_amount: r2(rows.reduce((s, r) => s + r.discount_amount, 0)),
      bonus_value: r2(rows.reduce((s, r) => s + r.bonus_value, 0)),
      rest_balances: restRows.length,
      rest_progress_qty: r3(restRows.reduce((s, r) => s + r.progress_qty, 0)),
      rest_owed_units: r3(restRows.reduce((s, r) => s + r.owed_units, 0)),
      late_discount_amount: r2(lateRows.reduce((s, r) => s + r.amount, 0)),
    },
  };
}

async function packRecoveryRows(conn) {
  const m2 = require('./distributionModule2');
  const sheet = await m2.recoverySheet(conn, { asOf: todayStr() });
  const rows = sheet.rows.filter((r) => r.total_due > 0).map((r) => ({
    customer_id: r.customer_id, customer_name: r.customer_name,
    town_name: r.town_name || '', salesman_name: r.salesman_name || '',
    customer_type: r.customer_type || '',
    due: r2(r.total_due), overdue: r2(r.overdue),
    oldest_bill_date: r.oldest_due_date || null,
    last_payment_date: r.last_payment_date || null,
  }));
  return {
    rows,
    totals: {
      customers: rows.length,
      due: r2(rows.reduce((s, r) => s + r.due, 0)),
      overdue: r2(rows.reduce((s, r) => s + r.overdue, 0)),
    },
    note: 'Customer-wise recovery for the whole shop (not split by company). '
      + 'Included only when deliberately chosen.',
  };
}

// One data build behind preview JSON and the .xlsx download, so the
// numbers can never disagree between screen and file.
async function buildExcelPack(conn, body = {}) {
  await periodLock.ensureModule4Schema().catch(() => {});
  const settings = await periodLock.loadModule4Settings(conn);
  const company = await companyForPack(conn, body.company_id);
  const { from, to } = packRange(body);
  const sheets = packSheetsRequested(body, settings);
  const shop = await shopHeader(conn);

  const data = {};
  // Sales/stock/claims always computed for the Summary even when the
  // sheet itself is unticked (summary must stay truthful).
  const [sales, stock, claims] = await Promise.all([
    packSalesRows(conn, company.id, from, to),
    packStockRows(conn, company.id),
    packClaimsRows(conn, company.id),
  ]);
  if (sheets.includes('sales')) data.sales = sales;
  if (sheets.includes('stock')) data.stock = stock;
  if (sheets.includes('claims')) data.claims = claims;
  if (sheets.includes('expiry')) {
    data.expiry = await packExpiryRows(conn, company.id, { expiryDays: body.expiry_days });
  }
  if (sheets.includes('scheme')) data.scheme = await packSchemeRows(conn, company.id, from, to);
  if (sheets.includes('recovery')) data.recovery = await packRecoveryRows(conn);

  const summary = {
    shop_name: shop.shop_name,
    company_id: Number(company.id),
    company_name: company.name,
    company_email: company.email || null,
    company_whatsapp: company.whatsapp || null,
    from, to,
    period_label: `${from} to ${to}`,
    gross: sales.totals.gross,
    discount: sales.totals.discount,
    returns: sales.totals.returns,
    net_sale: sales.totals.net,
    tax: sales.totals.tax,
    qty_sold: sales.totals.qty,
    bonus_units: sales.totals.bonus_qty,
    stock_qty: stock.totals.qty,
    stock_value: stock.totals.value,
    stock_products: stock.totals.products,
    claims_waiting: claims.totals.waiting_amount,
    claims_open: claims.totals.claims,
    expiry_value: data.expiry ? data.expiry.totals.value : null,
    scheme_discount: data.scheme ? data.scheme.totals.discount_amount : null,
    scheme_bonus_value: data.scheme ? data.scheme.totals.bonus_value : null,
    recovery_due: data.recovery ? data.recovery.totals.due : null,
    definitions: 'Net Sale = Gross - Discount - Returns. Bonus units are separate, '
      + 'never in amount. Stock value at cost. Claims waiting = Sent + Approved unsettled. '
      + 'Same definitions as Reports (Module 2 group-by).',
  };
  return {
    shop, company: {
      id: Number(company.id), name: company.name, code: company.code || null,
      email: company.email || null, whatsapp: company.whatsapp || null,
      claim_contact: company.claim_contact || null,
    },
    from, to, sheets, sheet_labels: sheets.map((s) => PACK_SHEET_LABELS[s]),
    summary, data,
    generated_at: new Date().toISOString(),
  };
}

function packTitleRows(pack, sheetLabel) {
  return [
    pack.shop.shop_name,
    `${pack.company.name} — ${sheetLabel}`,
    `Period: ${pack.from} to ${pack.to}`,
  ];
}

function packToXlsxSheets(pack) {
  const out = [];
  for (const key of pack.sheets) {
    if (key === 'summary') {
      const s = pack.summary;
      const rows = [
        ['Company', s.company_name],
        ['Period', `${s.from} to ${s.to}`],
        ['Gross sale', s.gross],
        ['Discount', s.discount],
        ['Sale returns', s.returns],
        ['Net sale (Gross - Discount - Returns)', s.net_sale],
        ['Tax', s.tax],
        ['Quantity sold', s.qty_sold],
        ['Bonus units (separate, not in amount)', s.bonus_units],
        ['Stock in hand (qty)', s.stock_qty],
        ['Stock value at cost', s.stock_value],
        ['Claims waiting (Sent + Approved unsettled)', s.claims_waiting],
      ];
      if (s.expiry_value !== null) rows.push(['Near-expiry + expired stock value at cost', s.expiry_value]);
      if (s.scheme_discount !== null) rows.push(['Scheme discount given', s.scheme_discount]);
      if (s.scheme_bonus_value !== null) rows.push(['Scheme bonus value', s.scheme_bonus_value]);
      if (s.recovery_due !== null) rows.push(['Recovery due (whole shop)', s.recovery_due]);
      rows.push(['Definitions', s.definitions]);
      out.push({
        name: 'Summary', titleRows: packTitleRows(pack, 'Summary'),
        columns: [
          { header: 'Item', width: 52, format: 'text' },
          { header: 'Amount / Value', width: 24, format: 'money' },
        ],
        rows, filter: false,
      });
    } else if (key === 'sales') {
      const d = pack.data.sales;
      out.push({
        name: 'Sales', titleRows: packTitleRows(pack, 'Sales (product-wise)'),
        columns: [
          { header: 'Product Code', width: 16 }, { header: 'Product', width: 38 },
          { header: 'Brand', width: 20 }, { header: 'Qty Sold', width: 12, format: 'qty' },
          { header: 'Bonus Qty', width: 12, format: 'qty' },
          { header: 'Gross', width: 16, format: 'money' },
          { header: 'Discount', width: 16, format: 'money' },
          { header: 'Return Qty', width: 12, format: 'qty' },
          { header: 'Returns', width: 16, format: 'money' },
          { header: 'Net Sale', width: 16, format: 'money' },
          { header: 'Tax', width: 14, format: 'money' },
          { header: 'Stock Left', width: 12, format: 'qty' },
        ],
        rows: d.rows.map((r) => [r.product_code, r.product_name, r.brand_name,
          r.qty, r.bonus_qty, r.gross, r.discount, r.return_qty, r.returns,
          r.net, r.tax, r.stock_left]),
        totalsRow: ['TOTAL', '', '', d.totals.qty, d.totals.bonus_qty,
          d.totals.gross, d.totals.discount, d.totals.return_qty,
          d.totals.returns, d.totals.net, d.totals.tax, d.totals.stock_left],
      });
    } else if (key === 'stock') {
      const d = pack.data.stock;
      out.push({
        name: 'Stock in Hand', titleRows: packTitleRows(pack, 'Stock in Hand'),
        columns: [
          { header: 'Product Code', width: 16 }, { header: 'Product', width: 38 },
          { header: 'Brand', width: 20 }, { header: 'Qty', width: 12, format: 'qty' },
          { header: 'Cost', width: 14, format: 'money' },
          { header: 'Value at Cost', width: 18, format: 'money' },
          { header: 'Sale Price', width: 14, format: 'money' },
        ],
        rows: d.rows.map((r) => [r.product_code, r.product_name, r.brand_name,
          r.qty, r.cost, r.value, r.sale_price]),
        totalsRow: ['TOTAL', '', '', d.totals.qty, '', d.totals.value, ''],
      });
    } else if (key === 'expiry') {
      const d = pack.data.expiry;
      out.push({
        name: 'Expiry',
        titleRows: [...packTitleRows(pack, 'Expiry (near + expired)'),
          `Batches expiring on or before ${d.horizon} (${d.expiry_days} days)`],
        columns: [
          { header: 'Product Code', width: 16 }, { header: 'Product', width: 38 },
          { header: 'Batch', width: 18 }, { header: 'Expiry', width: 14 },
          { header: 'Qty', width: 12, format: 'qty' },
          { header: 'Cost', width: 14, format: 'money' },
          { header: 'Value at Cost', width: 18, format: 'money' },
          { header: 'Days Left', width: 12, format: 'int' },
          { header: 'Status', width: 16 },
        ],
        rows: d.rows.map((r) => [r.product_code, r.product_name, r.batch_number,
          r.expiry_date, r.qty, r.cost, r.value, r.days_left, r.status]),
        totalsRow: ['TOTAL', '', '', '', d.totals.qty, '', d.totals.value, '', ''],
      });
    } else if (key === 'claims') {
      const d = pack.data.claims;
      out.push({
        name: 'Claims Status', titleRows: packTitleRows(pack, 'Claims Status (waiting)'),
        columns: [
          { header: 'Claim No', width: 16 }, { header: 'Type', width: 18 },
          { header: 'Status', width: 12 }, { header: 'Claim Date', width: 14 },
          { header: 'Sent Date', width: 14 },
          { header: 'Claim Amount', width: 16, format: 'money' },
          { header: 'Expected', width: 16, format: 'money' },
          { header: 'Approved', width: 16, format: 'money' },
          { header: 'Settled', width: 16, format: 'money' },
          { header: 'Waiting', width: 16, format: 'money' },
          { header: 'Days Waiting', width: 14, format: 'int' },
          { header: 'Company Reference', width: 22 },
        ],
        rows: d.rows.map((r) => [r.claim_number, r.claim_type, r.status,
          r.claim_date, r.sent_date, r.claim_amount, r.expected_amount,
          r.approved_amount, r.settled_amount, r.waiting_amount,
          r.days_waiting, r.company_reference]),
        totalsRow: ['TOTAL', '', '', '', '', d.totals.claim_amount,
          d.totals.expected_amount, d.totals.approved_amount,
          d.totals.settled_amount, d.totals.waiting_amount, '', ''],
      });
    } else if (key === 'scheme') {
      const d = pack.data.scheme;
      const rows = d.rows.map((r) => [r.scheme_number, r.scheme_name, r.kind,
        r.invoice_number, r.invoice_date, r.customer_name, r.product_name,
        r.paid_qty, r.bonus_units, r.discount_amount, r.bonus_value, r.rest_after]);
      for (const r of d.rest_rows) {
        rows.push([r.scheme_number, `${r.scheme_name} (rest-bonus balance)`, 'rest',
          '', '', r.customer_name, r.product_name, r.progress_qty, r.owed_units,
          '', '', r.progress_qty]);
      }
      for (const r of d.late_rows) {
        rows.push([r.document_number, 'Late discount', r.kind, '', r.discount_date,
          r.customer_name, '', '', r.bonus_units, r.amount, '', '']);
      }
      out.push({
        name: 'Scheme & Rest-Bonus', titleRows: packTitleRows(pack, 'Scheme & Rest-Bonus'),
        columns: [
          { header: 'Scheme / Doc No', width: 18 }, { header: 'Scheme', width: 30 },
          { header: 'Kind', width: 12 }, { header: 'Invoice', width: 16 },
          { header: 'Date', width: 14 }, { header: 'Customer', width: 28 },
          { header: 'Product', width: 32 },
          { header: 'Paid / Progress Qty', width: 18, format: 'qty' },
          { header: 'Bonus / Owed Units', width: 18, format: 'qty' },
          { header: 'Discount', width: 16, format: 'money' },
          { header: 'Bonus Value', width: 16, format: 'money' },
          { header: 'Rest After', width: 12, format: 'qty' },
        ],
        rows,
        totalsRow: ['TOTAL', '', '', '', '', '', '', d.totals.paid_qty,
          d.totals.bonus_units, r2(d.totals.discount_amount + d.totals.late_discount_amount),
          d.totals.bonus_value, ''],
      });
    } else if (key === 'recovery') {
      const d = pack.data.recovery;
      out.push({
        name: 'Recovery',
        titleRows: [...packTitleRows(pack, 'Recovery (customer-wise)'), d.note],
        columns: [
          { header: 'Customer', width: 34 }, { header: 'Town', width: 20 },
          { header: 'Salesman', width: 20 }, { header: 'Type', width: 20 },
          { header: 'Due', width: 16, format: 'money' },
          { header: 'Overdue', width: 16, format: 'money' },
          { header: 'Oldest Bill', width: 14 }, { header: 'Last Payment', width: 14 },
        ],
        rows: d.rows.map((r) => [r.customer_name, r.town_name, r.salesman_name,
          r.customer_type, r.due, r.overdue, r.oldest_bill_date, r.last_payment_date]),
        totalsRow: ['TOTAL', '', '', '', d.totals.due, d.totals.overdue, '', ''],
      });
    }
  }
  return out;
}

function packFilename(pack) {
  const slug = String(pack.company.name || 'company')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'company';
  return `principal-pack-${slug}-${pack.from}-to-${pack.to}.xlsx`;
}

async function logPack(conn, pack, { channel, recipient = null, userId = null }) {
  try {
    await conn.query(
      `INSERT INTO distribution_excel_pack_logs
         (company_id, company_name, period_from, period_to, sheets, channel,
          recipient, totals, generated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [pack.company.id, pack.company.name, pack.from, pack.to,
        pack.sheets.join(','), channel, recipient,
        JSON.stringify({
          net_sale: pack.summary.net_sale, gross: pack.summary.gross,
          discount: pack.summary.discount, returns: pack.summary.returns,
          stock_value: pack.summary.stock_value,
          claims_waiting: pack.summary.claims_waiting,
        }), userId]);
  } catch (_) { /* audit log must never block the pack itself */ }
}

async function generateExcelPack(conn, body = {}, user, { channel = 'download', log = true } = {}) {
  const pack = await buildExcelPack(conn, body);
  const buffer = buildXlsx(packToXlsxSheets(pack), {
    title: `${pack.shop.shop_name} — ${pack.company.name} principal pack ${pack.from} to ${pack.to}`,
  });
  if (log) await logPack(conn, pack, { channel, userId: user?.id || null });
  return { pack, buffer, filename: packFilename(pack) };
}

// Manual share only (after preview). Email uses the existing SMTP
// mailer with the .xlsx attached; WhatsApp uses the existing agent
// document send when a number is saved. Nothing auto-sends.
async function shareExcelPackEmail(conn, body = {}, user) {
  const { pack, buffer, filename } = await generateExcelPack(
    conn, body, user, { channel: 'email', log: false }); // share logs once, with recipient
  // NOTE: body.to is the pack range end date — recipient is email_to
  // (a body.to containing '@' is also accepted for convenience).
  const to = cleanStr(body.email_to || body.email
    || (typeof body.to === 'string' && body.to.includes('@') ? body.to : null)
    || pack.company.email, 255);
  if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    vfail('to', 'Save the company email first (Companies page), or type a correct email.');
  }
  const { sendMail } = require('./mailer');
  await sendMail({
    to,
    subject: `${pack.shop.shop_name} — ${pack.company.name} pack ${pack.from} to ${pack.to}`,
    text: `Assalam-o-Alaikum,\n\nPlease find attached the ${pack.company.name} `
      + `principal pack for ${pack.from} to ${pack.to} `
      + `(net sale Rs ${pack.summary.net_sale.toLocaleString('en-US')}, `
      + `stock value Rs ${pack.summary.stock_value.toLocaleString('en-US')}, `
      + `claims waiting Rs ${pack.summary.claims_waiting.toLocaleString('en-US')}).\n\n`
      + `${pack.shop.shop_name}`,
    attachments: [{
      filename, content: buffer,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    }],
  });
  await logPack(conn, pack, { channel: 'email', recipient: to, userId: user?.id || null });
  return { sent: true, channel: 'email', to, filename, summary: pack.summary };
}

async function shareExcelPackWhatsApp(conn, body = {}, user) {
  // The existing WhatsApp agent document path is PDF-only
  // (ensurePdfFilename + PDF card storage): sending an .xlsx through
  // it would mislabel the file. So WhatsApp share returns a ready
  // share payload (number + message + download parameters) for the
  // frontend/manual attach, and logs the generation. Email above is
  // a real send with the .xlsx attached. Nothing auto-sends.
  const pack = await buildExcelPack(conn, body);
  const phone = cleanStr(body.phone || body.whatsapp || pack.company.whatsapp, 60);
  if (!phone) {
    vfail('phone', 'Save the company WhatsApp number first (Companies page), or type a number.');
  }
  const filename = packFilename(pack);
  await logPack(conn, pack, { channel: 'whatsapp_payload', recipient: phone, userId: user?.id || null });
  const digits = phone.replace(/[^0-9]/g, '');
  const message = `${pack.shop.shop_name} — ${pack.company.name} principal pack `
    + `${pack.from} to ${pack.to}. Net sale Rs ${pack.summary.net_sale.toLocaleString('en-US')}. `
    + `File: ${filename}`;
  return {
    sent: false,
    channel: 'whatsapp',
    reason: 'WhatsApp document sending in Karobar is PDF-only, so the Excel file '
      + 'is downloaded and attached manually. Use the share payload below.',
    share_payload: {
      phone, message, filename,
      wa_link: digits ? `https://wa.me/${digits}?text=${encodeURIComponent(message)}` : null,
      download: {
        method: 'POST', path: '/api/distribution/excel-pack/download',
        body: { company_id: pack.company.id, from: pack.from, to: pack.to, sheets: pack.sheets },
      },
    },
    summary: pack.summary,
  };
}

// ============================ URDU PRINT DATA ============================
// Invoice print payload for the frontend Urdu/English/Both templates.
// Money is the invoice's own money (template-only change, zero
// posting difference). Product names stay English exactly as on pack;
// numbers stay English digits (frontend renders). CNIC never prints.
async function invoicePrintPayload(conn, invoiceId, { language = null } = {}) {
  await periodLock.ensureModule4Schema().catch(() => {});
  const settings = await periodLock.loadModule4Settings(conn);
  const [invRows] = await conn.query(
    'SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [invoiceId]);
  if (!invRows.length) fail(404, 'Sale invoice not found.');
  const inv = invRows[0];
  const [items] = await conn.query(
    `SELECT sii.*, p.name AS product_name, p.product_code, p.pack_size AS product_pack_size
       FROM sale_invoice_items sii
       LEFT JOIN products p ON p.id = sii.product_id
      WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [invoiceId]);
  let customer = null;
  if (inv.customer_id) {
    const [cRows] = await conn.query(
      `SELECT c.*, t.name AS town_name, a.name AS area_master_name,
              s.name AS salesman_name
         FROM customers c
         LEFT JOIN distribution_towns t ON t.id = c.town_id
         LEFT JOIN distribution_areas a ON a.id = c.area_id
         LEFT JOIN distribution_salesmen s ON s.id = c.distribution_salesman_id
        WHERE c.id = ? LIMIT 1`, [inv.customer_id]).catch(() => [[]]);
    customer = cRows[0] || null;
  }
  const shop = await shopHeader(conn);
  const [settingsRows] = await conn.query(
    'SELECT * FROM settings WHERE id = 1 LIMIT 1').catch(() => [[]]);
  const s = settingsRows[0] || {};
  const printLicenceNtn = Number(s.distribution_print_licence_ntn ?? 1) === 1;

  // Previous balance: customer due BEFORE this invoice (ledger truth:
  // open obligations excluding this invoice), to-collect = previous +
  // this bill's unpaid part. Walk-in / no customer = zeros.
  let previousBalance = 0;
  if (inv.customer_id) {
    try {
      const { createOutstandingAging } = require('./outstandingAging');
      const aging = createOutstandingAging((sql, params) => conn.query(sql, params));
      const built = await aging.buildOutstandingAging({ asOf: todayStr(), agingBy: 'due_date' });
      const party = built.customers.find((p) => Number(p.party_id) === Number(inv.customer_id));
      const totalDue = party ? r2(party.total) : 0;
      const thisDue = r2(Math.max(n(inv.total) - n(inv.total_receive), 0));
      previousBalance = r2(Math.max(totalDue - thisDue, 0));
    } catch (_) { previousBalance = 0; }
  }
  const thisDue = r2(Math.max(n(inv.total) - n(inv.total_receive), 0));

  // Scheme/bonus lines for the Urdu scheme note.
  let schemeTags = [];
  try {
    const m3 = require('./distributionModule3');
    schemeTags = await m3.invoiceSchemeTags(conn, Number(invoiceId));
  } catch (_) { schemeTags = []; }

  const customerLanguage = customer?.print_language
    && periodLock.PRINT_LANGUAGES.includes(customer.print_language)
    ? customer.print_language : null;
  const resolvedLanguage = language && periodLock.PRINT_LANGUAGES.includes(language)
    ? language : (customerLanguage || settings.print_language);

  return {
    invoice: {
      id: Number(inv.id),
      posted_number: inv.posted_number || String(inv.id),
      date: dateOnly(inv.date),
      due_date: dateOnly(inv.due_date),
      sale_type: inv.sale_type || null,
      status: inv.status || null,
      gross_amount: r2(inv.gross_amount),
      item_discount: r2(inv.item_discount),
      discount_amount: r2(inv.discount_amount),
      tax_amount: r2(inv.tax_amount),
      total: r2(inv.total),
      total_receive: r2(inv.total_receive),
      due: thisDue,
      payment_method: inv.payment_method || null,
      period: periodLock.periodOfDate(inv.date),
      period_label: periodLock.periodLabel(periodLock.periodOfDate(inv.date) || ''),
    },
    shop: {
      name: shop.shop_name, address: shop.address, phone: shop.phone,
      drug_licence_no: s.drug_licence_no || s.retail_license_number
        || s.wholesale_license_number || null,
      ntn_no: s.ntn_no || s.fbr_seller_ntn || null,
    },
    customer: customer ? {
      id: Number(customer.id),
      name: customer.name,
      // Optional Urdu identity; empty = English name inside Urdu bill.
      urdu_name: customer.urdu_name || null,
      display_name_urdu: customer.urdu_name || customer.name,
      address: customer.address || null,
      urdu_address: customer.urdu_address || null,
      display_address_urdu: customer.urdu_address || customer.address || null,
      phone: customer.phone || customer.mobile || null,
      customer_type: customer.distribution_customer_type || null,
      town_name: inv.distribution_town_name || customer.town_name || null,
      area_name: inv.distribution_area_name || customer.area_master_name
        || customer.area_name || null,
      salesman_name: inv.distribution_salesman_name || customer.salesman_name || null,
      licence_no: printLicenceNtn
        ? (inv.customer_licence_no || customer.drug_licence_no
          || customer.registration_no || null) : null,
      licence_expiry: printLicenceNtn
        ? dateOnly(inv.customer_licence_expiry || customer.drug_licence_expiry
          || customer.registration_expiry) : null,
      ntn: printLicenceNtn ? (inv.customer_ntn || customer.tax_number || null) : null,
      print_language: customerLanguage,
      // CNIC is deliberately never included.
    } : null,
    items: items.map((it) => ({
      id: Number(it.id),
      product_id: it.product_id ? Number(it.product_id) : null,
      product_code: it.product_code || '',
      // English exactly as on pack — never auto-translated.
      product_name: it.product_name || '',
      batch_number: it.batch_number || null,
      expiry: dateOnly(it.expiry),
      quantity: r3(it.quantity),
      bonus: r3(it.bonus),
      pack_quantity: r3(it.pack_quantity),
      unit_quantity: r3(it.unit_quantity),
      price: r2(it.price),
      item_discount_percentage: r2(it.item_discount_percentage),
      sub_total: r2(it.sub_total),
    })),
    scheme_tags: schemeTags,
    totals: {
      gross_amount: r2(inv.gross_amount),
      discount: r2(n(inv.item_discount) + n(inv.discount_amount)),
      tax_amount: r2(inv.tax_amount),
      total: r2(inv.total),
      received: r2(inv.total_receive),
      due: thisDue,
      previous_balance: settings.print_previous_balance ? previousBalance : 0,
      show_previous_balance: settings.print_previous_balance,
      to_collect: r2((settings.print_previous_balance ? previousBalance : 0) + thisDue),
    },
    print: {
      language: resolvedLanguage,
      shop_default_language: settings.print_language,
      customer_language: customerLanguage,
      urdu_font_size: settings.urdu_font_size,
      digits: 'english',
      product_names: 'english',
      print_licence_ntn: printLicenceNtn,
    },
  };
}

module.exports = {
  withTx, requireDistributionMode,
  computeBalances, balanceRows, BALANCE_KEYS,
  serializePeriod, listPeriods, periodChecklist, openingBalances,
  closePeriod, unlockPeriod, periodEvents, yearSummary, closeYear,
  periodReminders, resolveUnlockPinAuthorizer, verifyOwnPassword, unlockPinLocked, recordUnlockPinResult,
  PACK_SHEETS, PACK_SHEET_LABELS, buildExcelPack, packToXlsxSheets,
  generateExcelPack, shareExcelPackEmail, shareExcelPackWhatsApp,
  packFilename, invoicePrintPayload,
  _packSalesRows: packSalesRows, _packStockRows: packStockRows,
  _packClaimsRows: packClaimsRows,
};
