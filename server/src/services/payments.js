// Payment recording / reversal / allocation — port of
// App\Services\PaymentService.
//
// CASH IN HAND (2026-12-03, Malik's decision) + SQ14-BUG-01: settled
// payments move the resolved financial account. Cash always moves; a
// CHEQUE moves only once it is CLEARED; a settled non-cash method
// (bank_transfer / card / mobile_wallet / other) moves the account the
// operator names (explicit account_id required — no default-bank fallback,
// same contract as the PI path, SQ10-BUG-01). credit_note is not money and
// never moves cash. A pending or deposited cheque moves nothing until it
// clears; a bounced cheque reverses the payment (and the cash, if it moved).
//
// The resolved account is the payment's explicit account_id when given and
// valid, else the default account for the payment method (for cash: the
// default Cash in Hand account). Money movements are posted with
// reference_type customer_payment / supplier_payment (reference_id =
// payment id) and reversed with reference_type payment_reversal — the same
// convention the old Laravel data uses. Descriptions are truncated at the
// source by deposit()/withdraw() (txnDesc, 255).
const crypto = require('crypto');
const { vfail, fail, r2 } = require('./invoiceCalc');
const { toNum, todayStr, getAllocatedAmountForInvoice, detachInvoiceAllocations } = require('./stock');
const { deposit, withdraw, resolveAccount, resolveChequeAccount, resolvePaymentAccount, piMethodLabel, SETTLED_NONCASH_METHODS } = require('../routes/accounts');
const { currentTerminalId } = require('./actorContext');

// SQ6-BUG-07 (fix run 6, mirrors SQ5-BUG-01 for sales): the idempotency
// key alone is not an identity — the same key with a different amount /
// party / method returned the FIRST payment with 201. The canonical
// payload hash binds a key to ONE payment: party, amount, method, date,
// reference/cheque fields and allocations (order-insensitive). Notes are
// deliberately NOT part of it — a retry that corrects a note is still the
// same payment. Computed from the server-normalised values (the same
// normalisation the INSERT below applies), never from client totals.
// Stored in payments.idempotency_payload_hash at insert.
// Duplicate allocation rows for one invoice are ONE allocation of their
// sum. Validating each row against the invoice's original due balance
// let [60, 60] pass against a 100 due (and the stale-snapshot paid
// update then hid half of it). Aggregate first, validate the total.
function aggregateAllocations(allocationsInput) {
  const byInvoice = new Map();
  for (const alloc of Array.isArray(allocationsInput) ? allocationsInput : []) {
    const rawAmount = alloc?.amount;
    if (rawAmount === undefined || rawAmount === null || rawAmount === '') continue;
    const amount = Number(rawAmount);
    if (!Number.isFinite(amount) || amount < 0) {
      vfail({ allocations: 'Allocation amount must be a non-negative number.' });
    }
    const allocAmount = r2(amount);
    if (allocAmount <= 0) continue;
    const invoiceId = Number(alloc?.invoice_id);
    if (!Number.isFinite(invoiceId) || invoiceId <= 0) {
      vfail({ allocations: 'Allocation invoice id is invalid.' });
    }
    byInvoice.set(invoiceId, r2((byInvoice.get(invoiceId) || 0) + allocAmount));
  }
  return byInvoice;
}

// An uncleared cheque is not spendable credit: its unapplied remainder
// must not fund another invoice until the cheque clears (a bounce would
// reverse money already consumed elsewhere). Direct allocation of a
// cheque payment at record time is unchanged — bounce reverses it.
function isUnclearedCheque(payment) {
  return payment?.payment_method === 'cheque' && payment?.cheque_status !== 'cleared';
}

