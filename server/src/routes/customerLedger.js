// Customer ledger — port of App\Http\Controllers\CustomerLedgerController.
// Invoice rows are read-through from sale_invoices (credit, non-reversed);
// payment + manual rows live in customer_ledgers. The print route is public
// (unsigned URL, same divergence as the sale-invoice print route). Account /
// cash-drawer effects in settle-invoice are deferred to Phase 3.
// Note: this schema has no sale_return_id column, so that field is null.
const express = require('express');
const { pool } = require('../db');
const { validationError, serialize, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { signedUrl, requireSignedOrBearer } = require('../services/signedUrls');
const custLedgerScope = (q) => `print:customer_ledger:${Number(q.customer_id)||0}:type=${String(q.type||'a4').toLowerCase()==='thermal'?'thermal':'a4'}:from=${q.from||''}:to=${q.to||''}`;
const { checkStringLengths } = require('../crud');
const { recordPayment, reversePayment, applyPartyCredits } = require('../services/payments');
const { deposit, withdraw, syncCashDrawer } = require('./accounts');
const periodLock = require('../services/periodLock');

const router = express.Router();

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const isWalkInName = (name) => /walk[\s\-_]*in/i.test(String(name || '').trim());
const dateOnly = (v) => (v ? String(v).slice(0, 10) : null);

// Sum of POSTED payment allocations per invoice, in one query.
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

// ---- Manual-ledger treasury effect (2026-12-17; direction 2026-12-18) ----
// A NEW manual/payment row moves real money by default. Direction
// 'received' (the default, and every pre-existing row): the money amount
// (total_received + credited_amount) is deposited into Cash in Hand for
// cash, or into the explicitly named account for a settled non-cash method
// (the account type must match the method — no default-bank guessing, same
// contract as payments). Direction 'paid' is money GIVEN to the customer
// (Malik 2026-12-18: drawer 10,000, give 4,000, drawer must show 6,000):
// a payment row withdraws credited_amount, a manual row withdraws the
// net given (invoice_total - total_received + credited_amount), and the
// customer balance rises by what was given. Cash payouts mirror into the
// open drawer as cash_out through withdraw(); non-cash payouts keep the
// overdraw guard. cash_effect=false marks a HISTORICAL row: it is
// recorded on the statement but moves nothing. treasury_posted_amount is
// the amount that has actually been posted to the account; it is the
// single source of truth for edit/delete reversals, so pre-existing rows
// (cash_effect=0, treasury_posted_amount=0 from the migration) can be
// edited or deleted without inventing a phantom movement — money only
// moves for them if cash_effect is explicitly turned on, which posts the
// full current amount. Cheque is deliberately not a manual method: a
// cheque has a clearance lifecycle a manual row cannot represent, so
// cheques go through Record Payment / settle-invoice instead.
const MANUAL_METHODS = ['cash', 'bank_transfer', 'card', 'mobile_wallet', 'other'];
const MONEY_DIRECTIONS = ['received', 'paid'];
const directionOf = (row) => (row && row.money_direction === 'paid' ? 'paid' : 'received');
// Signed treasury amount for a row: + deposits (received), - withdraws (paid).
function signedMoneyAmount(entryType, direction, { invoiceTotal = 0, totalReceived = 0, credited = 0 } = {}) {
  if (direction !== 'paid') return r2(totalReceived + credited);
  if (entryType === 'manual') return -r2((invoiceTotal - totalReceived) + credited);
  return -r2(credited);
}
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
        money_direction: "VARCHAR(16) NOT NULL DEFAULT 'received'",
      };
      for (const [col, def] of Object.entries(defs)) {
        try {
          await pool.query(`ALTER TABLE customer_ledgers ADD COLUMN ${col} ${def}`);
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
  for (const field of ['invoice_total', 'total_received', 'credited_amount']) {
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
  if (data.money_direction !== undefined && data.money_direction !== null && data.money_direction !== ''
      && !MONEY_DIRECTIONS.includes(data.money_direction)) {
    errors[prefix + 'money_direction'] = ['The selected money direction is invalid.'];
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
      `A ${method.replace(/_/g, ' ')} ledger entry must name the account the money moves through. Please select the account.`);
  }
  return null;
}

function isManualMoneyRow(row) {
  return Boolean(row && row.is_manual && !row.payment_id
    && ['manual', 'payment'].includes(row.entry_type));
}

// Post one signed treasury delta for a customer ledger row: positive
// deposits (money received / payout reversal), negative withdraws
// (money paid to the customer / edit-down / receipt reversal).
// Cash reversals may take Cash in Hand negative (no snag at the counter —
// the row being corrected is the proof the money was counted); non-cash
// accounts keep the overdraw guard.
async function postTreasuryDelta(conn, account, delta, rowId, userId, what) {
  const amt = r2(Math.abs(delta));
  if (!(amt > 0)) return;
  if (!account) throw manualMoneyError('account_id', 'The account for this ledger entry could not be resolved.');
  const desc = `Customer ledger #${rowId} ${what}`;
  try {
    if (delta > 0) {
      await deposit(conn, account, amt, 'customer_ledger', rowId, desc, userId);
    } else {
      await withdraw(conn, account, amt, 'customer_ledger', rowId, desc, userId,
        { allowNegative: account.type === 'cash' });
    }
  } catch (e) {
    if (e.status === 422 && !e.body) throw manualMoneyError('account_id', e.message);
    throw e;
  }
}

async function reversePostedTreasury(conn, row, userId) {
  const posted = r2(Number(row.treasury_posted_amount || 0));
  if (!(posted > 0)) return;
  // treasury_posted_amount is unsigned; direction carries the sign, so
  // reversing a payout deposits the money back.
  const signedPosted = directionOf(row) === 'paid' ? -posted : posted;
  const [rows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [row.account_id]);
  if (!rows.length) {
    throw manualMoneyError('account_id',
      `Ledger row #${row.id} posted ${posted.toFixed(2)} to a missing account and cannot be reversed automatically.`);
  }
  await postTreasuryDelta(conn, rows[0], -signedPosted, row.id, userId, 'treasury reversal');
}

// Reconcile a manual row's treasury posting to its new state. Same
// account+method: only the delta moves. Method/account change or
// cash_effect turned off: the old posting is reversed in full and the new
// amount reposted. Absent input fields preserve the stored state, so an
// old client (or a plain amount edit of a historical row) never posts.
async function reconcileManualTreasury(conn, row, input, signedAmount, userId) {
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
  const direction = has('money_direction') ? input.money_direction : directionOf(row);
  const desired = cashEffect ? r2(signedAmount) : 0;
  const required = cashEffect && desired !== 0 && method !== 'cash';
  let account = null;
  if (accountIdInput || method === 'cash' || required) {
    account = await resolveManualAccount(conn, method, accountIdInput || null, required, row.account_id);
  }
  const oldPosted = r2(Number(row.treasury_posted_amount || 0));
  const oldSigned = directionOf(row) === 'paid' ? -oldPosted : oldPosted;
  const accountChanged = cashEffect && Number(account?.id || 0) !== Number(row.account_id || 0);
  const methodChanged = method !== (row.payment_method || 'cash');
  const directionChanged = direction !== directionOf(row);
  const what = direction === 'paid' ? 'manual payment to customer' : 'manual receipt';
  if (oldPosted > 0 && (!cashEffect || accountChanged || methodChanged || directionChanged)) {
    await reversePostedTreasury(conn, row, userId);
    if (cashEffect && desired !== 0) {
      await postTreasuryDelta(conn, account, desired, row.id, userId, what);
    }
  } else {
    const delta = r2(desired - oldSigned);
    if (delta !== 0) {
      await postTreasuryDelta(conn, account, delta, row.id, userId,
        (delta > 0) === (direction !== 'paid') ? what : 'treasury reversal');
    }
  }
  return {
    payment_method: method,
    account_id: account ? account.id : (accountIdInput || null),
    treasury_posted_amount: Math.abs(desired),
    cash_effect: cashEffect ? 1 : 0,
    money_direction: direction,
  };
}

async function calculateOpeningBalance(conn, customerId, from) {
  if (!from) return 0;
  const [priorInvoices] = await conn.query(
    `SELECT id, total, total_receive FROM sale_invoices
     WHERE customer_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed') AND date < ?`,
    [customerId, from]);
  const priorIds = priorInvoices.map((i) => i.id);
  const priorAllocated = await allocatedByInvoice(conn, 'sale_invoice', priorIds);
  let opening = 0;
  for (const inv of priorInvoices) {
    const t = Number(inv.total || 0);
    const rawR = Number(inv.total_receive || 0);
    const alloc = priorAllocated[Number(inv.id)] || 0;
    const r = Math.max(0, Math.min(rawR - alloc, t));
    opening += Math.max(0, t - r);
  }
  const [priorLedgers] = await conn.query(
    `SELECT * FROM customer_ledgers WHERE customer_id = ? AND entry_type IN ('payment','manual') AND entry_date < ?`,
    [customerId, from]);
  for (const row of priorLedgers) {
    if (String(row.entry_type).toLowerCase() === 'manual') {
      opening += Number(row.invoice_total || 0) - Number(row.total_received || 0);
    } else if (String(row.entry_type).toLowerCase() === 'payment') {
      opening += (directionOf(row) === 'paid' ? 1 : -1) * Number(row.credited_amount || 0);
    }
  }
  return r2(opening);
}

// Shared ledger view builder used by index and print.
//
// Perf Batch 4 (audit M6): optional recent window. With `recent=N`
// only the last N entries (entry_date/id order, the same order the
// full view sorts by) are returned, instead of the party's entire
// history (heavy party measured 2.3MB in the audit). Money stays
// exact:
//  - summary.opening_balance is carried forward over every hidden
//    older entry (SQL aggregate of the same running-balance deltas
//    the full view applies row by row), so every shown row's
//    running_balance is identical to the full-history view;
//  - summary.net_balance is the full-range net (SQL aggregate over
//    all entries in range), identical to the full view;
//  - total_invoiced / received_on_invoice / payments_credited describe
//    the shown entries only, exactly like a from/to date-filtered
//    view already did.
// No `recent` (or all=1 at the route) returns the full history
// unchanged; print never passes recent, so print stays full/range.
async function buildLedgerView(conn, customerId, from, to, recent = null) {
  const toPlusOne = to ? (() => { const d = new Date(to + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); })() : null;
  const rangeParams = [...(from ? [from] : []), ...(toPlusOne ? [toPlusOne] : [])];
  let window = null;
  let cutoff = null; // { d, id } first shown entry; null = show all in range
  if (recent) {
    const [[cnt]] = await conn.query(
      `SELECT COUNT(*) AS c FROM (
         SELECT id FROM sale_invoices
         WHERE customer_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')
         ${from ? 'AND date >= ?' : ''} ${toPlusOne ? 'AND date < ?' : ''}
         UNION ALL
         SELECT id FROM customer_ledgers
         WHERE customer_id = ? AND entry_type IN ('payment','manual')
         ${from ? 'AND entry_date >= ?' : ''} ${toPlusOne ? 'AND entry_date < ?' : ''}
       ) all_entries`,
      [customerId, ...rangeParams, customerId, ...rangeParams]);
    const totalEntries = Number(cnt.c);
    if (totalEntries > recent) {
      const [cutRows] = await conn.query(
        `SELECT d, id FROM (
           SELECT date AS d, id FROM sale_invoices
           WHERE customer_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')
           ${from ? 'AND date >= ?' : ''} ${toPlusOne ? 'AND date < ?' : ''}
           UNION ALL
           SELECT entry_date AS d, id FROM customer_ledgers
           WHERE customer_id = ? AND entry_type IN ('payment','manual')
           ${from ? 'AND entry_date >= ?' : ''} ${toPlusOne ? 'AND entry_date < ?' : ''}
         ) all_entries ORDER BY d DESC, id DESC LIMIT 1 OFFSET ?`,
        [customerId, ...rangeParams, customerId, ...rangeParams, recent - 1]);
      if (cutRows.length) cutoff = { d: String(cutRows[0].d).slice(0, 10), id: Number(cutRows[0].id) };
    }
    window = { recent, total_entries: totalEntries, has_older: Boolean(cutoff) };
  }
  // Shown rows: at/after the cutoff. Ties on (date,id) across the two
  // sources are both shown, so shown_entries can exceed `recent` by
  // the tie count — opening/net aggregates below use the strict
  // before-cutoff complement, keeping the split exact.
  const mpWindow = cutoff ? 'AND (entry_date > ? OR (entry_date = ? AND id >= ?))' : '';
  const invWindow = cutoff ? 'AND (date > ? OR (date = ? AND id >= ?))' : '';
  const windowParams = cutoff ? [cutoff.d, cutoff.d, cutoff.id] : [];
  const [mpRows] = await conn.query(
    `SELECT * FROM customer_ledgers WHERE customer_id = ? AND entry_type IN ('payment','manual')
     ${from ? 'AND entry_date >= ?' : ''} ${toPlusOne ? 'AND entry_date < ?' : ''} ${mpWindow}
     ORDER BY entry_date ASC, id ASC`,
    [customerId, ...rangeParams, ...windowParams]);
  const [invoices] = await conn.query(
    `SELECT id, posted_number, date, total, total_receive FROM sale_invoices
     WHERE customer_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')
     ${from ? 'AND date >= ?' : ''} ${toPlusOne ? 'AND date < ?' : ''} ${invWindow}
     ORDER BY date ASC, id ASC`,
    [customerId, ...rangeParams, ...windowParams]);
  const allocated = await allocatedByInvoice(conn, 'sale_invoice', invoices.map((i) => i.id));
  const invoiceRows = invoices.map((inv) => {
    const total = Number(inv.total || 0);
    const rawReceived = Number(inv.total_receive || 0);
    const alloc = allocated[Number(inv.id)] || 0;
    const cashReceivedOnInv = Math.max(0, Math.min(rawReceived - alloc, total));
    const invoiceSettled = Math.min(rawReceived, total);
    const invoiceDue = Math.max(total - invoiceSettled, 0);
    return {
      id: inv.id, customer_id: customerId, sale_invoice_id: inv.id,
      entry_type: 'invoice', is_manual: false, entry_date: dateOnly(inv.date),
      posted_number: inv.posted_number ?? null, invoice_total: total,
      total_received: r2(invoiceSettled), credited_amount: r2(invoiceDue),
      payment_ref: '', balance_remaining: r2(invoiceDue),
      invoice_settled: r2(invoiceSettled), invoice_due: r2(invoiceDue),
      _cash_balance_remaining: r2(Math.max(total - cashReceivedOnInv, 0)),
      _cash_received: r2(cashReceivedOnInv),
      // Day-mimic fix: balance_remaining is the invoice DUE after
      // allocated payments, so a client that adds it and then also
      // subtracts the payment row double-counts the receipt
      // (180 bill, 100 receipt -> running -20 instead of due 80).
      // running_delta is the cash-basis step for THIS row: bill less
      // cash received directly on the invoice; the allocated receipt
      // steps on its own payment row.
      cash_received_on_invoice: r2(cashReceivedOnInv),
      running_delta: r2(Math.max(total - cashReceivedOnInv, 0)),
      payment_method: null, account_id: null, treasury_posted_amount: 0, cash_effect: false, money_direction: 'received',
      description: 'Sale Invoice ' + (inv.posted_number ?? ''),
    };
  });
  const mp = mpRows.map((r) => {
    const isInvoiceLike = String(r.entry_type) === 'manual';
    const invTotal = isInvoiceLike ? Number(r.invoice_total || 0) : 0;
    const invRecv = isInvoiceLike ? Number(r.total_received || 0) : 0;
    const balRemain = isInvoiceLike
      ? (invTotal < 0 ? (invTotal - invRecv) : Math.max(invTotal - invRecv, 0)) : 0;
    return {
      id: r.id, customer_id: r.customer_id, sale_invoice_id: r.sale_invoice_id ?? null,
      sale_return_id: null, payment_id: r.payment_id ?? null,
      entry_type: r.entry_type, is_manual: Boolean(r.is_manual),
      entry_date: dateOnly(r.entry_date), posted_number: r.posted_number ?? null,
      invoice_total: invTotal, total_received: invRecv,
      credited_amount: Number(r.credited_amount || 0), payment_ref: r.payment_ref ?? null,
      balance_remaining: r2(balRemain), description: r.description ?? null,
      payment_method: r.payment_method ?? null, account_id: r.account_id ?? null,
      treasury_posted_amount: r2(Number(r.treasury_posted_amount || 0)),
      cash_effect: Boolean(Number(r.cash_effect || 0)),
      money_direction: directionOf(r),
      cash_received_on_invoice: r2(invRecv),
      running_delta: isInvoiceLike
        ? r2(invTotal - invRecv)
        : r2((directionOf(r) === 'paid' ? 1 : -1) * Number(r.credited_amount || 0)),
    };
  });
  const all = [...invoiceRows, ...mp].sort((a, b) => {
    const d = String(a.entry_date || '').localeCompare(String(b.entry_date || ''));
    return d !== 0 ? d : Number(a.id) - Number(b.id);
  });
  let openingBalance = await calculateOpeningBalance(conn, customerId, from);
  let netOverride = null;
  if (cutoff) {
    // Aggregates over the whole range: hidden-prefix running deltas
    // (for the carried opening) + full-range summary totals (for the
    // exact net). CASE forms mirror the JS row formulas below,
    // including clamps; amounts are DECIMAL(15,2) so SQL SUM + r2
    // lands on the same paisa as the row-by-row JS sums.
    const allocJoin = `LEFT JOIN (
        SELECT pa.invoice_id, SUM(pa.amount) AS alloc FROM payment_allocations pa
        JOIN payments p ON p.id = pa.payment_id AND p.status = 'posted'
        WHERE pa.invoice_type = 'sale_invoice' GROUP BY pa.invoice_id
      ) a ON a.invoice_id = si.id`;
    const cashRecv = `CASE WHEN si.total <= 0 THEN 0
        WHEN (si.total_receive - COALESCE(a.alloc, 0)) <= 0 THEN 0
        WHEN (si.total_receive - COALESCE(a.alloc, 0)) >= si.total THEN si.total
        ELSE (si.total_receive - COALESCE(a.alloc, 0)) END`;
    const invDelta = `CASE WHEN si.total <= 0 THEN 0
        WHEN (si.total_receive - COALESCE(a.alloc, 0)) <= 0 THEN si.total
        WHEN (si.total_receive - COALESCE(a.alloc, 0)) >= si.total THEN 0
        ELSE si.total - (si.total_receive - COALESCE(a.alloc, 0)) END`;
    const [[invAgg]] = await conn.query(
      `SELECT COALESCE(SUM(CASE WHEN (si.date < ? OR (si.date = ? AND si.id < ?))
                               THEN (${invDelta}) ELSE 0 END), 0) AS pre_delta,
              COALESCE(SUM(si.total), 0) AS invoiced,
              COALESCE(SUM(${cashRecv}), 0) AS cash_received
       FROM sale_invoices si ${allocJoin}
       WHERE si.customer_id = ? AND invoice_type = 'credit'
         AND (status IS NULL OR status != 'reversed')
         ${from ? 'AND si.date >= ?' : ''} ${toPlusOne ? 'AND si.date < ?' : ''}`,
      [cutoff.d, cutoff.d, cutoff.id, customerId, ...rangeParams]);
    const [[mpAgg]] = await conn.query(
      `SELECT COALESCE(SUM(CASE WHEN (entry_date < ? OR (entry_date = ? AND id < ?))
              THEN CASE WHEN entry_type = 'manual'
                        THEN invoice_total - total_received
                        WHEN money_direction = 'paid' THEN credited_amount
                        ELSE -credited_amount END
              ELSE 0 END), 0) AS pre_delta,
              COALESCE(SUM(CASE WHEN entry_type = 'manual' THEN invoice_total ELSE 0 END), 0) AS invoiced,
              COALESCE(SUM(CASE WHEN entry_type = 'manual' THEN total_received ELSE 0 END), 0) AS cash_received,
              COALESCE(SUM(CASE WHEN entry_type = 'payment'
                        THEN CASE WHEN money_direction = 'paid' THEN -credited_amount
                                  ELSE credited_amount END
                        ELSE 0 END), 0) AS payments_credited
       FROM customer_ledgers
       WHERE customer_id = ? AND entry_type IN ('payment','manual')
         ${from ? 'AND entry_date >= ?' : ''} ${toPlusOne ? 'AND entry_date < ?' : ''}`,
      [cutoff.d, cutoff.d, cutoff.id, customerId, ...rangeParams]);
    const fullInvoiced = Number(invAgg.invoiced) + Number(mpAgg.invoiced);
    const fullCashReceived = Number(invAgg.cash_received) + Number(mpAgg.cash_received);
    netOverride = r2(openingBalance + (fullInvoiced - fullCashReceived)
      - Number(mpAgg.payments_credited));
    openingBalance = r2(openingBalance + Number(invAgg.pre_delta) + Number(mpAgg.pre_delta));
  }
  let running = openingBalance;
  for (const row of all) {
    running += Number(row.running_delta || 0);
    row.running_balance = r2(running);
  }
  let totalInvoiced = 0;
  let receivedOnInv = 0;
  let cashReceivedOnInv = 0;
  let paymentsCred = 0;
  for (const row of all) {
    if (row.entry_type === 'invoice' || row.entry_type === 'manual') {
      totalInvoiced += Number(row.invoice_total || 0);
      receivedOnInv += Number(row.total_received || 0);
      cashReceivedOnInv += Number(row._cash_received ?? row.total_received ?? 0);
    }
    if (row.entry_type === 'payment') paymentsCred += (directionOf(row) === 'paid' ? -1 : 1) * Number(row.credited_amount || 0);
    delete row._cash_balance_remaining;
    delete row._cash_received;
  }
  const summary = {
    opening_balance: r2(openingBalance),
    total_invoiced: r2(totalInvoiced),
    // Cash received directly on invoices only; allocated receipts are
    // counted once, in payments_credited, so the header ties:
    // invoiced - received_on_invoice - payments_credited = net.
    received_on_invoice: r2(cashReceivedOnInv),
    payments_credited: r2(paymentsCred),
    net_balance: netOverride !== null ? netOverride
      : r2(openingBalance + (totalInvoiced - cashReceivedOnInv) - paymentsCred),
  };
  if (window) {
    window.shown_entries = all.length;
    return { data: all, summary, window };
  }
  return { data: all, summary };
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// GET /api/customer-ledger/print — public (unsigned URL, see print-url).
router.get('/print', requireSignedOrBearer((req) => custLedgerScope(req.query)), async (req, res, next) => {
  try {
    const customerId = Number(req.query.customer_id);
    if (!customerId) return res.status(404).json({ message: 'Customer is required' });
    const [cRows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
    if (!cRows.length) return res.status(404).json({ message: 'Not found' });
    const customer = cRows[0];
    const [sRows] = await pool.query('SELECT * FROM settings ORDER BY id LIMIT 1');
    const setting = sRows[0] || {};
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
    const { data, summary } = await buildLedgerView(pool, customerId, from, to);
    const rowsHtml = data.map((r) => `<tr>
      <td>${esc(r.entry_date)}</td><td>${esc(r.posted_number || '')}</td>
      <td>${esc(r.entry_type)}${directionOf(r) === 'paid' ? ' (paid to customer)' : ''}</td><td>${esc(r.description || '')}</td>
      <td style="text-align:right">${Number(r.invoice_total || 0).toFixed(2)}</td>
      <td style="text-align:right">${Number(r.total_received || 0).toFixed(2)}</td>
      <td style="text-align:right">${Number(r.credited_amount || 0).toFixed(2)}</td>
      <td style="text-align:right">${Number(r.running_balance || 0).toFixed(2)}</td></tr>`).join('');
    res.type('html').send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="karobar-print-config" content="${esc(require('../services/printGeometry').printMetaContent(cal.geometry,{document:'ledger'}))}"><meta name="karobar-template" content="${cal.template}"><title>Customer Ledger — ${esc(customer.name)}</title>
      <style>${pageCss}</style></head>
      <body><h1>${esc(setting.store_name || setting.name || 'Karobar')}</h1><h2>Customer Ledger — ${esc(customer.name)}${from ? ` (${esc(from)} to ${esc(to || '')})` : ''}</h2>
      <div class="summary">Opening: ${summary.opening_balance.toFixed(2)} &nbsp;|&nbsp; Total invoiced: ${summary.total_invoiced.toFixed(2)} &nbsp;|&nbsp; Received on invoice: ${summary.received_on_invoice.toFixed(2)} &nbsp;|&nbsp; Payments credited: ${summary.payments_credited.toFixed(2)} &nbsp;|&nbsp; <strong>Net balance: ${summary.net_balance.toFixed(2)}</strong></div>
      <table><thead><tr><th>Date</th><th>Posted #</th><th>Type</th><th>Description</th><th style="text-align:right">Invoiced</th><th style="text-align:right">Received</th><th style="text-align:right">Credited</th><th style="text-align:right">Running</th></tr></thead>
      <tbody>${rowsHtml}</tbody></table>
      ${require('../services/printGeometry').OVERFLOW_CHECK_SCRIPT}</body></html>`);
  } catch (e) { next(e); }
});

router.use(authMiddleware);

// GET /api/customer-ledger
router.get('/', requirePerm('customer-ledger.view'), async (req, res, next) => {
  try {
    const errors = {};
    if (!req.query.customer_id) errors.customer_id = ['The customer id field is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const customerId = Number(req.query.customer_id);
    const [cRows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
    if (!cRows.length) return res.status(404).json({ message: 'Not found' });
    if (isWalkInName(cRows[0].name)) {
      return res.json({
        data: [],
        summary: { opening_balance: 0, total_invoiced: 0, received_on_invoice: 0, payments_credited: 0, net_balance: 0 },
      });
    }
    await ensureLedgerColumns();
    // Perf Batch 4: opt-in recent window (?recent=500); absent or
    // ?all=1 returns the full history exactly as before.
    const recentRaw = Number(req.query.recent);
    const recent = req.query.all === '1' || req.query.all === 'true'
      ? null
      : (Number.isInteger(recentRaw) && recentRaw > 0 ? Math.min(recentRaw, 5000) : null);
    const view = await buildLedgerView(pool, customerId, req.query.from || null, req.query.to || null, recent);
    await periodLock.attachPeriodLock(view.data, 'entry_date', pool); // Module 4 locked badge
    res.json(serialize(view));
  } catch (e) { next(e); }
});

// GET /api/customer-ledger/print-url
router.get('/print-url', requirePerm('customer-ledger.view'), async (req, res, next) => {
  try {
    const customerId = Number(req.query.customer_id);
    if (!customerId) return res.status(422).json({ message: 'Customer is required' });
    const [cRows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
    if (!cRows.length) return res.status(404).json({ message: 'Not found' });
    const params = new URLSearchParams();
    params.set('customer_id', String(customerId));
    for (const k of ['type', 'from', 'to']) if (req.query[k]) params.set(k, req.query[k]);
    res.json({ url: signedUrl(`/api/customer-ledger/print?${params.toString()}`, custLedgerScope(req.query)) });
  } catch (e) { next(e); }
});

// POST /api/customer-ledger
router.post('/', requirePerm('customer-ledger.create'), async (req, res, next) => {
  try {
    const data = req.body || {};
    const errors = {};
    if (!data.customer_id) errors.customer_id = ['The customer id field is required.'];
    if (!data.entry_date) errors.entry_date = ['The entry date field is required.'];
    // SQ12 sweep: presence-only check stored any string verbatim (sliced
    // to 10 chars on insert), so 2026-02-30 became a real ledger date.
    // Same strict calendar contract.
    else if (!isCalendarDate(String(data.entry_date).slice(0, 10))) errors.entry_date = ['The entry date is not a valid date.'];
    if (data.entry_type && !['payment', 'manual'].includes(data.entry_type)) errors.entry_type = ['The selected entry type is invalid.'];
    validateManualMoney(data, errors);
    if (Object.keys(errors).length) return validationError(res, errors);
    await ensureLedgerColumns();
    if (await checkStringLengths(res, 'customer_ledgers', { description: data.description, payment_ref: data.payment_ref, posted_number: data.posted_number })) return;
    const [cRows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
    if (!cRows.length) return res.status(404).json({ message: 'Not found' });
    if (isWalkInName(cRows[0].name)) {
      const walkInMsg = 'Walk-In Customer bills cannot be saved with unpaid credit (Udhar)—select or create a named Customer if the bill is not paid in full.';
      return res.status(422).json({ message: walkInMsg, errors: { customer_id: [walkInMsg] } });
    }
    const type = data.entry_type || (data.credited_amount ? 'payment' : 'manual');
    const invoiceTotal = r2(Number(data.invoice_total ?? 0));
    const totalReceived = r2(Number(data.total_received ?? 0));
    const credited = r2(Number(data.credited_amount ?? 0));
    const direction = data.money_direction === 'paid' ? 'paid' : 'received';
    if (direction === 'paid' && type === 'manual' && totalReceived > invoiceTotal + credited) {
      return validationError(res, { total_received: ['On a paid-to-customer manual row, the amount received back cannot exceed the amount given.'] });
    }
    // New rows move money by default (cash_effect defaults ON); an
    // explicit cash_effect=false is a historical row and moves nothing.
    const moneyAmount = signedMoneyAmount(type, direction, { invoiceTotal, totalReceived, credited });
    const conn = await pool.getConnection();
    let rowId;
    try {
      await conn.beginTransaction();
      const [ins] = await conn.query(
        `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_date, entry_type, is_manual, posted_number,
           invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [data.customer_id, data.sale_invoice_id || null, String(data.entry_date).slice(0, 10), type,
         data.posted_number ?? null, invoiceTotal, totalReceived, Math.max(invoiceTotal - totalReceived, 0),
         credited, data.payment_ref ?? null, data.description ?? null, req.user.id]);
      rowId = ins.insertId;
      const treasury = await reconcileManualTreasury(conn,
        { id: rowId, payment_method: null, account_id: null, treasury_posted_amount: 0, cash_effect: 0, money_direction: 'received' },
        { ...data, money_direction: direction, cash_effect: parseCashEffect(data.cash_effect, true) },
        moneyAmount, req.user.id);
      await conn.query(
        `UPDATE customer_ledgers SET payment_method = ?, account_id = ?,
           treasury_posted_amount = ?, cash_effect = ?, money_direction = ? WHERE id = ?`,
        [treasury.payment_method, treasury.account_id, treasury.treasury_posted_amount,
         treasury.cash_effect, treasury.money_direction, rowId]);
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    const [rows] = await pool.query('SELECT * FROM customer_ledgers WHERE id = ? LIMIT 1', [rowId]);
    return res.status(201).json({ status: 'ok', row: serialize(rows[0]) });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/customer-ledger/bulk
router.put('/bulk', requirePerm('customer-ledger.update'), async (req, res, next) => {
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
    });
    if (Object.keys(errors).length) return validationError(res, errors);
    await ensureLedgerColumns();
    for (const r of rows) {
      if (await checkStringLengths(res, 'customer_ledgers', { description: r.description, posted_number: r.posted_number, payment_ref: r.payment_ref })) return;
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      for (const [i, r] of rows.entries()) {
        const [found] = await conn.query('SELECT * FROM customer_ledgers WHERE id = ? FOR UPDATE', [r.id]);
        const row = found[0];
        if (!row) continue;
        if (row.entry_type === 'invoice' && !row.is_manual) {
          const e = new Error('Cannot update invoice rows');
          e.status = 422; e.body = { message: 'Cannot update invoice rows' };
          throw e;
        }
        const isSystemLinked = Boolean(row.payment_id);
        const updates = {
          entry_date: String(r.entry_date).slice(0, 10),
          posted_number: r.posted_number ?? null,
          description: r.description ?? null,
        };
        if (row.entry_type === 'manual' && !isSystemLinked) {
          updates.invoice_total = r2(Number(r.invoice_total ?? 0));
          updates.total_received = r2(Number(r.total_received ?? 0));
          updates.balance_remaining = Math.max(updates.invoice_total - updates.total_received, 0);
        }
        if ((row.entry_type === 'payment' || row.is_manual) && !isSystemLinked) {
          updates.credited_amount = r2(Number(r.credited_amount ?? 0));
          updates.payment_ref = r.payment_ref ?? null;
        }
        if (isManualMoneyRow(row)) {
          const rowErrors = {};
          validateManualMoney(r, rowErrors, `rows.${i}.`);
          if (Object.keys(rowErrors).length) {
            const e = new Error('The given data was invalid.');
            e.status = 422; e.body = { message: e.message, errors: rowErrors };
            throw e;
          }
          const direction = r.money_direction !== undefined && r.money_direction !== null && r.money_direction !== ''
            ? r.money_direction : directionOf(row);
          const invTotal = Number(updates.invoice_total ?? row.invoice_total ?? 0);
          const totReceived = Number(updates.total_received ?? row.total_received ?? 0);
          const creditedAmt = Number(updates.credited_amount ?? row.credited_amount ?? 0);
          if (direction === 'paid' && row.entry_type === 'manual' && totReceived > invTotal + creditedAmt) {
            throw manualMoneyError(`rows.${i}.total_received`,
              'On a paid-to-customer manual row, the amount received back cannot exceed the amount given.');
          }
          const moneyAmount = signedMoneyAmount(row.entry_type, direction, {
            invoiceTotal: invTotal, totalReceived: totReceived, credited: creditedAmt,
          });
          Object.assign(updates, await reconcileManualTreasury(conn, row, r, moneyAmount, req.user.id));
        } else if (parseCashEffect(r.cash_effect, false) === true) {
          throw manualMoneyError(`rows.${i}.cash_effect`,
            'Cash effect can only be applied to a manual ledger row, not a system invoice/payment row.');
        }
        const sets = Object.keys(updates).map((k) => `${k} = ?`).join(', ');
        await conn.query(`UPDATE customer_ledgers SET ${sets} WHERE id = ?`, [...Object.values(updates), r.id]);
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

// DELETE /api/customer-ledger/:id
router.delete('/:id', requirePerm('customer-ledger.delete'), async (req, res, next) => {
  try {
    await ensureLedgerColumns();
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [rows] = await conn.query('SELECT * FROM customer_ledgers WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) {
        await conn.rollback();
        return res.status(404).json({ message: 'Not found' });
      }
      const row = rows[0];
      if (row.entry_type === 'invoice' && !row.is_manual) {
        await conn.rollback();
        return res.status(422).json({ message: 'Cannot delete invoice row' });
      }
      if (row.payment_id) {
        const [pRows] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [row.payment_id]);
        const payment = pRows[0];
        if (payment && payment.status !== 'reversed') {
          await reversePayment(conn, payment, 'Deleted from Customer Ledger', req.user);
          await conn.commit();
          return res.json({ status: 'ok' });
        }
      }
      // Reverse exactly what was posted (0 for historical / pre-existing
      // rows, so deleting those moves nothing), then delete the row.
      await reversePostedTreasury(conn, row, req.user.id);
      await conn.query('DELETE FROM customer_ledgers WHERE id = ?', [row.id]);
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

// POST /api/customer-ledger/rebuild
router.post('/rebuild', requirePerm('customer-ledger.update'), async (req, res, next) => {
  try {
    const customerId = Number(req.body?.customer_id);
    if (!customerId) return validationError(res, { customer_id: ['The customer id field is required.'] });
    const [cRows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
    if (!cRows.length) return res.status(404).json({ message: 'Not found' });
    await ensureLedgerColumns();
    if (isWalkInName(cRows[0].name)) {
      const wConn = await pool.getConnection();
      try {
        await wConn.beginTransaction();
        const [doomed] = await wConn.query(
          'SELECT * FROM customer_ledgers WHERE customer_id = ? FOR UPDATE', [customerId]);
        for (const row of doomed) await reversePostedTreasury(wConn, row, req.user.id);
        await wConn.query('DELETE FROM customer_ledgers WHERE customer_id = ?', [customerId]);
        await wConn.commit();
      } catch (e) {
        await wConn.rollback().catch(() => {});
        throw e;
      } finally {
        wConn.release();
      }
      return res.json({ status: 'ok' });
    }
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      const [reversed] = await conn.query(
        "SELECT id FROM sale_invoices WHERE customer_id = ? AND status = 'reversed'", [customerId]);
      const revIds = reversed.map((r) => r.id);
      if (revIds.length) {
        const [doomed] = await conn.query(
          `SELECT * FROM customer_ledgers WHERE customer_id = ? AND sale_invoice_id IN (${revIds.map(() => '?').join(',')}) FOR UPDATE`,
          [customerId, ...revIds]);
        for (const row of doomed) await reversePostedTreasury(conn, row, req.user.id);
        await conn.query(
          `DELETE FROM customer_ledgers WHERE customer_id = ? AND sale_invoice_id IN (${revIds.map(() => '?').join(',')})`,
          [customerId, ...revIds]);
      }
      const [invoices] = await conn.query(
        `SELECT id, posted_number, date, total, total_receive FROM sale_invoices
         WHERE customer_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')`,
        [customerId]);
      const allocated = await allocatedByInvoice(conn, 'sale_invoice', invoices.map((i) => i.id));
      for (const inv of invoices) {
        const invTotal = Number(inv.total || 0);
        const rawRecv = Number(inv.total_receive || 0);
        const alloc = allocated[Number(inv.id)] || 0;
        const directRecv = Math.max(0, rawRecv - alloc);
        const recvOnInv = Math.min(rawRecv, invTotal);
        const excess = Math.max(0, directRecv - Math.max(0, invTotal - alloc));
        const entryDate = dateOnly(inv.date) || new Date().toISOString().slice(0, 10);
        const [existingInv] = await conn.query(
          "SELECT id FROM customer_ledgers WHERE customer_id = ? AND sale_invoice_id = ? AND entry_type = 'invoice' AND is_manual = 0 LIMIT 1",
          [customerId, inv.id]);
        if (existingInv.length) {
          await conn.query(
            `UPDATE customer_ledgers SET entry_date = ?, posted_number = ?, invoice_total = ?, total_received = ?,
               balance_remaining = ?, credited_amount = 0, payment_ref = NULL, description = ? WHERE id = ?`,
            [entryDate, inv.posted_number ?? null, invTotal, recvOnInv,
             Math.max(invTotal - recvOnInv, 0), 'Sale Invoice ' + (inv.posted_number ?? ''), existingInv[0].id]);
        } else {
          await conn.query(
            `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, posted_number,
               invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
             VALUES (?, ?, 'invoice', 0, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
            [customerId, inv.id, entryDate, inv.posted_number ?? null, invTotal, recvOnInv,
             Math.max(invTotal - recvOnInv, 0), 'Sale Invoice ' + (inv.posted_number ?? ''), req.user.id]);
        }
        if (excess > 0) {
          const [existingEx] = await conn.query(
            "SELECT id FROM customer_ledgers WHERE customer_id = ? AND payment_ref = ? AND entry_type = 'payment' AND is_manual = 0 AND payment_id IS NULL LIMIT 1",
            [customerId, `Inv #${inv.posted_number ?? ''}`]);
          if (existingEx.length) {
            await conn.query(
              `UPDATE customer_ledgers SET entry_date = ?, posted_number = ?, credited_amount = ?, description = ? WHERE id = ?`,
              [entryDate, inv.posted_number ?? null, excess,
               'Payment received on invoice ' + (inv.posted_number ?? ''), existingEx[0].id]);
          } else {
            await conn.query(
              `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, posted_number,
                 invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
               VALUES (?, NULL, 'payment', 0, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
              [customerId, entryDate, inv.posted_number ?? null, excess,
               `Inv #${inv.posted_number ?? ''}`, 'Payment received on invoice ' + (inv.posted_number ?? ''), req.user.id]);
          }
        } else {
          const [doomed] = await conn.query(
            "SELECT * FROM customer_ledgers WHERE customer_id = ? AND payment_ref = ? AND entry_type = 'payment' AND is_manual = 0 AND payment_id IS NULL FOR UPDATE",
            [customerId, `Inv #${inv.posted_number ?? ''}`]);
          for (const row of doomed) await reversePostedTreasury(conn, row, req.user.id);
          await conn.query(
            "DELETE FROM customer_ledgers WHERE customer_id = ? AND payment_ref = ? AND entry_type = 'payment' AND is_manual = 0 AND payment_id IS NULL",
            [customerId, `Inv #${inv.posted_number ?? ''}`]);
        }
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({ status: 'ok', message: 'Rebuilt from sale invoices' });
  } catch (e) { next(e); }
});

// POST /api/customer-ledger/settle-invoice
router.post('/settle-invoice', requirePerm('customer-ledger.update'), async (req, res, next) => {
  try {
    const data = req.body || {};
    // SQ3-BUG-02: any payment_method string was accepted and stored verbatim
    // (recordPayment gets data.payment_method || 'cash' below). Same enum as
    // POST /api/payments (fix run 2); credit_note is created internally only.
    if (data.payment_method && !['cash', 'card', 'bank_transfer', 'cheque', 'mobile_wallet', 'other'].includes(data.payment_method)) return validationError(res, { payment_method: ['The selected payment method is invalid.'] });
    // SQ11-BUG-02 (same shape as the supplier settle): the settle call
    // used to drop cheque_status/cheque_date, so a cheque settled as
    // pending was stored cleared and moved the money at once. Pass them
    // through; an invalid status 422s (same enum as POST /api/payments).
    // Absent, the default is unchanged.
    if (data.cheque_status && !['pending', 'deposited', 'cleared'].includes(data.cheque_status)) return validationError(res, { cheque_status: ['The selected cheque status is invalid.'] });
    if (!data.sale_invoice_id) return validationError(res, { sale_invoice_id: ['The sale invoice id field is required.'] });
    const [invRows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [data.sale_invoice_id]);
    if (!invRows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = invRows[0];
    const invoiceTotal = Number(invoice.total || 0);
    const received = Number(invoice.total_receive || 0);
    const balance = r2(Math.max(invoiceTotal - received, 0));
    if (balance <= 0) {
      return res.json({ status: 'ok', settled: 0, message: 'Invoice is already fully paid' });
    }
    const reqAmount = data.amount !== undefined && data.amount !== null && data.amount !== '' ? r2(Number(data.amount)) : balance;
    if (!(reqAmount > 0)) {
      return validationError(res, { amount: ['The amount must be greater than 0.'] });
    }
    const targetSettle = r2(Math.min(balance, reqAmount));
    const [cRows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [invoice.customer_id]);
    if (!cRows.length) return res.status(404).json({ message: 'Not found' });
    const postedNumber = invoice.posted_number ?? String(invoice.id);
    const entryDate = data.entry_date ? String(data.entry_date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const conn = await pool.getConnection();
    let paymentId = null;
    let creditApplied = 0;
    try {
      await conn.beginTransaction();
      if (data.use_unallocated !== false) {
        const [[unapp]] = await conn.query(
          "SELECT COALESCE(SUM(unapplied_amount), 0) AS s FROM payments WHERE party_type = 'customer' AND party_id = ? AND status = 'posted' AND unapplied_amount > 0",
          [invoice.customer_id]
        );
        const availCredit = r2(Number(unapp?.s || 0));
        if (availCredit > 0) {
          creditApplied = r2(Math.min(targetSettle, availCredit));
          if (creditApplied > 0) {
            await applyPartyCredits(conn, 'customer', Number(invoice.customer_id), [{ invoice_id: invoice.id, amount: creditApplied }], req.user);
          }
        }
      }
      const cashToPay = r2(Math.max(targetSettle - creditApplied, 0));
      if (cashToPay > 0) {
        const payment = await recordPayment(conn, 'customer', Number(invoice.customer_id), {
          payment_date: entryDate,
          amount: cashToPay,
          payment_method: data.payment_method || 'cash',
          account_id: data.account_id || null,
          cheque_status: data.cheque_status ?? null,
          cheque_date: data.cheque_date ? String(data.cheque_date).slice(0, 10) : null,
          cheque_number: data.cheque_number ?? null,
          bank_name: data.bank_name ?? null,
          reference: 'Inv #' + postedNumber,
          notes: 'Settled Sale Invoice ' + postedNumber,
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
      sale_invoice_id: invoice.id, posted_number: postedNumber, payment_id: paymentId,
    });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;
