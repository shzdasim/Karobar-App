// Supplier ledger — port of App\Http\Controllers\SupplierLedgerController.
// Unlike the customer ledger, rows live entirely in supplier_ledgers;
// invoice rows are refreshed read-through from purchase_invoices on read.
// The print route is public (unsigned URL, same divergence as the
// sale-invoice print route). Account / cash-drawer effects in settle-invoice
// are deferred to Phase 3.
const express = require('express');
const { pool } = require('../db');
const { validationError, serialize, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { signedUrl, requireSignedOrBearer } = require('../services/signedUrls');
const suppLedgerScope = (q) => `print:supplier_ledger:${Number(q.supplier_id)||0}:type=${String(q.type||'a4').toLowerCase()==='thermal'?'thermal':'a4'}:from=${q.from||''}:to=${q.to||''}`;
const { checkStringLengths } = require('../crud');
const { recordPayment, reversePayment, applyPartyCredits } = require('../services/payments');
const { deposit, withdraw, syncCashDrawer } = require('./accounts');

const router = express.Router();

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const dateOnly = (v) => (v ? String(v).slice(0, 10) : null);

async function allocatedByInvoice(conn, invoiceType, ids) {
  if (!ids.length) return {};
  const [rows] = await conn.query(
    `SELECT pa.invoice_id, COALESCE(SUM(pa.amount), 0) AS total FROM payment_allocations pa
     JOIN payments p ON p.id = pa.payment_id AND p.status = 'posted'
     WHERE pa.invoice_type = ? AND pa.invoice_id IN (${ids.map(() => '?').join(',')}) GROUP BY pa.invoice_id`,
    [invoiceType, ...ids]);
  const map = {};
  for (const r of rows) map[Number(r.invoice_id)] = Number(r.total);
  return map;
}

// ---- Manual-ledger treasury effect (2026-12-17) ----
// A NEW manual/payment row moves real money by default: the money amount
// (total_paid + debited_amount) is withdrawn from Cash in Hand for cash
// (allowNegative — a supplier cash payment must not snag at the counter
// when the drawer is low, Malik 2026-12-12), or from the explicitly named
// account for a settled non-cash method (the account type must match the
// method — no default-bank guessing, same contract as payments, and the
// non-cash overdraw guard stays). cash_effect=false marks a HISTORICAL
// row: recorded on the statement, moves nothing. treasury_posted_amount
// is the amount actually posted; it is the single source of truth for
// edit/delete reversals, so pre-existing rows (cash_effect=0,
// treasury_posted_amount=0 from the migration) can be edited or deleted
// without a phantom movement — money only moves for them if cash_effect
// is explicitly turned on, which posts the full current amount. Cheque
// is deliberately not a manual method (clearance lifecycle); cheques go
// through Record Payment / settle-invoice. Invoice rows synced from a
// purchase invoice never post here — the PI already moved that money.
const MANUAL_METHODS = ['cash', 'bank_transfer', 'card', 'mobile_wallet', 'other'];
const METHOD_ACCOUNT_TYPE = {
  cash: 'cash', bank_transfer: 'bank', card: 'card',
  mobile_wallet: 'mobile_wallet', other: 'other',
};

let ledgerColumnsReady = null;
function ensureLedgerColumns() {
  if (!ledgerColumnsReady) {
    ledgerColumnsReady = (async () => {
      const defs = {
        payment_method: 'VARCHAR(32) NULL',
        account_id: 'BIGINT UNSIGNED NULL',
        treasury_posted_amount: 'DECIMAL(15,2) NOT NULL DEFAULT 0',
        cash_effect: 'TINYINT(1) NOT NULL DEFAULT 0',
      };
      for (const [col, def] of Object.entries(defs)) {
        try {
          await pool.query(`ALTER TABLE supplier_ledgers ADD COLUMN ${col} ${def}`);
        } catch (e) {
          if (e.errno === 1060 || /duplicate column|already exists/i.test(String(e.message || ''))) continue;
          throw e;
        }
      }
    })().catch((e) => { ledgerColumnsReady = null; throw e; });
  }
  return ledgerColumnsReady;
}

function parseCashEffect(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  if (v === true || v === 1 || v === '1' || v === 'true') return true;
  if (v === false || v === 0 || v === '0' || v === 'false') return false;
  return null;
}

function validateManualMoney(data, errors, prefix = '') {
  for (const field of ['invoice_total', 'total_paid', 'debited_amount']) {
    const v = data[field];
    if (v === undefined || v === null || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) {
      errors[prefix + field] = [`The ${field.replace(/_/g, ' ')} must be a number greater than or equal to 0.`];
    }
  }
  if (data.payment_method !== undefined && data.payment_method !== null && data.payment_method !== ''
      && !MANUAL_METHODS.includes(data.payment_method)) {
    errors[prefix + 'payment_method'] = ['The selected payment method is invalid.'];
  }
  if (parseCashEffect(data.cash_effect, true) === null) {
    errors[prefix + 'cash_effect'] = ['The cash effect field must be true or false.'];
  }
  if (data.account_id !== undefined && data.account_id !== null && data.account_id !== '') {
    const n = Number(data.account_id);
    if (!Number.isInteger(n) || n <= 0) {
      errors[prefix + 'account_id'] = ['The selected account is invalid.'];
    }
  }
}

function manualMoneyError(field, message) {
  return Object.assign(new Error(message), {
    status: 422, body: { message, errors: { [field]: [message] } },
  });
}

async function resolveManualAccount(conn, method, accountId, required, allowInactiveId = null) {
  if (accountId) {
    const [rows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
    if (!rows.length) throw manualMoneyError('account_id', `The selected account (${accountId}) does not exist.`);
    const account = rows[0];
    if (account.type !== METHOD_ACCOUNT_TYPE[method]) {
      throw manualMoneyError('account_id',
        `The selected account (${account.name}) does not match the ${method.replace(/_/g, ' ')} payment method. Please select a ${METHOD_ACCOUNT_TYPE[method].replace(/_/g, ' ')} account.`);
    }
    if (!account.is_active && Number(account.id) !== Number(allowInactiveId || 0)) {
      throw manualMoneyError('account_id', `The selected account (${account.name}) is inactive.`);
    }
    return account;
  }
  if (method === 'cash') return syncCashDrawer(conn);
  if (required) {
    throw manualMoneyError('account_id',
      `A ${method.replace(/_/g, ' ')} ledger entry must name the account it is paid from. Please select the account.`);
  }
  return null;
}

function isManualMoneyRow(row) {
  return Boolean(row && row.is_manual && !row.payment_id
    && ['manual', 'payment'].includes(row.entry_type));
}

// Post one signed treasury delta for a supplier ledger row: positive
// withdraws (money paid out; cash may go negative, non-cash keeps the
// guard), negative deposits back (edit-down / reversal).
async function postTreasuryDelta(conn, account, delta, rowId, userId, what) {
  const amt = r2(Math.abs(delta));
  if (!(amt > 0)) return;
  if (!account) throw manualMoneyError('account_id', 'The account for this ledger entry could not be resolved.');
  const desc = `Supplier ledger #${rowId} ${what}`;
  try {
    if (delta > 0) {
      await withdraw(conn, account, amt, 'supplier_ledger', rowId, desc, userId,
        { allowNegative: account.type === 'cash' });
    } else {
      await deposit(conn, account, amt, 'supplier_ledger', rowId, desc, userId);
    }
  } catch (e) {
    if (e.status === 422 && !e.body) throw manualMoneyError('account_id', e.message);
    throw e;
  }
}

async function reversePostedTreasury(conn, row, userId) {
  const posted = r2(Number(row.treasury_posted_amount || 0));
  if (!(posted > 0)) return;
  const [rows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [row.account_id]);
  if (!rows.length) {
    throw manualMoneyError('account_id',
      `Ledger row #${row.id} posted ${posted.toFixed(2)} to a missing account and cannot be reversed automatically.`);
  }
  await postTreasuryDelta(conn, rows[0], -posted, row.id, userId, 'treasury reversal');
}

// Reconcile a manual row's treasury posting to its new state. Same
// account+method: only the delta moves. Method/account change or
// cash_effect turned off: the old posting is reversed in full and the new
// amount reposted. Absent input fields preserve the stored state, so an
// old client (or a plain amount edit of a historical row) never posts.
async function reconcileManualTreasury(conn, row, input, moneyAmount, userId) {
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k)
    && input[k] !== undefined && input[k] !== '';
  const method = has('payment_method') ? input.payment_method : (row.payment_method || 'cash');
  const cashEffect = has('cash_effect')
    ? parseCashEffect(input.cash_effect, Boolean(row.cash_effect))
    : Boolean(Number(row.cash_effect || 0));
  let accountIdInput = has('account_id') ? input.account_id : row.account_id;
  if (has('payment_method') && method !== (row.payment_method || 'cash') && !has('account_id')) {
    accountIdInput = null;
  }
  const desired = cashEffect ? r2(moneyAmount) : 0;
  const required = cashEffect && desired > 0 && method !== 'cash';
  let account = null;
  if (accountIdInput || method === 'cash' || required) {
    account = await resolveManualAccount(conn, method, accountIdInput || null, required, row.account_id);
  }
  const oldPosted = r2(Number(row.treasury_posted_amount || 0));
  const accountChanged = cashEffect && Number(account?.id || 0) !== Number(row.account_id || 0);
  const methodChanged = method !== (row.payment_method || 'cash');
  if (oldPosted > 0 && (!cashEffect || accountChanged || methodChanged)) {
    await reversePostedTreasury(conn, row, userId);
    if (cashEffect && desired > 0) {
      await postTreasuryDelta(conn, account, desired, row.id, userId, 'manual payment');
    }
  } else {
    const delta = r2(desired - oldPosted);
    if (delta !== 0) {
      await postTreasuryDelta(conn, account, delta, row.id, userId,
        delta > 0 ? 'manual payment' : 'treasury reversal');
    }
  }
  return {
    payment_method: method,
    account_id: account ? account.id : (accountIdInput || null),
    treasury_posted_amount: desired,
    cash_effect: cashEffect ? 1 : 0,
  };
}

async function calculateOpeningBalance(conn, supplierId, from) {
  if (!from) return 0;
  const [priorRows] = await conn.query(
    `SELECT sl.*, pi.status AS inv_status, pi.total_amount AS inv_total_amount, pi.total_paid AS inv_total_paid
     FROM supplier_ledgers sl
     LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
     WHERE sl.supplier_id = ? AND sl.entry_date < ?`,
    [supplierId, from]);
  const priorInvIds = [...new Set(priorRows.map((r) => r.purchase_invoice_id).filter(Boolean))];
  const priorAllocated = await allocatedByInvoice(conn, 'purchase_invoice', priorInvIds);
  let opening = 0;
  for (const row of priorRows) {
    if (row.entry_type === 'invoice' && row.inv_status === 'reversed') continue;
    let invTotal = Number(row.invoice_total || 0);
    let paidOnInv = Number(row.total_paid || 0);
    if (row.entry_type === 'invoice' && row.purchase_invoice_id) {
      invTotal = Number(row.inv_total_amount ?? invTotal);
      const rawPaid = Number(row.inv_total_paid ?? paidOnInv);
      const alloc = priorAllocated[Number(row.purchase_invoice_id)] || 0;
      paidOnInv = Math.max(0, Math.min(rawPaid - alloc, invTotal));
    }
    if (['invoice', 'manual'].includes(row.entry_type)) opening += invTotal - paidOnInv;
    else if (row.entry_type === 'payment') opening -= Number(row.debited_amount || 0);
  }
  return r2(opening);
}

// Perf Batch 4 (audit M6): optional recent window, same contract as
// the customer ledger. With `recent=N` only the last N entries are
// returned; summary.opening_balance is carried over every hidden
// older entry using the same running-balance deltas the page applies
// (credit_remaining for invoice/manual, -debited_amount for payment),
// so shown running balances match the full-history view exactly, and
// summary.net_balance is the full-range net. total_invoiced /
// paid_on_invoice / payments_debited describe shown entries only,
// like a date-filtered view. No recent (or all=1) = full history;
// print never passes recent.
async function buildSupplierView(conn, supplierId, from, to, recent = null) {
  const toPlusOne = to ? (() => { const d = new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })() : null;
  const rangeParams = [...(from ? [from] : []), ...(toPlusOne ? [toPlusOne] : [])];
  let window = null;
  let cutoff = null;
  if (recent) {
    const [[cnt]] = await conn.query(
      `SELECT COUNT(*) AS c FROM supplier_ledgers WHERE supplier_id = ?
       ${from ? 'AND entry_date >= ?' : ''} ${toPlusOne ? 'AND entry_date < ?' : ''}`,
      [supplierId, ...rangeParams]);
    const totalEntries = Number(cnt.c);
    if (totalEntries > recent) {
      const [cutRows] = await conn.query(
        `SELECT entry_date AS d, id FROM supplier_ledgers WHERE supplier_id = ?
         ${from ? 'AND entry_date >= ?' : ''} ${toPlusOne ? 'AND entry_date < ?' : ''}
         ORDER BY entry_date DESC, id DESC LIMIT 1 OFFSET ?`,
        [supplierId, ...rangeParams, recent - 1]);
      if (cutRows.length) cutoff = { d: String(cutRows[0].d).slice(0, 10), id: Number(cutRows[0].id) };
    }
    window = { recent, total_entries: totalEntries, has_older: Boolean(cutoff) };
  }
  const [rows] = await conn.query(
    `SELECT * FROM supplier_ledgers WHERE supplier_id = ?
     ${from ? 'AND entry_date >= ?' : ''} ${toPlusOne ? 'AND entry_date < ?' : ''}
     ${cutoff ? 'AND (entry_date > ? OR (entry_date = ? AND id >= ?))' : ''}
     ORDER BY entry_date ASC, id ASC`,
    [supplierId, ...rangeParams, ...(cutoff ? [cutoff.d, cutoff.d, cutoff.id] : [])]);
  const invIds = [...new Set(rows.map((r) => r.purchase_invoice_id).filter(Boolean))];
  const allocated = await allocatedByInvoice(conn, 'purchase_invoice', invIds);
  let invoicesById = new Map();
  if (invIds.length) {
    const [invRows] = await conn.query(
      `SELECT id, invoice_number, posted_number, total_amount, total_paid FROM purchase_invoices WHERE id IN (${invIds.map(() => '?').join(',')})`,
      invIds);
    invoicesById = new Map(invRows.map((i) => [Number(i.id), i]));
  }
  const out = rows.map((row) => {
    const r = {
      ...row, purchase_invoice: null,
      payment_method: row.payment_method ?? null,
      account_id: row.account_id ?? null,
      treasury_posted_amount: r2(Number(row.treasury_posted_amount || 0)),
      cash_effect: Boolean(Number(row.cash_effect || 0)),
    };
    const inv = row.purchase_invoice_id ? invoicesById.get(Number(row.purchase_invoice_id)) : null;
    if (inv) {
      r.purchase_invoice = { ...inv };
      if (row.entry_type === 'invoice') {
        const invTotal = Number(inv.total_amount ?? row.invoice_total ?? 0);
        const rawPaid = Number(inv.total_paid ?? row.total_paid ?? 0);
        const alloc = allocated[Number(inv.id)] || 0;
        const cashPaidOnInv = Math.max(0, Math.min(rawPaid - alloc, invTotal));
        const invSettled = Math.min(rawPaid, invTotal);
        const invDue = Math.max(0, r2(invTotal - invSettled));
        r.invoice_total = invTotal;
        r.total_paid = r2(invSettled);
        r.credit_remaining = invDue;
        r.invoice_settled = r2(invSettled);
        r.invoice_due = invDue;
        r._cash_paid = r2(cashPaidOnInv);
        // Day-mimic fix: credit_remaining is the DUE after allocated
        // payments; adding it and then subtracting the payment row
        // double-counts (648.48 bill, 500 payment -> running -351.52
        // instead of due 148.48). running_delta is the cash-basis
        // step: bill less cash paid directly on the invoice.
        r.cash_paid_on_invoice = r2(cashPaidOnInv);
        r.running_delta = r2(invTotal - cashPaidOnInv);
      }
    }
    if (r.running_delta === undefined) {
      r.cash_paid_on_invoice = ['invoice', 'manual'].includes(row.entry_type)
        ? r2(Number(row.total_paid || 0)) : 0;
      r.running_delta = row.entry_type === 'payment'
        ? r2(-Number(row.debited_amount || 0))
        : r2(Number(row.invoice_total || 0) - Number(row.total_paid || 0));
    }
    return r;
  });
  let openingBalance = await calculateOpeningBalance(conn, supplierId, from);
  let netOverride = null;
  if (cutoff) {
    // Whole-range aggregates mirroring the JS formulas below and the
    // page's running-balance deltas (see header comment). Amounts are
    // DECIMAL(15,2); SQL SUM + r2 lands on the same paisa.
    const [[agg]] = await conn.query(
      `SELECT
         COALESCE(SUM(CASE WHEN (sl.entry_date < ? OR (sl.entry_date = ? AND sl.id < ?))
              THEN CASE WHEN sl.entry_type = 'payment' THEN -sl.debited_amount
                        WHEN sl.entry_type = 'invoice' AND pi.id IS NOT NULL
                        THEN pi.total_amount - CASE WHEN pi.total_amount <= 0 THEN 0
                                  WHEN (pi.total_paid - COALESCE(a.alloc, 0)) <= 0 THEN 0
                                  WHEN (pi.total_paid - COALESCE(a.alloc, 0)) >= pi.total_amount
                                  THEN pi.total_amount
                                  ELSE (pi.total_paid - COALESCE(a.alloc, 0)) END
                        ELSE sl.invoice_total - sl.total_paid END
              ELSE 0 END), 0) AS pre_delta,
         COALESCE(SUM(CASE WHEN sl.entry_type IN ('invoice','manual')
              THEN CASE WHEN sl.entry_type = 'invoice' AND pi.id IS NOT NULL
                        THEN pi.total_amount ELSE sl.invoice_total END
              ELSE 0 END), 0) AS invoiced,
         COALESCE(SUM(CASE WHEN sl.entry_type IN ('invoice','manual')
              THEN CASE WHEN sl.entry_type = 'invoice' AND pi.id IS NOT NULL
                        THEN CASE WHEN pi.total_amount <= 0 THEN 0
                                  WHEN (pi.total_paid - COALESCE(a.alloc, 0)) <= 0 THEN 0
                                  WHEN (pi.total_paid - COALESCE(a.alloc, 0)) >= pi.total_amount
                                  THEN pi.total_amount
                                  ELSE (pi.total_paid - COALESCE(a.alloc, 0)) END
                        ELSE sl.total_paid END
              ELSE 0 END), 0) AS cash_paid,
         COALESCE(SUM(CASE WHEN sl.entry_type = 'payment' THEN sl.debited_amount ELSE 0 END), 0)
           AS payments_debited
       FROM supplier_ledgers sl
       LEFT JOIN purchase_invoices pi ON pi.id = sl.purchase_invoice_id
       LEFT JOIN (
         SELECT pa.invoice_id, SUM(pa.amount) AS alloc FROM payment_allocations pa
         JOIN payments p ON p.id = pa.payment_id AND p.status = 'posted'
         WHERE pa.invoice_type = 'purchase_invoice' GROUP BY pa.invoice_id
       ) a ON a.invoice_id = sl.purchase_invoice_id
       WHERE sl.supplier_id = ?
         ${from ? 'AND sl.entry_date >= ?' : ''} ${toPlusOne ? 'AND sl.entry_date < ?' : ''}`,
      [cutoff.d, cutoff.d, cutoff.id, supplierId, ...rangeParams]);
    netOverride = r2(openingBalance + Number(agg.invoiced)
      - (Number(agg.cash_paid) + Number(agg.payments_debited)));
    openingBalance = r2(openingBalance + Number(agg.pre_delta));
  }
  const invoiceRows = out.filter((r) => ['invoice', 'manual'].includes(r.entry_type));
  const paymentRows = out.filter((r) => r.entry_type === 'payment');
  const sum = (arr, f) => arr.reduce((s, r) => s + Number(r[f] || 0), 0);
  const cashPaidTotal = invoiceRows.reduce((s, r) => s + Number(r._cash_paid ?? r.total_paid ?? 0), 0);
  for (const r of out) delete r._cash_paid;
  const summary = {
    opening_balance: openingBalance,
    total_invoiced: r2(sum(invoiceRows, 'invoice_total')),
    // Cash paid directly on invoices only; allocated payments are
    // counted once, in payments_debited, so the header ties:
    // invoiced - paid_on_invoice - payments_debited = net.
    paid_on_invoice: r2(cashPaidTotal),
    payments_debited: r2(sum(paymentRows, 'debited_amount')),
    net_balance: netOverride !== null ? netOverride
      : r2(openingBalance + sum(invoiceRows, 'invoice_total') - (cashPaidTotal + sum(paymentRows, 'debited_amount'))),
  };
  if (window) {
    window.shown_entries = out.length;
    return { data: out, summary, window };
  }
  return { data: out, summary };
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// GET /api/supplier-ledger/print — public (unsigned URL, see print-url).
router.get('/print', requireSignedOrBearer((req) => suppLedgerScope(req.query)), async (req, res, next) => {
  try {
    const supplierId = Number(req.query.supplier_id);
    if (!supplierId) return res.status(404).json({ message: 'Supplier is required' });
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const supplier = sRows[0];
    const [setRows] = await pool.query('SELECT * FROM settings ORDER BY id LIMIT 1');
    const setting = setRows[0] || {};
    const type = ['a4', 'thermal'].includes(String(req.query.type || setting.printer_type || 'a4').toLowerCase())
      ? String(req.query.type || setting.printer_type || 'a4').toLowerCase() : 'a4';
    // Central resolution (corrective pass): Settings template (incl.
    // custom) validated here, loud 422 on unknown — no bypass.
    const { resolveOrSend } = require('../services/printResolution');
    const resolved = resolveOrSend(res, setting, { paper: type, template: req.query.template });
    if (!resolved) return;
    const { getPrintCalibration } = require('../services/printCalibration');
    const cal = getPrintCalibration(setting, resolved.paper, resolved.customTemplate ? resolved.customTemplate.base : resolved.template);
    cal.template = resolved.template;
    const pageCss = type === 'thermal'
      ? `${cal.pageCss}*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;}body{font-family:Arial,sans-serif;font-weight:600;margin:0 0 0 ${cal.leftOffsetMm}mm;width:${cal.widthCss};max-width:100%;padding:${cal.marginTopMm}mm 2px ${cal.marginBottomMm}mm 2px;color:#000;font-size:${(11.5 * cal.fontScale / 100).toFixed(1)}px}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{overflow-wrap:anywhere}th,td{border-bottom:1px solid #000;padding:3px 2px;font-size:${(11 * cal.fontScale / 100).toFixed(1)}px}th{background:#000;color:#fff;font-weight:800;text-align:left}h1{font-size:16px;font-weight:800;margin:0}h2{font-size:13px;font-weight:800;color:#000;margin:4px 0}.summary{margin:6px 0;font-size:11.5px;font-weight:700}b,strong{font-weight:800}${cal.contrastCss}`
      : `${cal.pageCss}*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;}body{font-family:Arial,sans-serif;font-weight:600;margin:0 0 0 ${cal.leftOffsetMm}mm;width:${cal.widthCss};max-width:100%;padding:${cal.marginTopMm}mm 2px ${cal.marginBottomMm}mm 2px;color:#000;font-size:${(14 * cal.fontScale / 100).toFixed(1)}px}table{width:100%;border-collapse:collapse;table-layout:fixed}th,td{overflow-wrap:anywhere}th,td{border:1px solid #000;padding:6px 8px;font-size:${(14 * cal.fontScale / 100).toFixed(1)}px}th{background:#000;color:#fff;font-weight:800;text-align:left}h1{font-size:21px;font-weight:800}h2{font-size:15px;font-weight:800;color:#000}.summary{margin:12px 0;font-size:15px;font-weight:700}b,strong{font-weight:800}${cal.contrastCss}`;
    const from = req.query.from || null;
    const to = req.query.to || null;
    await ensureLedgerColumns();
    const { data, summary } = await buildSupplierView(pool, supplierId, from, to);
    let balance = summary.opening_balance;
    const rowsHtml = data.map((r) => {
      const invoiceTotal = Number(r.invoice_total || 0);
      const paidOnInv = Number(r.total_paid || 0);
      const payment = Number(r.debited_amount || 0);
      let creditRemaining = 0;
      if (['invoice', 'manual'].includes(r.entry_type)) {
        creditRemaining = Math.max(0, r2(invoiceTotal - paidOnInv));
      }
      // Cash-basis step (see running_delta): allocated payments step
      // on their own row, never twice.
      balance += Number(r.running_delta || 0);
      return `<tr>
        <td>${esc(dateOnly(r.entry_date))}</td><td>${esc(r.posted_number || '')}</td>
        <td>${esc(r.entry_type)}</td><td>${esc(r.description || '')}</td>
        <td style="text-align:right">${invoiceTotal.toFixed(2)}</td>
        <td style="text-align:right">${paidOnInv.toFixed(2)}</td>
        <td style="text-align:right">${payment.toFixed(2)}</td>
        <td style="text-align:right">${creditRemaining.toFixed(2)}</td>
        <td style="text-align:right">${r2(balance).toFixed(2)}</td></tr>`;
    }).join('');
    res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="karobar-print-config" content="${esc(require('../services/printGeometry').printMetaContent(cal.geometry,{document:'ledger'}))}"><meta name="karobar-template" content="${cal.template}"><title>Supplier Ledger — ${esc(supplier.name)}</title>
      <style>${pageCss}</style></head>
      <body><h1>${esc(setting.store_name || setting.name || 'Karobar')}</h1><h2>Supplier Ledger — ${esc(supplier.name)}${from ? ` (${esc(from)} to ${esc(to || '')})` : ''}</h2>
      <div class="summary">Opening: ${summary.opening_balance.toFixed(2)} &nbsp;|&nbsp; Total invoiced: ${summary.total_invoiced.toFixed(2)} &nbsp;|&nbsp; Paid on invoice: ${summary.paid_on_invoice.toFixed(2)} &nbsp;|&nbsp; Payments debited: ${summary.payments_debited.toFixed(2)} &nbsp;|&nbsp; <strong>Net balance: ${summary.net_balance.toFixed(2)}</strong></div>
      <table><thead><tr><th>Date</th><th>Posted #</th><th>Type</th><th>Description</th><th style="text-align:right">Invoiced</th><th style="text-align:right">Paid</th><th style="text-align:right">Debited</th><th style="text-align:right">Credit rem.</th><th style="text-align:right">Running</th></tr></thead>
      <tbody>${rowsHtml}</tbody></table>
      ${require('../services/printGeometry').OVERFLOW_CHECK_SCRIPT}</body></html>`);
  } catch (e) { next(e); }
});

router.use(authMiddleware);

// GET /api/supplier-ledger
router.get('/', requirePerm('supplier-ledger.view'), async (req, res, next) => {
  try {
    if (!req.query.supplier_id) return validationError(res, { supplier_id: ['The supplier id field is required.'] });
    const supplierId = Number(req.query.supplier_id);
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    await ensureLedgerColumns();
    // Perf Batch 4: opt-in recent window (?recent=500); absent or
    // ?all=1 returns the full history exactly as before.
    const recentRaw = Number(req.query.recent);
    const recent = req.query.all === '1' || req.query.all === 'true'
      ? null
      : (Number.isInteger(recentRaw) && recentRaw > 0 ? Math.min(recentRaw, 5000) : null);
    const view = await buildSupplierView(pool, supplierId, req.query.from || null, req.query.to || null, recent);
    res.json(serialize(view));
  } catch (e) { next(e); }
});

// GET /api/supplier-ledger/print-url
router.get('/print-url', requirePerm('supplier-ledger.view'), async (req, res, next) => {
  try {
    const supplierId = Number(req.query.supplier_id);
    if (!supplierId) return res.status(422).json({ message: 'Supplier is required' });
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const params = new URLSearchParams();
    params.set('supplier_id', String(supplierId));
    for (const k of ['type', 'from', 'to']) if (req.query[k]) params.set(k, req.query[k]);
    res.json({ url: signedUrl(`/api/supplier-ledger/print?${params.toString()}`, suppLedgerScope(req.query)) });
  } catch (e) { next(e); }
});

// POST /api/supplier-ledger
router.post('/', requirePerm('supplier-ledger.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!data.supplier_id) errors.supplier_id = ['The supplier id field is required.'];
    if (!data.entry_date) errors.entry_date = ['The entry date field is required.'];
    // SQ12 sweep: presence-only check stored any string verbatim (sliced
    // to 10 chars on insert), so 2026-02-30 became a real ledger date.
    // Same strict calendar contract.
    else if (!isCalendarDate(String(data.entry_date).slice(0, 10))) errors.entry_date = ['The entry date is not a valid date.'];
    if (data.entry_type && !['payment', 'manual'].includes(data.entry_type)) errors.entry_type = ['The selected entry type is invalid.'];
    validateManualMoney(data, errors);
    if (Object.keys(errors).length) return validationError(res, errors);
    await ensureLedgerColumns();
    if (await checkStringLengths(res, 'supplier_ledgers', { description: data.description, payment_ref: data.payment_ref, posted_number: data.posted_number, invoice_number: data.invoice_number })) return;
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [data.supplier_id]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const isPayment = data.entry_type === 'payment'
      || (Number(data.debited_amount ?? 0) > 0 && !data.purchase_invoice_id);
    const entryType = isPayment ? 'payment' : (data.purchase_invoice_id ? 'invoice' : 'manual');
    const invoiceTotal = r2(Number(data.invoice_total ?? 0));
    const totalPaid = r2(Number(data.total_paid ?? 0));
    const debited = r2(Number(data.debited_amount ?? 0));
    const credit = Math.max(0, r2(invoiceTotal - totalPaid));
    // New manual/payment rows move money by default (cash_effect defaults
    // ON); explicit cash_effect=false is historical. An invoice-linked
    // row never posts here — the purchase invoice already moved the money.
    const moneyAmount = r2(totalPaid + debited);
    const conn = await pool.getConnection();
    let rowId;
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query(
        `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, entry_date, description,
           posted_number, invoice_number, invoice_total, total_paid, debited_amount, payment_ref,
           credit_remaining, is_manual, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [data.supplier_id, data.purchase_invoice_id || null, entryType, String(data.entry_date).slice(0, 10),
         data.description ?? null, data.posted_number ?? null, data.invoice_number ?? null,
         invoiceTotal, totalPaid, debited, data.payment_ref ?? null,
         credit, entryType !== 'invoice', req.user.id]);
      rowId = ins.insertId;
      if (entryType !== 'invoice') {
        const treasury = await reconcileManualTreasury(conn,
          { id: rowId, payment_method: null, account_id: null, treasury_posted_amount: 0, cash_effect: 0 },
          { ...data, cash_effect: parseCashEffect(data.cash_effect, true) },
          moneyAmount, req.user.id);
        await conn.query(
          `UPDATE supplier_ledgers SET payment_method = ?, account_id = ?,
             treasury_posted_amount = ?, cash_effect = ? WHERE id = ?`,
          [treasury.payment_method, treasury.account_id, treasury.treasury_posted_amount,
           treasury.cash_effect, rowId]);
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    const [rows] = await pool.query('SELECT * FROM supplier_ledgers WHERE id = ? LIMIT 1', [rowId]);
    return res.status(201).json({ data: serialize(rows[0]) });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/supplier-ledger/bulk
router.put('/bulk', requirePerm('supplier-ledger.update'), async (req, res, next) => {
  try {
    const rows = req.body?.rows;
    if (!Array.isArray(rows) || rows.length < 1) {
      return validationError(res, { rows: ['The rows field is required.'] });
    }
    const errors = {};
    rows.forEach((r, i) => {
      if (!r || !r.id) errors[`rows.${i}.id`] = ['The rows.' + i + '.id field is required.'];
      if (!r || !r.entry_date) errors[`rows.${i}.entry_date`] = ['The rows.' + i + '.entry date field is required.'];
      // SQ12 sweep: bulk PUT wrote entry_date verbatim too. Same contract.
      else if (!isCalendarDate(String(r.entry_date).slice(0, 10))) errors[`rows.${i}.entry_date`] = ['The rows.' + i + '.entry date is not a valid date.'];
      if (!r || r.invoice_total === undefined || r.invoice_total === null) errors[`rows.${i}.invoice_total`] = ['The rows.' + i + '.invoice total field is required.'];
      if (!r || r.total_paid === undefined || r.total_paid === null) errors[`rows.${i}.total_paid`] = ['The rows.' + i + '.total paid field is required.'];
    });
    if (Object.keys(errors).length) return validationError(res, errors);
    await ensureLedgerColumns();
    for (const r of rows) {
      if (await checkStringLengths(res, 'supplier_ledgers', { description: r.description, posted_number: r.posted_number, invoice_number: r.invoice_number, payment_ref: r.payment_ref })) return;
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const [i, r] of rows.entries()) {
        const [found] = await conn.query('SELECT * FROM supplier_ledgers WHERE id = ? FOR UPDATE', [r.id]);
        const row = found[0];
        if (!row) continue;
        const isSystemLinked = Boolean(row.payment_id);
        const isSystemInvoice = row.entry_type === 'invoice' && !row.is_manual;
        const invTotal = (isSystemInvoice || isSystemLinked) ? Number(row.invoice_total) : r2(Number(r.invoice_total ?? 0));
        const totalPaid = (isSystemInvoice || isSystemLinked) ? Number(row.total_paid) : r2(Number(r.total_paid ?? 0));
        const debited = isSystemLinked ? Number(row.debited_amount) : r2(Number(r.debited_amount ?? 0));
        const credit = Math.max(0, r2(invTotal - totalPaid));
        let treasury = null;
        if (isManualMoneyRow(row)) {
          const rowErrors = {};
          validateManualMoney(r, rowErrors, `rows.${i}.`);
          if (Object.keys(rowErrors).length) {
            const e = new Error('The given data was invalid.');
            e.status = 422; e.body = { message: e.message, errors: rowErrors };
            throw e;
          }
          treasury = await reconcileManualTreasury(conn, row, r, r2(totalPaid + debited), req.user.id);
        } else if (parseCashEffect(r.cash_effect, false) === true) {
          throw manualMoneyError(`rows.${i}.cash_effect`,
            'Cash effect can only be applied to a manual ledger row, not a system invoice/payment row.');
        }
        await conn.query(
          `UPDATE supplier_ledgers SET entry_date = ?, description = ?, posted_number = ?, invoice_number = ?,
             invoice_total = ?, total_paid = ?, debited_amount = ?, payment_ref = ?, credit_remaining = ?,
             payment_method = ?, account_id = ?, treasury_posted_amount = ?, cash_effect = ? WHERE id = ?`,
          [String(r.entry_date).slice(0, 10), r.description ?? null, r.posted_number ?? null,
           r.invoice_number ?? null, invTotal, totalPaid, debited,
           isSystemLinked ? row.payment_ref : (r.payment_ref ?? null), credit,
           treasury ? treasury.payment_method : (row.payment_method ?? null),
           treasury ? treasury.account_id : (row.account_id ?? null),
           treasury ? treasury.treasury_posted_amount : Number(row.treasury_posted_amount || 0),
           treasury ? treasury.cash_effect : Number(row.cash_effect || 0), r.id]);
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({ status: 'ok' });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/supplier-ledger/:id
router.delete('/:id', requirePerm('supplier-ledger.delete'), async (req, res, next) => {
  try {
    await ensureLedgerColumns();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT * FROM supplier_ledgers WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) {
        await conn.rollback();
        return res.status(404).json({ message: 'Not found' });
      }
      const row = rows[0];
      if (!row.is_manual && row.entry_type === 'invoice') {
        await conn.rollback();
        return res.status(422).json({ message: 'Cannot delete auto-synced invoice row.' });
      }
      if (row.payment_id) {
        const [pRows] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [row.payment_id]);
        const payment = pRows[0];
        if (payment && payment.status !== 'reversed') {
          await reversePayment(conn, payment, 'Deleted from Supplier Ledger', req.user);
          await conn.commit();
          return res.json({ status: 'ok' });
        }
      }
      // Reverse exactly what was posted (0 for historical / pre-existing
      // rows, so deleting those moves nothing), then delete the row.
      await reversePostedTreasury(conn, row, req.user.id);
      await conn.query('DELETE FROM supplier_ledgers WHERE id = ?', [row.id]);
      await conn.commit();
      res.json({ status: 'ok' });
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/supplier-ledger/rebuild
router.post('/rebuild', requirePerm('supplier-ledger.update'), async (req, res, next) => {
  try {
    const supplierId = Number(req.body?.supplier_id);
    if (!supplierId) return validationError(res, { supplier_id: ['The supplier id field is required.'] });
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    await ensureLedgerColumns();
    const conn = await pool.getConnection();
    let count = 0;
    try {
      await conn.beginTransaction();
      const [reversed] = await conn.query(
        "SELECT id FROM purchase_invoices WHERE supplier_id = ? AND status = 'reversed'", [supplierId]);
      const revIds = reversed.map((r) => r.id);
      if (revIds.length) {
        const [doomed] = await conn.query(
          `SELECT * FROM supplier_ledgers WHERE supplier_id = ? AND purchase_invoice_id IN (${revIds.map(() => '?').join(',')}) FOR UPDATE`,
          [supplierId, ...revIds]);
        for (const row of doomed) await reversePostedTreasury(conn, row, req.user.id);
        await conn.query(
          `DELETE FROM supplier_ledgers WHERE supplier_id = ? AND purchase_invoice_id IN (${revIds.map(() => '?').join(',')})`,
          [supplierId, ...revIds]);
      }
      const [invoices] = await conn.query(
        `SELECT id, supplier_id, invoice_number, posted_number, posted_date, total_amount, total_paid
         FROM purchase_invoices
         WHERE supplier_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')`,
        [supplierId]);
      const allocated = await allocatedByInvoice(conn, 'purchase_invoice', invoices.map((i) => i.id));
      for (const inv of invoices) {
        count += 1;
        const invTotal = r2(Number(inv.total_amount || 0));
        const rawPaid = r2(Number(inv.total_paid || 0));
        const alloc = r2(allocated[Number(inv.id)] || 0);
        const directPaid = Math.max(0, r2(rawPaid - alloc));
        const paidOnInv = Math.min(rawPaid, invTotal);
        const credit = Math.max(0, r2(invTotal - paidOnInv));
        const excessPaid = Math.max(0, r2(directPaid - Math.max(0, invTotal - alloc)));
        const entryDate = dateOnly(inv.posted_date) || new Date().toISOString().slice(0, 10);
        const [existing] = await conn.query(
          'SELECT id FROM supplier_ledgers WHERE supplier_id = ? AND purchase_invoice_id = ? LIMIT 1',
          [supplierId, inv.id]);
        if (existing.length) {
          await conn.query(
            `UPDATE supplier_ledgers SET entry_type = 'invoice', entry_date = ?, description = ?, posted_number = ?,
               invoice_number = ?, invoice_total = ?, total_paid = ?, debited_amount = 0, credit_remaining = ?,
               is_manual = 0 WHERE id = ?`,
            [entryDate, 'Invoice #' + inv.invoice_number, inv.posted_number, inv.invoice_number,
             invTotal, paidOnInv, credit, existing[0].id]);
        } else {
          await conn.query(
            `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, entry_date, description,
               posted_number, invoice_number, invoice_total, total_paid, debited_amount, credit_remaining,
               is_manual, created_by)
             VALUES (?, ?, 'invoice', ?, ?, ?, ?, ?, ?, 0, ?, 0, ?)`,
            [supplierId, inv.id, entryDate, 'Invoice #' + inv.invoice_number, inv.posted_number,
             inv.invoice_number, invTotal, paidOnInv, credit, req.user.id]);
        }
        if (inv.posted_number) {
          const [doomed] = await conn.query(
            "SELECT * FROM supplier_ledgers WHERE supplier_id = ? AND payment_ref = ? AND entry_type = 'payment' AND payment_id IS NULL FOR UPDATE",
            [supplierId, 'Inv #' + inv.posted_number]);
          for (const row of doomed) await reversePostedTreasury(conn, row, req.user.id);
          await conn.query(
            "DELETE FROM supplier_ledgers WHERE supplier_id = ? AND payment_ref = ? AND entry_type = 'payment' AND payment_id IS NULL",
            [supplierId, 'Inv #' + inv.posted_number]);
          if (excessPaid > 0) {
            await conn.query(
              `INSERT INTO supplier_ledgers (supplier_id, purchase_invoice_id, entry_type, entry_date, description,
                 posted_number, invoice_number, invoice_total, total_paid, debited_amount, credit_remaining,
                 is_manual, payment_ref, created_by)
               VALUES (?, NULL, 'payment', ?, ?, ?, ?, 0, 0, ?, 0, 0, ?, ?)`,
              [supplierId, entryDate, 'Payment made on invoice ' + inv.posted_number, inv.posted_number,
               inv.invoice_number, excessPaid, 'Inv #' + inv.posted_number, req.user.id]);
          }
        }
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({ status: 'ok', count });
  } catch (e) { next(e); }
});

// POST /api/supplier-ledger/settle-invoice
router.post('/settle-invoice', requirePerm('supplier-ledger.update'), async (req, res, next) => {
  try {
    const data = req.body || {};
    // SQ3-BUG-02: any payment_method string was accepted and stored verbatim
    // (recordPayment gets data.payment_method || 'cash' below). Same enum as
    // POST /api/payments (fix run 2); credit_note is created internally only.
    if (data.payment_method && !['cash', 'card', 'bank_transfer', 'cheque', 'mobile_wallet', 'other'].includes(data.payment_method)) return validationError(res, { payment_method: ['The selected payment method is invalid.'] });
    // SQ11-BUG-02: the settle call used to drop cheque_status/cheque_date,
    // so a cheque settled as pending was stored cleared and debited the
    // bank at once (recordPayment derives 'cleared' for a status-less,
    // date-less cheque). Pass them through; an invalid status 422s (same
    // enum as POST /api/payments). Absent, the default is unchanged
    // (chequeStatusFor derives cleared unless a future cheque_date says
    // pending).
    if (data.cheque_status && !['pending', 'deposited', 'cleared'].includes(data.cheque_status)) return validationError(res, { cheque_status: ['The selected cheque status is invalid.'] });
    if (!data.purchase_invoice_id) return validationError(res, { purchase_invoice_id: ['The purchase invoice id field is required.'] });
    const [invRows] = await pool.query('SELECT * FROM purchase_invoices WHERE id = ? LIMIT 1', [data.purchase_invoice_id]);
    if (!invRows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = invRows[0];
    const invoiceTotal = Number(invoice.total_amount || 0);
    const paid = Number(invoice.total_paid || 0);
    const balance = r2(Math.max(invoiceTotal - paid, 0));
    if (balance <= 0) {
      return res.json({ status: 'ok', settled: 0, message: 'Invoice is already fully paid' });
    }
    const reqAmount = data.amount !== undefined && data.amount !== null && data.amount !== '' ? r2(Number(data.amount)) : balance;
    if (!(reqAmount > 0)) {
      return validationError(res, { amount: ['The amount must be greater than 0.'] });
    }
    const targetSettle = r2(Math.min(balance, reqAmount));
    const [sRows] = await pool.query('SELECT * FROM suppliers WHERE id = ? LIMIT 1', [invoice.supplier_id]);
    if (!sRows.length) return res.status(404).json({ message: 'Not found' });
    const refLabel = invoice.posted_number || invoice.invoice_number || ('#' + invoice.id);
    const entryDate = data.entry_date ? String(data.entry_date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const conn = await pool.getConnection();
    let paymentId = null;
    let creditApplied = 0;
    try {
      await conn.beginTransaction();
      if (data.use_unallocated !== false) {
        const [[unapp]] = await conn.query(
          "SELECT COALESCE(SUM(unapplied_amount), 0) AS s FROM payments WHERE party_type = 'supplier' AND party_id = ? AND status = 'posted' AND unapplied_amount > 0",
          [invoice.supplier_id]
        );
        const availCredit = r2(Number(unapp?.s || 0));
        if (availCredit > 0) {
          creditApplied = r2(Math.min(targetSettle, availCredit));
          if (creditApplied > 0) {
            await applyPartyCredits(conn, 'supplier', Number(invoice.supplier_id), [{ invoice_id: invoice.id, amount: creditApplied }], req.user);
          }
        }
      }
      const cashToPay = r2(Math.max(targetSettle - creditApplied, 0));
      if (cashToPay > 0) {
        const payment = await recordPayment(conn, 'supplier', Number(invoice.supplier_id), {
          payment_date: entryDate,
          amount: cashToPay,
          payment_method: data.payment_method || 'cash',
          account_id: data.account_id || null,
          cheque_status: data.cheque_status ?? null,
          cheque_date: data.cheque_date ? String(data.cheque_date).slice(0, 10) : null,
          cheque_number: data.cheque_number ?? null,
          bank_name: data.bank_name ?? null,
          reference: 'Inv ' + refLabel,
          notes: 'Settled Purchase Invoice ' + refLabel,
          allocations: [{ invoice_id: invoice.id, amount: cashToPay }],
        }, req.user);
        paymentId = payment.id;
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({
      status: 'ok', settled: targetSettle, credit_applied: creditApplied, cash_paid: r2(targetSettle - creditApplied),
      purchase_invoice_id: invoice.id, posted_number: invoice.posted_number, payment_id: paymentId,
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;