function paymentPayloadHash(partyType, partyId, data) {
  const payMethod = data.payment_method || 'cash';
  const isCheque = payMethod === 'cheque';
  const paymentDate = data.payment_date ? String(data.payment_date).slice(0, 10) : todayStr();
  const chequeDateRaw = data.cheque_date ? String(data.cheque_date).slice(0, 10) : null;
  const canonical = {
    party_type: partyType,
    party_id: Number(partyId),
    amount: r2(Number(data.amount) || 0),
    payment_method: payMethod,
    payment_date: paymentDate,
    reference: data.reference ?? (data.cheque_number ?? null),
    cheque_number: isCheque ? (data.cheque_number ?? data.reference ?? null) : null,
    bank_name: isCheque ? (data.bank_name ?? null) : null,
    cheque_date: isCheque ? (chequeDateRaw || paymentDate) : null,
    cheque_status: chequeStatusFor(data),
    account_id: data.account_id ? Number(data.account_id) : null,
    allocations: [...aggregateAllocations(data.allocations).entries()]
      .map(([invoiceId, amount]) => ({
        invoice_type: partyType === 'customer' ? 'sale_invoice' : 'purchase_invoice',
        invoice_id: invoiceId,
        amount,
      }))
      .sort((a, b) => a.invoice_id - b.invoice_id),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function generatePaymentNumber(conn, partyType) {
  const prefix = partyType === 'customer' ? 'CR' : 'SD';
  const year = new Date().getFullYear();
  const [rows] = await conn.query(
    `SELECT payment_number FROM payments WHERE party_type = ? AND payment_number LIKE ? ORDER BY id DESC LIMIT 1`,
    [partyType, `${prefix}-${year}-%`]);
  let seq = 1;
  if (rows.length) {
    const parts = String(rows[0].payment_number).split('-');
    seq = (parseInt(parts[parts.length - 1], 10) || 0) + 1;
  }
  return `${prefix}-${year}-${String(seq).padStart(5, '0')}`;
}

function chequeStatusFor(data) {
  const payMethod = data.payment_method || 'cash';
  if (payMethod !== 'cheque') return null;
  const chequeDate = data.cheque_date ? String(data.cheque_date).slice(0, 10) : null;
  // A future-dated cheque can never be deposited/cleared yet.
  if (chequeDate && chequeDate > todayStr()) return 'pending';
  if (data.cheque_status) return data.cheque_status;
  return 'cleared';
}

const { isCalendarDate } = require('../helpers');
// Cheque identity is mandatory: number, bank and a real cheque date.
// Cheque status on a non-cheque method is a client bug, rejected.
function validateChequeData(data) {
  const payMethod = data.payment_method || 'cash';
  if (payMethod !== 'cheque') {
    if (data.cheque_status) {
      vfail({ cheque_status: ['Cheque status is only valid for cheque payments.'] });
    }
    return;
  }
  const number = String(data.cheque_number ?? data.reference ?? '').trim();
  if (!number || number.startsWith('Inv #')) {
    vfail({ cheque_number: ['Enter the cheque number.'] });
  }
  if (!String(data.bank_name || '').trim()) {
    vfail({ bank_name: ['Enter the bank name on the cheque.'] });
  }
  const chequeDate = data.cheque_date ? String(data.cheque_date).slice(0, 10) : '';
  if (!chequeDate || !isCalendarDate(chequeDate)) {
    vfail({ cheque_date: ['Enter a correct cheque date.'] });
  }
  if (chequeDate > todayStr() && ['cleared', 'deposited'].includes(data.cheque_status)) {
    vfail({ cheque_status: ['A future-dated cheque cannot be deposited or cleared yet.'] });
  }
  if (data.account_id) {
    // validated against active bank accounts when money moves / on
    // deposit; a cash account id here is caught there.
  }
}

// Does this payment move money right now? Cash always does; a cheque only
// once cleared; a settled non-cash method (bank_transfer / card /
// mobile_wallet / other) does, on the named account (SQ14-BUG-01 —
// previously these returned false and moved nothing). Credit notes never do.
function isMoneyEffective(payment) {
  if (!payment) return false;
  if (payment.payment_method === 'credit_note') return false;
  if (payment.payment_method === 'cheque') return payment.cheque_status === 'cleared';
  if (payment.payment_method === 'cash') return true;
  return SETTLED_NONCASH_METHODS.includes(payment.payment_method);
}

// Post the money movement for a payment that is effective now: a customer
// payment deposits into the resolved account, a supplier payment withdraws
// from it. Supplier CASH payments may take Cash in Hand negative (Malik,
// 2026-12-12: "save negative for supplier payments" — same no-snag rule as
// purchase invoices; stored cash can be introduced later, and the drawer
// mirrors negative with it). Bank/wallet/card/cheque supplier payments keep
// the withdraw guard: that money is external and real, so an over-balance
// payment 422s and the whole payment rolls back. A settled
// non-cash payment with no (or a nonexistent) account_id 422s the same way
// (resolvePaymentAccount — no default-bank fallback). Called from
// recordPayment (cash at record time, a cheque recorded already cleared, or
// a settled non-cash payment) and from updateChequeStatus (a
// pending/deposited cheque clearing).
async function postPaymentCashMovement(conn, payment, user) {
  if (!isMoneyEffective(payment)) return null;
  const amount = r2(Number(payment.amount));
  if (!(amount > 0)) return null;
  // SQ1-BUG-04: cheque cash must never fall back to an arbitrary bank
  // account — explicit account, else the single configured default bank,
  // else 422 (rolls the payment back). SQ14-BUG-01: a settled non-cash
  // payment likewise needs its named account (resolvePaymentAccount 422s
  // without one); cash keeps the default Cash in Hand drawer.
  const account = payment.payment_method === 'cheque'
    ? await resolveChequeAccount(conn, payment.account_id || null)
    : payment.payment_method === 'cash'
      ? await resolveAccount(conn, payment.account_id || null, payment.payment_method || 'cash')
      : await resolvePaymentAccount(conn, payment.account_id || null, payment.payment_method);
  const methodLabel = piMethodLabel(payment.payment_method).toLowerCase();
  const refType = payment.party_type === 'customer' ? 'customer_payment' : 'supplier_payment';
  const desc = payment.party_type === 'customer'
    ? `Customer ${methodLabel} payment ${payment.payment_number} received`
    : `Supplier ${methodLabel} payment ${payment.payment_number} paid`;
  if (payment.party_type === 'customer') {
    return deposit(conn, account, amount, refType, payment.id, desc, user ? user.id : null);
  }
  // Cash supplier payment (single or pay-all allocations — both record
  // through here): allowNegative only when the method is cash AND the
  // resolved account is a cash account. A cash-method payment pointed at a
  // bank account, and every bank/wallet/card/cheque payment, keeps the
  // overdraw guard.
  return withdraw(conn, account, amount, refType, payment.id, desc, user ? user.id : null,
    { allowNegative: payment.payment_method === 'cash' && account.type === 'cash' });
}

// Reverse the cash movement for a payment, if one was ever posted for it.
// Finds the original customer_payment / supplier_payment txn by payment id
// and posts the opposite movement (reference_type payment_reversal). No-op
// when no money ever moved (pending cheque, credit note, or
// a payment recorded before this change). Safe to call at most once per
// payment: reversePayment refuses an already-reversed payment.
async function reversePaymentCashMovement(conn, payment, user) {
  const refType = payment.party_type === 'customer' ? 'customer_payment' : 'supplier_payment';
  const [txns] = await conn.query(
    'SELECT * FROM account_transactions WHERE reference_type = ? AND reference_id = ? ORDER BY id ASC LIMIT 1',
    [refType, payment.id]);
  const txn = txns[0];
  if (!txn) return null;
  const [[acc]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [txn.account_id]);
  if (!acc) return null;
  const amount = r2(Number(txn.amount));
  if (!(amount > 0)) return null;
  const desc = payment.party_type === 'customer'
    ? `Reversal of customer payment ${payment.payment_number}`
    : `Reversal of supplier payment ${payment.payment_number}`;
  if (payment.party_type === 'customer') {
    // The withdrawal guard applies here too (same as a JE reversal): if the
    // cash was already spent, the reversal 422s instead of driving the
    // account negative.
    return withdraw(conn, acc, amount, 'payment_reversal', payment.id, desc, user ? user.id : null);
  }
  return deposit(conn, acc, amount, 'payment_reversal', payment.id, desc, user ? user.id : null);
}

// Shared core for customer + supplier payment recording. `conn` must already
// be inside a transaction. Returns the created payment row (with allocations).
async function recordPayment(conn, partyType, partyId, data, user) {
  validateChequeData(data);
  if (data.idempotency_key) {
    const [ex] = await conn.query(
      'SELECT * FROM payments WHERE idempotency_key = ? LIMIT 1', [data.idempotency_key]);
    if (ex.length) {
      const row = ex[0];
      if (user
        && (Number(row.created_by_id || 0) !== Number(user.id)
          || Number(row.terminal_id || 0) !== Number(currentTerminalId() || 0))) {
        // Phase 0.5 scope: the key belongs to another cashier/terminal.
        // Never replay their payment and never name it — 409, new key.
        // Applies to reversed originals too (correction 2).
        fail(409, {
          message: 'Idempotency key already used by another cashier or terminal. Use a new key for this payment.',
          already_posted: false, payload_mismatch: true,
        });
      }
      {
        // Correction 2: reversal NEVER releases the original key. A
        // delayed retry after reversal returns the original payment
        // with its reversed status visible (the route serializes the
        // full row), never a fresh payment. A corrected payment after
        // reversal is a NEW payment with a NEW key (RecordPaymentModal
        // mints per payment).
        // SQ6-BUG-07: same key + different payload is a key collision,
        // not a retry — 409. A pre-fix row carries no stored hash: fall
        // back to the old key-only answer for those.
        const hash = paymentPayloadHash(partyType, partyId, data);
        if (row.idempotency_payload_hash && row.idempotency_payload_hash !== hash) {
          fail(409, {
            message: `Idempotency key already used with a different payment payload. The key already recorded ${row.payment_number || `#${row.id}`} — use a new key instead of retrying with different details.`,
            id: row.id, payment_number: row.payment_number, already_posted: true, payload_mismatch: true,
          });
        }
        const [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ?', [row.id]);
        return { ...row, allocations: allocs, _idempotentReplay: true };
      }
    }
  }
  const amount = r2(Number(data.amount));
  if (amount <= 0) vfail({ amount: 'Payment amount must be greater than zero.' });

  const isCustomer = partyType === 'customer';
  const invTable = isCustomer ? 'sale_invoices' : 'purchase_invoices';
  const invTotalCol = isCustomer ? 'total' : 'total_amount';
  const invPaidCol = isCustomer ? 'total_receive' : 'total_paid';
  const invType = isCustomer ? 'sale_invoice' : 'purchase_invoice';
  const partyCol = isCustomer ? 'customer_id' : 'supplier_id';
  const partyNameCol = isCustomer ? 'posted_number' : 'posted_number';

  let totalAllocated = 0;
  const allocationsToCreate = [];
  for (const [invoiceId, allocAmount] of aggregateAllocations(data.allocations)) {
    const [invRows] = await conn.query(
      `SELECT * FROM ${invTable} WHERE id = ? AND ${partyCol} = ? FOR UPDATE`, [invoiceId, partyId]);
    const invoice = invRows[0];
    if (!invoice) {
      vfail({ allocations: `${isCustomer ? 'Sale' : 'Purchase'} invoice #${invoiceId} not found for this ${isCustomer ? 'customer' : 'supplier'}.` });
    }
    if (invoice.status === 'reversed') {
      vfail({ allocations: `Invoice ${invoice.posted_number} is reversed and cannot receive payments.` });
    }
    const invTotal = Number(invoice[invTotalCol] || 0);
    const invPaid = Number(invoice[invPaidCol] || 0);
    const remainingDue = Math.max(invTotal - invPaid, 0);
    if (allocAmount > remainingDue + 0.001) {
      vfail({ allocations: `Allocated amount (${allocAmount}) exceeds invoice ${invoice.posted_number} due balance (${remainingDue}).` });
    }
    totalAllocated = r2(totalAllocated + allocAmount);
    allocationsToCreate.push({ invoice, amount: allocAmount });
  }
  if (totalAllocated > amount + 0.001) {
    vfail({ allocations: `Total allocated (${totalAllocated}) exceeds payment amount (${amount}).` });
  }

  const unapplied = r2(Math.max(amount - totalAllocated, 0));
  const paymentNumber = await generatePaymentNumber(conn, partyType);
  const payMethod = data.payment_method || 'cash';
  const isCheque = payMethod === 'cheque';
  const chequeStatus = chequeStatusFor(data);
  const chequeDate = data.cheque_date ? String(data.cheque_date).slice(0, 10) : null;

  const [ins] = await conn.query(
    `INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount, allocated_amount,
       unapplied_amount, payment_method, reference, status, notes, idempotency_key, idempotency_payload_hash, created_by_id, terminal_id,
       cheque_number, bank_name, cheque_date, cheque_status, cleared_at, account_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [paymentNumber, partyType, partyId, data.payment_date ? String(data.payment_date).slice(0, 10) : todayStr(),
     amount, totalAllocated, unapplied, payMethod,
     data.reference ?? (data.cheque_number ?? null), data.notes ?? null,
     data.idempotency_key ?? null,
     data.idempotency_key ? paymentPayloadHash(partyType, partyId, data) : null,
     user ? user.id : null, currentTerminalId(),
     isCheque ? (data.cheque_number ?? data.reference ?? null) : null,
     isCheque ? (data.bank_name ?? null) : null,
     isCheque ? (chequeDate || (data.payment_date ? String(data.payment_date).slice(0, 10) : todayStr())) : null,
     isCheque ? chequeStatus : null,
     isCheque && chequeStatus === 'cleared' ? new Date().toISOString().slice(0, 19).replace('T', ' ') : null,
     data.account_id ? Number(data.account_id) : null]);
  const paymentId = ins.insertId;

  for (const item of allocationsToCreate) {
    await conn.query(
      'INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount) VALUES (?, ?, ?, ?)',
      [paymentId, invType, item.invoice.id, item.amount]);
    const curPaid = Number(item.invoice[invPaidCol] || 0);
    await conn.query(
      `UPDATE ${invTable} SET ${invPaidCol} = ? WHERE id = ?`, [r2(curPaid + item.amount), item.invoice.id]);
  }

  // Party ledger entry (payment received / made).
  // R15-BUG-02: the ledger description is built as
  // `Payment via <method>: <notes>` into customer/supplier_ledgers.description
  // (varchar 255), so notes over ~237 chars 500'd. Truncate at the source
  // (same txnDesc() pattern as the expenses fix) — the payment itself keeps
  // the full notes in payments.notes (TEXT).
  const ledgerDesc = (s) => String(s ?? '').slice(0, 255);
  const methodLabel = payMethod.charAt(0).toUpperCase() + payMethod.slice(1).replace(/_/g, ' ');
  const methodLabelFull = (isCheque && chequeStatus && chequeStatus !== 'cleared')
    ? `${methodLabel} (${chequeStatus.toUpperCase()})` : methodLabel;
  const notesText = data.notes ? `: ${data.notes}` : '';
  const paymentRef = paymentNumber + (data.reference ? ` (${data.reference})` : '');
  if (isCustomer) {
    await conn.query(
      `INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, credited_amount, payment_ref, payment_id, description, created_by)
       VALUES (?, ?, 'payment', 0, ?, ?, ?, ?, ?)`,
      [partyId, data.payment_date ? String(data.payment_date).slice(0, 10) : todayStr(), amount, paymentRef, paymentId,
       ledgerDesc(`Payment via ${methodLabelFull}${notesText}`), user ? user.id : null]);
  } else {
    await conn.query(
      `INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, debited_amount, payment_ref, payment_id, description, created_by)
       VALUES (?, ?, 'payment', 0, ?, ?, ?, ?, ?)`,
      [partyId, data.payment_date ? String(data.payment_date).slice(0, 10) : todayStr(), amount, paymentRef, paymentId,
       ledgerDesc(`Payment via ${methodLabelFull}${notesText}`), user ? user.id : null]);
  }

  const [rows] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [paymentId]);
  const [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ?', [paymentId]);
  const created = { ...rows[0], allocations: allocs };
  // Cash in Hand (SQ14-BUG-01): a cash payment, a cheque recorded already
  // cleared, or a settled non-cash payment moves the resolved account now;
  // a pending/deposited cheque or a credit note moves nothing yet.
  await postPaymentCashMovement(conn, created, user);
  return created;
}

async function reversePayment(conn, payment, reason, user) {
  const [lockedRows] = await conn.query('SELECT * FROM payments WHERE id = ? FOR UPDATE', [payment.id]);
  const locked = lockedRows[0];
  if (!locked || locked.status === 'reversed') {
    vfail({ payment: 'This payment has already been reversed.' });
  }
  payment = locked;
  const [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ?', [payment.id]);
  for (const alloc of allocs) {
    if (alloc.invoice_type === 'sale_invoice') {
      await conn.query('UPDATE sale_invoices SET total_receive = GREATEST(0, ROUND(total_receive - ?, 2)) WHERE id = ?',
        [Number(alloc.amount), alloc.invoice_id]);
    } else {
      await conn.query('UPDATE purchase_invoices SET total_paid = GREATEST(0, ROUND(total_paid - ?, 2)) WHERE id = ?',
        [Number(alloc.amount), alloc.invoice_id]);
    }
  }
  const isCreditNote = payment.payment_method === 'credit_note';
  // SQ6-BUG-05 (S3, R18-BUG-02 audit-history class): the old code DELETEd
  // the original customer/supplier ledger rows here, so the party's
  // statement lost all trace of the payment (and the customer delete guard
  // — 422 while ledger rows exist — was silently defeated: the customer
  // became deletable). Post an offsetting (negative) ledger entry and keep
  // the original rows, exactly like account_transactions already does for
  // the cash side (reversePaymentCashMovement posts the opposite movement).
  // entry_type stays 'payment' (the CHECK constraint allows only
  // invoice/payment/manual) with a negated amount: the statement math
  // (running -= credited/debited) nets the pair to zero, the summary
  // totals net to zero, and the aging/receivables queries clamp each row
  // with GREATEST(0, ...) so the reversal row contributes 0 there.
  // A customer whose payment was reversed therefore correctly STAYS
  // undeletable (rows exist, netted to zero) — do not weaken that guard.
  if (payment.party_type === 'customer') {
    const [orig] = await conn.query(
      "SELECT * FROM customer_ledgers WHERE payment_id = ? AND entry_type = 'payment' ORDER BY id ASC", [payment.id]);
    for (const row of orig) {
      const amt = r2(Number(row.credited_amount ?? payment.amount ?? 0));
      await conn.query(
        `INSERT INTO customer_ledgers (customer_id, entry_date, entry_type, is_manual, credited_amount, payment_ref, payment_id, description, created_by)
         VALUES (?, ?, 'payment', 0, ?, ?, ?, ?, ?)`,
        [row.customer_id, todayStr(), -amt, row.payment_ref ?? payment.payment_number,
         payment.id, `Reversal of payment ${payment.payment_number}`, user ? user.id : null]);
    }
  } else {
    const [orig] = await conn.query(
      "SELECT * FROM supplier_ledgers WHERE payment_id = ? AND entry_type = 'payment' ORDER BY id ASC", [payment.id]);
    for (const row of orig) {
      const amt = r2(Number(row.debited_amount ?? payment.amount ?? 0));
      await conn.query(
        `INSERT INTO supplier_ledgers (supplier_id, entry_date, entry_type, is_manual, debited_amount, payment_ref, payment_id, description, created_by)
         VALUES (?, ?, 'payment', 0, ?, ?, ?, ?, ?)`,
        [row.supplier_id, todayStr(), -amt, row.payment_ref ?? payment.payment_number,
         payment.id, `Reversal of payment ${payment.payment_number}`, user ? user.id : null]);
    }
  }
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  // Correction 2: idempotency_key + hash stay on the reversed row
  // permanently — the row is the tombstone.
  await conn.query(
    "UPDATE payments SET status = ?, reversed_at = ?, reversed_by_id = ?, reversal_reason = ? WHERE id = ?",
    ['reversed', now, user ? user.id : null, reason, payment.id]);
  const [rows] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [payment.id]);
  const reversed = { ...rows[0], allocations: allocs };
  // Cash in Hand: reverse the money movement too, if one was posted for
  // this payment (no-op for pending cheques, credit notes, and payments
  // recorded before this change). Runs inside the same transaction,
  // so a guard failure rolls the whole reversal back.
  await reversePaymentCashMovement(conn, reversed, user);
  return reversed;
}

// Allocate an existing posted payment's unapplied amount to invoices.
async function allocatePayment(conn, payment, allocationsInput, user) {
  const [lockedRows] = await conn.query('SELECT * FROM payments WHERE id = ? FOR UPDATE', [payment.id]);
  const locked = lockedRows[0];
  if (!locked) return null;
  if (locked.status !== 'posted') {
    vfail({ payment: 'Only posted payments or credit notes can be allocated.' });
  }
  if (isUnclearedCheque(locked)) {
    vfail({ payment: 'This cheque has not cleared yet, so its unapplied amount cannot be allocated. Clear the cheque first.' });
  }
  const availableUnapplied = r2(Number(locked.unapplied_amount || 0));
  if (availableUnapplied <= 0.001) {
    vfail({ payment: 'This payment has no unapplied credit remaining to allocate.' });
  }
  const isCustomer = locked.party_type === 'customer';
  const invTable = isCustomer ? 'sale_invoices' : 'purchase_invoices';
  const invTotalCol = isCustomer ? 'total' : 'total_amount';
  const invPaidCol = isCustomer ? 'total_receive' : 'total_paid';
  const invType = isCustomer ? 'sale_invoice' : 'purchase_invoice';
  const partyCol = isCustomer ? 'customer_id' : 'supplier_id';

  let totalNewAllocated = 0;
  const toApply = [];
  for (const [invoiceId, allocAmount] of aggregateAllocations(allocationsInput)) {
    const [invRows] = await conn.query(
      `SELECT * FROM ${invTable} WHERE id = ? AND ${partyCol} = ? FOR UPDATE`, [invoiceId, locked.party_id]);
    const invoice = invRows[0];
    if (!invoice) {
      vfail({ allocations: `${isCustomer ? 'Sale' : 'Purchase'} invoice #${invoiceId} not found for this ${isCustomer ? 'customer' : 'supplier'}.` });
    }
    if (invoice.status === 'reversed') {
      vfail({ allocations: `Invoice ${invoice.posted_number} is reversed and cannot receive allocations.` });
    }
    const remainingDue = Math.max(Number(invoice[invTotalCol] || 0) - Number(invoice[invPaidCol] || 0), 0);
    if (allocAmount > remainingDue + 0.001) {
      vfail({ allocations: `Allocation of ${allocAmount} exceeds remaining balance (${remainingDue}) on invoice ${invoice.posted_number}.` });
    }
    toApply.push({ invoice, invoiceType: invType, amount: allocAmount });
    totalNewAllocated = r2(totalNewAllocated + allocAmount);
  }
  if (totalNewAllocated <= 0) {
    vfail({ allocations: 'Please enter a valid allocation amount greater than zero.' });
  }
  if (totalNewAllocated > availableUnapplied + 0.001) {
    vfail({ allocations: `Total allocation (${totalNewAllocated}) exceeds available unapplied credit (${availableUnapplied}).` });
  }

  for (const item of toApply) {
    const [ex] = await conn.query(
      'SELECT * FROM payment_allocations WHERE payment_id = ? AND invoice_type = ? AND invoice_id = ? LIMIT 1',
      [locked.id, item.invoiceType, item.invoice.id]);
    if (ex.length) {
      await conn.query('UPDATE payment_allocations SET amount = ? WHERE id = ?',
        [r2(Number(ex[0].amount) + item.amount), ex[0].id]);
    } else {
      await conn.query(
        'INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount) VALUES (?, ?, ?, ?)',
        [locked.id, item.invoiceType, item.invoice.id, item.amount]);
    }
    const newPaid = r2(Number(item.invoice[invPaidCol] || 0) + item.amount);
    await conn.query(`UPDATE ${invTable} SET ${invPaidCol} = ? WHERE id = ?`, [newPaid, item.invoice.id]);
  }
  const newAllocated = r2(Number(locked.allocated_amount || 0) + totalNewAllocated);
  const newUnapplied = r2(Math.max(Number(locked.amount) - newAllocated, 0));
  await conn.query('UPDATE payments SET allocated_amount = ?, unapplied_amount = ? WHERE id = ?',
    [newAllocated, newUnapplied, locked.id]);

  const [rows] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [locked.id]);
  const [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ?', [locked.id]);
  return { ...rows[0], allocations: allocs };
}

// Apply a party's available unapplied payments / credit notes (FIFO) to the
// requested invoices. Returns { allocated_total, payments }.
async function applyPartyCredits(conn, partyType, partyId, allocationsInput, user) {
  const [credits] = await conn.query(
    `SELECT * FROM payments WHERE party_type = ? AND party_id = ? AND status = 'posted' AND unapplied_amount > 0
       AND NOT (payment_method = 'cheque' AND COALESCE(cheque_status, 'pending') <> 'cleared')
     ORDER BY payment_date ASC, id ASC FOR UPDATE`, [partyType, partyId]);
  const totalAvailable = r2(credits.reduce((s, c) => s + Number(c.unapplied_amount || 0), 0));
  if (totalAvailable <= 0.001) {
    vfail({ credits: 'No unapplied payments or credit notes are available for this party.' });
  }
  const invoiceBuckets = aggregateAllocations(allocationsInput);
  let totalRequested = 0;
  for (const amt of invoiceBuckets.values()) totalRequested = r2(totalRequested + amt);
  if (totalRequested <= 0) {
    vfail({ allocations: 'Please specify at least one invoice allocation amount greater than zero.' });
  }
  if (totalRequested > totalAvailable + 0.001) {
    vfail({ allocations: `Requested credit application (${totalRequested}) exceeds total available unapplied credit (${totalAvailable}).` });
  }
  const updatedPayments = [];
  let totalAllocatedAcrossAll = 0;
  for (const credit of credits) {
    let creditRemaining = r2(Number(credit.unapplied_amount));
    if (creditRemaining <= 0.001) continue;
    const perPayment = [];
    for (const [invId, needed] of invoiceBuckets.entries()) {
      if (needed <= 0.001 || creditRemaining <= 0.001) continue;
      const slice = r2(Math.min(creditRemaining, needed));
      if (slice > 0) {
        perPayment.push({ invoice_id: invId, amount: slice });
        invoiceBuckets.set(invId, r2(needed - slice));
        creditRemaining = r2(creditRemaining - slice);
        totalAllocatedAcrossAll = r2(totalAllocatedAcrossAll + slice);
      }
    }
    if (perPayment.length) {
      updatedPayments.push(await allocatePayment(conn, credit, perPayment, user));
    }
  }
  return { allocated_total: totalAllocatedAcrossAll, payments: updatedPayments };
}

// Post-dated cheque lifecycle: pending -> deposited -> cleared | bounced.
async function updateChequeStatus(conn, payment, newStatus, accountId, reason, user) {
  const [lockedRows] = await conn.query('SELECT * FROM payments WHERE id = ? FOR UPDATE', [payment.id]);
  const locked = lockedRows[0];
  if (!locked) return null;
  if (locked.payment_method !== 'cheque') {
    vfail({ payment: 'Cheque lifecycle transitions are only valid for cheque payments.' });
  }
  if (locked.status === 'reversed' && newStatus !== 'bounced') {
    vfail({ payment: 'Cannot update cheque status on a reversed payment.' });
  }
  if (!['deposited', 'cleared', 'bounced'].includes(newStatus)) {
    vfail({ status: 'Invalid cheque status. Allowed: deposited, cleared, bounced.' });
  }
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');

  if (newStatus === 'deposited') {
    if (['cleared', 'bounced'].includes(locked.cheque_status)) {
      vfail({ status: `Cannot mark a ${locked.cheque_status} cheque as deposited.` });
    }
    // Deposit account must be an active BANK account — never Cash in
    // Hand or a wallet.
    const depositAccount = await resolveChequeAccount(conn, accountId || locked.account_id || null);
    await conn.query('UPDATE payments SET cheque_status = ?, account_id = ? WHERE id = ?',
      ['deposited', depositAccount.id, locked.id]);
  } else if (newStatus === 'cleared') {
    if (locked.cheque_status === 'bounced') vfail({ status: 'Cannot clear a bounced cheque.' });
    if (locked.cheque_status === 'cleared' && locked.cleared_at) {
      // idempotent re-clear: the cash already moved when the cheque first
      // cleared (at record time, or on the first clearance).
    } else {
      await conn.query('UPDATE payments SET cheque_status = ?, cleared_at = ?, account_id = COALESCE(?, account_id) WHERE id = ?',
        ['cleared', now, accountId || null, locked.id]);
      // Cash in Hand: the money is in hand now. Post the movement unless
      // one already exists for this payment (a cheque recorded already
      // cleared moved its cash at record time).
      const [[after]] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [locked.id]);
      const refType = after.party_type === 'customer' ? 'customer_payment' : 'supplier_payment';
      const [existing] = await conn.query(
        'SELECT id FROM account_transactions WHERE reference_type = ? AND reference_id = ? LIMIT 1',
        [refType, locked.id]);
      if (!existing.length) await postPaymentCashMovement(conn, after, user);
    }
  } else {
    // bounced: reverse the payment (if not already), then mark bounced.
    let current = locked;
    if (current.status !== 'reversed') {
      current = await reversePayment(conn, current, reason || 'Cheque Dishonoured / Bounced', user);
    }
    await conn.query('UPDATE payments SET cheque_status = ?, bounced_at = ? WHERE id = ?',
      ['bounced', now, current.id]);
  }
  const [rows] = await conn.query('SELECT * FROM payments WHERE id = ? LIMIT 1', [locked.id]);
  // Keep the cheque register in step whichever endpoint moved it.
  await conn.query(
    `UPDATE cheque_register SET status = ?,
       deposit_account_id = COALESCE(?, deposit_account_id),
       deposited_at = CASE WHEN ? = 'deposited' THEN COALESCE(deposited_at, ?) ELSE deposited_at END,
       cleared_at = CASE WHEN ? = 'cleared' THEN COALESCE(cleared_at, ?) ELSE cleared_at END,
       bounced_at = CASE WHEN ? = 'bounced' THEN COALESCE(bounced_at, ?) ELSE bounced_at END
     WHERE payment_id = ?`,
    [newStatus, rows[0].account_id || null,
     newStatus, now, newStatus, now, newStatus, now, locked.id]).catch(() => {});
  const [allocs] = await conn.query('SELECT * FROM payment_allocations WHERE payment_id = ?', [locked.id]);
  return { ...rows[0], allocations: allocs };
}

module.exports = {
  generatePaymentNumber,
  recordPayment,
  reversePayment,
  allocatePayment,
  applyPartyCredits,
  updateChequeStatus,
  getAllocatedAmountForInvoice,
  detachInvoiceAllocations,
};
