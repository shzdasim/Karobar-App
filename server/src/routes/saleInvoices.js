// Sale invoices — port of App\Http\Controllers\SaleInvoiceController.
// Routes, request fields and response shapes match Laravel 1:1; totals are
// server-authoritative (see services/invoiceCalc.js) and stock moves go
// through the batched engine (services/stock.js): one transaction per save,
// O(1) stock statements regardless of line count.
//
// NOT carried over (accounts module is Phase 3): financial-account deposits
// and cash-drawer recordings. Invoice totals, stock, ledgers and credit
// handling are fully implemented.
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { pool } = require('../db');
const { invalidateDashboardOnMutation } = require('../services/dashboardCache');
const { paginate, pageParams, validationError, serialize, todayStr, isCalendarDate, allocDocumentNumber, peekDocumentNumber } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { signedUrl, requireSignedOrBearer } = require('../services/signedUrls');
// Phase 0.4 print scope: document type + id + paper/template params.
const salePrintScope = (id, q) => `print:sale_invoice:${id}:type=${String(q.type||'a4').toLowerCase()==='thermal'?'thermal':'a4'}:template=${String(q.template||'standard').toLowerCase()}`;
const {
  calculateAndValidateSale, canOverrideCredit, canOverrideExpired,
  resolveAuthorizingUser, vfail, fail, r2, isAdminUser, canUser,
} = require('../services/invoiceCalc');
const {
  toNum, bulkInsert, validateSaleAvailability, applySaleDeltas,
  createCustomerInvoiceLedger, deleteCustomerInvoiceLedger,
  customerNetBalance, getAllocatedAmountForInvoice, detachInvoiceAllocations,
  findPostedSettleAllocations,
} = require('../services/stock');
const { applyPartyCredits } = require('../services/payments');
const { deposit, withdraw, resolveAccount, invoiceMoneyMovedByAccount, resolveSalePaymentAccount, resolveChequeAccount, isDefaultCashDrawerAccount, keepDrawerAsIs, recordDrawerSkip, piMethodLabel, SETTLED_NONCASH_METHODS } = require('../routes/accounts');
const { checkStringLengths } = require('../crud');
const { currentTerminalId, emitActorEvent } = require('../services/actorContext');
const { recordEntityTombstone, findEntityTombstone, ensureTable: ensureIdempotencyTable } = require('../services/idempotency');
const { emitBillingEvent, ensureLiveBillingTable, wakeLiveBillingPublisher } = require('../services/liveBilling');
const { maybeTriggerFbrAutoSync } = require('./fbr');
const {
  ensurePrescriptionsTable, storePrescriptionFile, serializePrescription,
  listPrescriptions, attachStagedPrescriptions, sweepStaleStaged, deletePrescriptionRow,
} = require('../services/prescriptions');
const { validateRxRequirements } = require('../services/rxValidation');
const clinicalChecks = require('../services/clinicalChecks');
const purchaseTax = require('../services/purchaseTax');

// Gap #6: clinical_warning spread for warn-mode sale responses, and the
// critical actor-event audit for a used manager override (same tx as the
// sale; detail kept compact — actor_events detail is capped at 2000 chars).
function clinicalWarningFields(result) {
  return result?.warning
    ? { clinical_warning: result, clinical_findings: result.findings }
    : {};
}
async function emitClinicalOverride(conn, result, invoiceId, postedNumber) {
  if (!result?.override) return;
  await emitActorEvent(conn, {
    action: 'clinical_override', entityType: 'sale_invoice', entityId: invoiceId,
    detail: {
      posted_number: postedNumber, via: result.via,
      reason: result.reason,
      authorizing_user_id: result.authorizingUser.id,
      authorizing_user_name: result.authorizingUser.name,
      findings: result.findings.slice(0, 10).map((f) => ({
        type: f.type, severity: f.severity,
        products: f.products.map((x) => x.name),
        message: String(f.message).slice(0, 200),
      })),
      findings_total: result.findings.length,
    },
  });
}
const loyalty = require('../services/loyalty');
const channelSep = require('../services/channelSeparation');
const insurance = require('../services/insurance');
const advanceTax = require('../services/advanceTax');
const distribution = require('../services/distribution');
const distributionModule3 = require('../services/distributionModule3');
const periodLock = require('../services/periodLock');

// City Pharmacy online order -> sale invoice (Malik 2026-12-18): the
// desk moves an order into this form prefilled; SAVING the invoice is
// what marks the order "Invoice generated / Packed" and notifies the
// customer's phone. Lazy requires: customerAppStatus -> relay ->
// bookerFirebase is heavy and only needed for order-linked saves.
const CUSTOMER_ORDER_PRE_INVOICE = ['received', 'under_review', 'accepted', 'packing'];
async function validateCustomerOrderForInvoice(orderId) {
  const svc = require('../services/customerAppOrders');
  const loaded = await svc.loadCustomerOrder(pool, orderId);
  if (!loaded || loaded.order.channel !== 'customer_app') {
    return { error: { status: 422, body: {
      message: 'That online order was not found. Go back to Online Orders and open it again.',
      errors: { customer_order_id: ['Online order not found.'] },
    } } };
  }
  const order = loaded.order;
  if (order.sale_invoice_id) {
    return { error: { status: 422, body: {
      message: `Order ${order.reference} already has a sale invoice — a second invoice cannot be created for the same order.`,
      errors: { customer_order_id: ['Already invoiced.'] },
      sale_invoice_id: order.sale_invoice_id,
    } } };
  }
  if (!CUSTOMER_ORDER_PRE_INVOICE.includes(order.status)) {
    return { error: { status: 422, body: {
      message: `Order ${order.reference} is ${order.status} and cannot be invoiced.`,
      errors: { customer_order_id: [`Cannot invoice a ${order.status} order.`] },
    } } };
  }
  if (svc.prescriptionHoldFor(order, loaded.items)) {
    return { error: { status: 422, body: {
      message: svc.prescriptionHoldReasonFor(order, loaded.items)
        || 'This order is held: narcotic medicine without an accepted prescription.',
      errors: { customer_order_id: ['Prescription hold.'] },
    } } };
  }
  return { order };
}
// After commit: push the new stage to the customer's phone and attach
// any uploaded prescription files to the invoice. Best-effort — the
// sale already committed; a relay failure self-heals on the next
// transition and must never fail the save response.
async function afterCustomerOrderInvoiced(orderId, invoiceId) {
  try {
    const svc = require('../services/customerAppOrders');
    const rxFiles = require('../services/customerAppPrescriptions');
    const loaded = await svc.loadCustomerOrder(pool, orderId);
    if (loaded) {
      await rxFiles.attachPrescriptionFilesToInvoice(loaded.order, invoiceId)
        .catch(() => 0);
    }
    const { syncOrderStatus } = require('../services/customerAppStatus');
    await syncOrderStatus(orderId);
  } catch (e) {
    console.error('[customer-app] post-invoice status sync failed (sale unaffected):', e.message);
  }
}
// Invoice edited while linked to a customer order: re-sync the
// status doc so the phone's invoice snapshot (invoice_no /
// invoice_total / discount_amount / delivery_fee / invoice_items /
// fulfilment) is the edited bill, live. Best-effort — the edit
// already committed and must never fail on a relay write.
async function syncCustomerOrderForInvoice(invoiceId) {
  try {
    const [rows] = await pool.query(
      `SELECT id FROM order_requests
        WHERE sale_invoice_id = ? AND channel = 'customer_app' LIMIT 1`,
      [invoiceId]).catch(() => [[]]);
    if (!rows.length) return;
    const { syncOrderStatus } = require('../services/customerAppStatus');
    await syncOrderStatus(rows[0].id);
  } catch (e) {
    console.error('[customer-app] post-edit status sync failed (sale unaffected):', e.message);
  }
}
// Invoice deleted/reversed while the order is still only packed:
// unlink and put the order back to Accepted so staff can move it to a
// fresh invoice. Once dispatched/delivered the order history stands
// (flagged in the audit trail by the caller response).
async function unlinkCustomerOrderFromInvoice(conn, invoiceId) {
  const [rows] = await conn.query(
    `SELECT id, reference, status FROM order_requests
      WHERE sale_invoice_id = ? AND channel = 'customer_app' LIMIT 1`, [invoiceId])
    .catch(() => [[]]);
  if (!rows.length) return null;
  const order = rows[0];
  if (order.status === 'invoiced') {
    await conn.query(
      `UPDATE order_requests SET sale_invoice_id = NULL, status = 'accepted',
         invoiced_at = NULL, updated_at = NOW() WHERE id = ?`, [order.id]);
    return { ...order, unlinked: true };
  }
  return { ...order, unlinked: false };
}

const router = express.Router();

// Day-mimic fix: Walk-In is a necessary system customer. If the row is
// absent (fresh/PD2010 DB, or deleted), create it — never fall back to
// the lowest-id NAMED customer, which billed counter sales to a real
// person's account.
async function ensureWalkInCustomerId() {
  const [walkIn] = await pool.query(
    "SELECT id FROM customers WHERE LOWER(TRIM(name)) LIKE '%walk%in%' ORDER BY id ASC LIMIT 1");
  if (walkIn.length) return walkIn[0].id;
  const [ins] = await pool.query("INSERT INTO customers (name) VALUES ('Walk-In Customer')");
  return ins.insertId;
}

router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) return res.status(404).json({ message: 'Sale invoice not found' });
  next();
});

router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) {
    return res.status(404).json({ message: 'Not found' });
  }
  next();
});

// SQ4-BUG-01 (fix run 4): the double-submit guard used to dedup ANY identical
// sale created within 5 seconds of the first — including a legitimate second
// sale entered sequentially (two walk-in customers buying the same item). A
// time window cannot tell those apart: on this stack (synchronous node:sqlite,
// every await a microtask) "concurrent" requests execute strictly one after
// another, so an in-flight-only guard never sees overlap either (proven by
// fix-run-4 probe F5: 5 simultaneous identical POSTs all created under the
// in-flight map). The guard is therefore keyed on a CLIENT-SUPPLIED
// idempotency key, following the payments precedent (payments.idempotency_key
// + unique index, generated per checkout in RecordPaymentModal): the POS and
// the sale forms send a fresh key per checkout/invoice and reuse it only on
// retry, so a retry dedups while a distinct sequential sale always creates.
// No-key requests are never deduped. The key lives in the DB column
// (sale_invoices.idempotency_key, unique index) — the durable record — plus
// two in-process maps: in-flight keys (a concurrent same-key submit waits
// for the first and is answered with its invoice) and completed keys (a
// sequential same-key retry within the TTL is answered from memory without
// re-running the sale). The maps are a fast path only; the DB lookup inside
// the transaction is authoritative, and the unique index is the backstop.
const IDEM_TTL_MS = 10 * 60 * 1000;
const inFlightIdemKeys = new Map(); // idemKey -> { promise, resolve }
const completedIdemKeys = new Map(); // idemKey -> { id, posted_number, expiresAt }
const IDEM_WAIT_MS = 15000; // longer than the GET_LOCK(10s) wait + tx time
function waitForInFlightIdem(entry) {
  return Promise.race([
    entry.promise,
    new Promise((resolve) => setTimeout(() => resolve({ timedOut: true }), IDEM_WAIT_MS)),
  ]);
}
function completedIdemLookup(idemKey) {
  const hit = completedIdemKeys.get(idemKey);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) { completedIdemKeys.delete(idemKey); return null; }
  return hit;
}

// SQ5-BUG-01 (fix run 5): the key alone is not an identity. The canonical
// payload hash binds a key to ONE submission: customer, invoice/sale type,
// date, items (product/qty/bonus/price/sub-total, order-insensitive) and
// the computed money (gross/discounts/tax/total/received) plus the payment
// method. Batch numbers, expiry, remarks and doctor/patient metadata are
// deliberately NOT part of it — a retry that re-picks a batch or corrects
// a remark is still the same sale. The hash is computed from the
// server-validated payload (calc items), never from client-supplied
// totals, so two requests hash equal exactly when they describe the same
// sale. Stored in sale_invoices.idempotency_payload_hash at insert.
function idempotencyPayloadHash(d, items, legacy = false) {
  const canonical = {
    customer_id: Number(d.customer_id || 0),
    invoice_type: d.invoice_type || 'debit',
    sale_type: d.sale_type || 'retail',
    wholesale_type: d.wholesale_type || 'unit',
    date: String(d.date).slice(0, 10),
    items: (items || []).map((it) => ({
      product_id: Number(it.product_id),
      quantity: Number(it.quantity) || 0,
      bonus: Number(it.bonus) || 0,
      price: r2(Number(it.price) || 0),
      sub_total: r2(Number(it.sub_total) || 0),
    })).sort((a, b) => a.product_id - b.product_id || a.price - b.price || a.quantity - b.quantity),
    gross_amount: r2(Number(d.gross_amount) || 0),
    item_discount: r2(Number(d.item_discount) || 0),
    discount_amount: r2(Number(d.discount_amount) || 0),
    tax_amount: r2(Number(d.tax_amount) || 0),
    total: r2(Number(d.total) || 0),
    total_receive: r2(Number(d.total_receive) || 0),
    loyalty_redeem_points: Math.trunc(Number(d.loyalty_redeem_points) || 0),
    insurance_policy_id: d.insurance_policy_id ? Number(d.insurance_policy_id) : null,
    insurance_pre_auth_no: d.insurance_pre_auth_no || null,
    insurance_claim_no: d.insurance_claim_no || null,
    advance_tax_mode: d.advance_tax_mode || null,
    advance_tax_amount: r2(Number(d.advance_tax_amount) || 0),
    advance_tax_cpr_no: d.advance_tax_cpr_no || null,
    payment_method: d.payment_method || 'cash',
  };
  if (!legacy) {
    // Tender identity: the same key with the same bill but a different
    // account, split legs or store-credit application is a DIFFERENT
    // sale (money lands elsewhere / credit is consumed) — the old hash
    // replayed the first invoice for all of those.
    canonical.account_id = d.account_id ? Number(d.account_id) : null;
    canonical.apply_credit_amount = r2(Number(d.apply_credit_amount) || 0);
    canonical.money_receive = r2(d._money_receive !== undefined
      ? Number(d._money_receive) || 0
      : Number(d.total_receive || 0) - Number(d._loyalty_amount || 0)
        - Number(d._insurance_amount || 0));
    canonical.split_payments = (Array.isArray(d.split_payments) ? d.split_payments : [])
      .map((leg) => ({
        payment_method: leg?.payment_method || 'cash',
        account_id: leg?.account_id ? Number(leg.account_id) : null,
        amount: r2(Number(leg?.amount) || 0),
      }))
      .sort((a, b) => a.payment_method.localeCompare(b.payment_method)
        || (a.account_id || 0) - (b.account_id || 0) || a.amount - b.amount);
  }
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

// A stored hash from before the tender fields were added still proves a
// retry of that sale; only a hash matching NEITHER form is a collision.
function idemHashMatches(storedHash, d, items) {
  if (!storedHash) return true;
  return storedHash === d.idempotency_payload_hash
    || storedHash === idempotencyPayloadHash(d, items, true);
}

// Correction 2 (ChatGPT Phase 1A review): reversal NEVER releases the
// original key — key+hash stay on the reversed row permanently (the row
// is the tombstone), so a delayed retry returns the original reversed
// sale and can never recreate it. The in-memory completed map must
// still forget it on reversal, otherwise a retry within the 10-min TTL
// would be answered from memory WITHOUT the reversed status; evicting
// forces the authoritative DB lookup, which answers with status
// visible. The maps are keyed `idem:<userId>:<terminalId>:<key>`; evict
// by raw-key suffix so a reversal by any user/admin clears it. A
// corrected sale after reversal is a NEW sale with a NEW key (the POS
// and forms mint a fresh key per invoice/cart).
function evictIdemKey(rawKey) {
  if (!rawKey) return;
  const suffix = `:${String(rawKey)}`;
  for (const [k] of completedIdemKeys) if (k.endsWith(suffix)) completedIdemKeys.delete(k);
  for (const [k] of inFlightIdemKeys) if (k.endsWith(suffix)) inFlightIdemKeys.delete(k);
}

// 409 body for a key reused with a different payload: the caller reused a
// key for a different sale. Naming the original invoice lets the client
// tell a true retry (200) from a key collision (409) — and, on the POS, the
// operator can see the sale that already exists instead of re-ringing it.
function idemMismatchBody(row) {
  return {
    message: `Idempotency key already used with a different sale payload. The key already recorded ${row.posted_number || `#${row.id}`} — start a new sale instead of retrying this one.`,
    id: row.id, posted_number: row.posted_number, already_posted: true, payload_mismatch: true,
  };
}

// ---- Printable invoice page (opened from print-url in a new window, no
// bearer header is sent there, so this one route is intentionally public —
// read-only rendering of a single invoice. Laravel signs its URL for 5 min;
// this build serves the same page without a signature.) ----
// Phase 0.4: signed-URL/Bearer only; unsigned/expired/tampered -> 403.
router.get('/:id/print', requireSignedOrBearer((req) => salePrintScope(req.params.id, req.query)), async (req, res, next) => {
  try {
    const [invRows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.id]);
    if (!invRows.length) return res.status(404).send('Invoice not found');
    const inv = invRows[0];
    const [custRows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [inv.customer_id]);
    const [itemRows] = await pool.query(
      `SELECT sii.*, p.name AS product_name, p.product_code, p.barcode, p.default_dosage FROM sale_invoice_items sii
       LEFT JOIN products p ON p.id = sii.product_id WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [inv.id]);
    const [setRows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    const setting = setRows[0] || {};
    // Single resolution service; template resolves from Settings at
    // RENDER time unless explicitly overridden. Invalid = loud 422.
    const { resolveOrSend } = require('../services/printResolution');
    const resolvedPrint = resolveOrSend(res, setting, { paper: req.query.type, template: req.query.template });
    if (!resolvedPrint) return;
    const { paper, template } = resolvedPrint;
    const cust = custRows[0] || {};
    // Cashier name for the layout designer (best-effort: a missing
    // user row prints no cashier line, never breaks the print).
    let cashierName = '';
    if (inv.user_id) {
      try {
        const [userRows] = await pool.query('SELECT name FROM users WHERE id = ? LIMIT 1', [inv.user_id]);
        cashierName = userRows[0]?.name || '';
      } catch (_) { cashierName = ''; }
    }
    const netDue = await customerNetBalance(pool, Number(inv.customer_id)).catch(() => 0);
    const doc = {
      kind: 'sale_invoice',
      title: 'SALE INVOICE',
      docNo: inv.posted_number || String(inv.id),
      channel: inv.sale_type || 'retail',
      date: String(inv.date || '').slice(0, 10),
      partyLabel: 'Customer',
      partyName: cust.name || 'Walk-in Customer',
      partyPhone: cust.phone || '',
      partyAddress: cust.address || '',
      // Distribution invoice: customer licence/NTN snapshot (Settings
      // toggle, default on). Never CNIC.
      partyLicenceLine: (inv.sale_type === 'wholesale' && Number(setting.distribution_print_licence_ntn ?? 1) !== 0)
        ? [inv.customer_licence_no ? `Drug Licence No: ${inv.customer_licence_no}` : '',
           inv.customer_ntn ? `NTN: ${inv.customer_ntn}` : ''].filter(Boolean).join(' \u2022 ')
        : '',
      modeLabel: 'Type',
      modeValue: `${inv.invoice_type || 'cash'} / ${inv.sale_type || 'retail'}`,
      doctorName: inv.doctor_name || '',
      patientName: inv.patient_name || '',
      gross: Number(inv.gross_amount || 0),
      itemDiscount: Number(inv.item_discount || 0),
      billDiscount: Number(inv.discount_amount || 0),
      tax: Number(inv.tax_amount || 0),
      taxPct: Number(inv.tax_percentage || 0),
      billDiscountPct: Number(inv.discount_percentage || 0),
      total: Number(inv.total || 0),
      received: Number(inv.total_receive || 0),
      loyaltyPointsEarned: Math.trunc(Number(inv.loyalty_points_earned) || 0),
      loyaltyPointsRedeemed: Math.trunc(Number(inv.loyalty_points_redeemed) || 0),
      loyaltyRedeemAmount: Number(inv.loyalty_redeem_amount || 0),
      loyaltyPointsBalance: cust.loyalty_points_balance === undefined
        || cust.loyalty_points_balance === null
        ? null : Math.trunc(Number(cust.loyalty_points_balance) || 0),
      // Insurance split (gap #7): printed only when a policy was billed.
      insurancePayerName: inv.insurance_payer_name || '',
      insuranceMemberNo: inv.insurance_member_no || '',
      insurancePreAuthNo: inv.insurance_pre_auth_no || '',
      insuranceClaimNo: inv.insurance_claim_no || '',
      insuranceCopayPercent: inv.insurance_copay_percent === null
        || inv.insurance_copay_percent === undefined
        ? null : Number(inv.insurance_copay_percent),
      insurancePatientAmount: Number(inv.insurance_patient_amount || 0),
      insuranceInsurerAmount: Number(inv.insurance_insurer_amount || 0),
      // Advance tax u/s 236H (wholesale only; zero prints no row).
      advanceTaxAmount: Number(inv.advance_tax_amount || 0),
      advanceTaxRate: inv.advance_tax_rate === null || inv.advance_tax_rate === undefined
        ? null : Number(inv.advance_tax_rate),
      advanceTaxMode: inv.advance_tax_mode || '',
      advanceTaxCprNo: inv.advance_tax_cpr_no || '',
      paidLabel: 'Received',
      balanceLabel: 'Remaining (this bill)',
      totalDueLabel: 'Customer total due',
      totalDue: Number(netDue || 0),
      remarks: inv.remarks || '',
      closing: '',
      // Set only after FBR accepts the invoice; blank prints no FBR block.
      fbr_invoice_number: inv.fbr_invoice_number || '',
      staffLabel: 'Cashier',
      staffName: cashierName,
      terminalName: inv.terminal_id ? `Terminal ${inv.terminal_id}` : '',
      paymentMethod: inv.payment_method || '',
      items: itemRows.map((it) => ({
        name: it.product_name || ('#' + it.product_id),
        code: it.product_code || '',
        barcode: it.barcode || it.product_code || '',
        qty: it.quantity,
        bonus: it.bonus || 0,
        price: it.price,
        discPct: it.item_discount_percentage == null ? null : Number(it.item_discount_percentage),
        sub: it.sub_total,
        batch: it.batch_number || '',
        expiry: it.expiry ? String(it.expiry).slice(0, 10) : '',
        dosage: it.default_dosage || '',
      })),
    };
    // Fix E-B1: honour print language on the real print route.
    // Explicit ?lang= wins; absent lang falls back to the customer's
    // saved choice, then the shop default (Settings). Urdu/Both render
    // the RTL template from the same payload/totals as English.
    const { normalizePrintLang, urduInvoicePrintHtml } = require('../services/urduPrintHtml');
    const requestedLang = normalizePrintLang(req.query.lang);
    const customerLang = normalizePrintLang(cust.print_language);
    const shopLang = normalizePrintLang(setting.distribution_print_language);
    const printLang = requestedLang || customerLang || shopLang || 'en';
    if (printLang === 'ur' || printLang === 'both') {
      const m4 = require('../services/distributionModule4');
      const payload = await m4.invoicePrintPayload(
        pool, Number(inv.id), { language: printLang === 'ur' ? 'urdu' : 'both' });
      return res.type('html').send(urduInvoicePrintHtml(payload, {
        language: printLang, paper,
        fontScale: payload.print?.urdu_font_size || setting.distribution_urdu_font_size || 100,
      }));
    }
    const { renderInvoiceHtml } = require('./printPreviews');
    res.type('html').send(renderInvoiceHtml({ doc, setting, template, paper, isSample: false }));
  } catch (e) { next(e); }
});

router.use(authMiddleware);
// Perf Batch 3: successful sale/purchase/return writes drop cached
// dashboard aggregates so the next dashboard load is exact.
router.use(invalidateDashboardOnMutation);
// Product tax-profile columns (exposed on sale item products so the
// frontend can mark taxed products) may not exist on an unmigrated
// DB yet — runtime ensure (cached, best-effort).
router.use(async (req, res, next) => {
  try { await purchaseTax.ensurePurchaseTaxSchema(); } catch { /* migrator backstop */ }
  next();
});

// Run a handler inside one MySQL transaction. On failure the transaction
// rolls back and the error is rethrown for the route's catch block (which
// sends .status/.body validation errors as-is).
async function withTx(res, next, fn) {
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

// The create idempotency key + payload hash are server-side dedup
// state, never client data: strip them from every invoice handed back
// (GET by id, list, search, reverse/cheque responses). A leaked key
// could be replayed/collided by another caller, and the hash is an
// internal fingerprint. Edit forms already delete both before PUT.
function stripSaleIdempotency(inv) {
  if (!inv || typeof inv !== 'object') return inv;
  const { idempotency_key, idempotency_payload_hash, ...rest } = inv;
  return rest;
}
function serializeSaleInvoice(inv) {
  return serialize(stripSaleIdempotency(inv));
}

async function attachCustomers(conn, invoices) {
  const ids = [...new Set(invoices.map((i) => Number(i.customer_id)).filter(Boolean))];
  if (!ids.length) return invoices;
  const [rows] = await conn.query(`SELECT * FROM customers WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return invoices.map((inv) => ({ ...inv, customer: byId.get(Number(inv.customer_id)) || null }));
}

async function loadInvoice(conn, id) {
  const [rows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
  if (!rows.length) return null;
  const inv = rows[0];
  const [custRows] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [inv.customer_id]);
  const [itemRows] = await conn.query(
    `SELECT sii.*, p.name AS product_name, p.product_code, p.pack_size AS product_pack_size, p.default_dosage,
            p.tax_gst_rate, p.tax_further_rate, p.tax_adv_rate, p.tax_fed_rate,
            p.tax_wht_rate, p.tax_gst_claimable
     FROM sale_invoice_items sii LEFT JOIN products p ON p.id = sii.product_id
     WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [id]);
  const items = itemRows.map((it) => {
    const {
      tax_gst_rate, tax_further_rate, tax_adv_rate, tax_fed_rate,
      tax_wht_rate, tax_gst_claimable, ...rest
    } = it;
    return {
      ...rest,
      product: it.product_id ? {
        id: it.product_id, name: it.product_name, product_code: it.product_code, pack_size: it.product_pack_size,
        // Product tax profile: lets the sale UI mark taxed products.
        tax_gst_rate: Number(tax_gst_rate || 0),
        tax_further_rate: Number(tax_further_rate || 0),
        tax_adv_rate: Number(tax_adv_rate || 0),
        tax_fed_rate: Number(tax_fed_rate || 0),
        tax_wht_rate: Number(tax_wht_rate || 0),
        tax_gst_claimable: Number(tax_gst_claimable || 0),
      } : null,
    };
  });
  const remaining = Math.max(Number(inv.total || 0) - Number(inv.total_receive || 0), 0);
  // Insurance claim summary (gap #7); absent table/claim = null.
  let insuranceInfo = null;
  if (inv.insurance_policy_id) {
    try {
      const [claimRows] = await conn.query(
        `SELECT cl.*, pay.name AS payer_name, pol.member_no, pol.plan_name
           FROM insurance_claims cl
           JOIN insurance_payers pay ON pay.id = cl.payer_id
           LEFT JOIN customer_insurance_policies pol ON pol.id = cl.policy_id
          WHERE cl.sale_invoice_id = ? LIMIT 1`, [id]);
      insuranceInfo = claimRows.length
        ? insurance.serializeClaim(claimRows[0])
        : {
          policy_id: Number(inv.insurance_policy_id),
          payer_id: inv.insurance_payer_id ? Number(inv.insurance_payer_id) : null,
          payer_name: inv.insurance_payer_name || null,
          member_no: inv.insurance_member_no || null,
          patient_amount: Number(inv.insurance_patient_amount || 0),
          claim_amount: Number(inv.insurance_insurer_amount || 0),
          pre_auth_no: inv.insurance_pre_auth_no || null,
          claim_no: inv.insurance_claim_no || null,
          status: null,
        };
    } catch { insuranceInfo = null; }
  }
  return {
    insurance: insuranceInfo,
    ...inv,
    customer: custRows[0] || null,
    items,
    remaining,
    loyalty_points_balance: custRows[0]?.loyalty_points_balance === undefined
      || custRows[0]?.loyalty_points_balance === null
      ? null : Math.trunc(Number(custRows[0].loyalty_points_balance) || 0),
    customer_name: custRows[0]?.name ?? inv.customer_id,
  };
}

// Basic payload validation mirroring Laravel's $request->validate() for the
// fields the controller actually requires.
// Split tender legs are real money movements: every leg must be a
// positive amount on a settled method (cash / bank_transfer / card /
// mobile_wallet / other). A negative leg used to offset a positive one
// in the sum while the deposit skipped it (gross money in > bill), and
// an unknown/cheque/credit_note leg counted toward total_receive while
// moving nothing (a split cheque leg has no clearance lifecycle).
const SPLIT_METHODS = ['cash', ...SETTLED_NONCASH_METHODS];
function splitPaymentsSum(split) {
  return r2((Array.isArray(split) ? split : [])
    .reduce((s, leg) => s + (Number(leg?.amount) || 0), 0));
}
function validateSplitPaymentsShape(body, errors) {
  if (body.split_payments === undefined || body.split_payments === null) return;
  if (!Array.isArray(body.split_payments)) {
    errors.split_payments = ['Split payments must be a list of payment legs.'];
    return;
  }
  body.split_payments.forEach((leg, idx) => {
    const method = leg?.payment_method || 'cash';
    if (!SPLIT_METHODS.includes(method)) {
      errors[`split_payments.${idx}.payment_method`] = [
        'Split payment method must be cash, bank transfer, card, mobile wallet or other. Cheques cannot be a split leg.'];
    }
    const amount = Number(leg?.amount);
    if (!Number.isFinite(amount) || r2(amount) <= 0) {
      errors[`split_payments.${idx}.amount`] = ['Split payment amount must be greater than zero.'];
    }
    if (leg?.account_id !== undefined && leg?.account_id !== null && leg?.account_id !== ''
      && (!Number.isInteger(Number(leg.account_id)) || Number(leg.account_id) <= 0)) {
      errors[`split_payments.${idx}.account_id`] = ['The selected account id is invalid.'];
    }
  });
}
// The legs must sum to the money received and cannot exceed the money
// due (bill less loyalty tender, insurer share and store credit).
function validateSplitPaymentsSum(data, calc, allocatedAlready = 0) {
  if (!Array.isArray(data.split_payments) || !data.split_payments.length) return;
  const sum = splitPaymentsSum(data.split_payments);
  const moneyDue = Math.max(0, r2(Number(calc.total || data.total || 0)
    - Number(data._loyalty_amount || 0) - Number(data._insurance_amount || 0)
    - r2(Number(data.apply_credit_amount) || 0) - r2(Number(allocatedAlready) || 0)));
  if (sum > moneyDue + 0.009) {
    fail(422, {
      message: `Split payments Rs. ${sum.toFixed(2)} exceed the money due Rs. ${moneyDue.toFixed(2)}.`,
      errors: { split_payments: ['Split payments exceed the money due.'] },
    });
  }
}

async function validateSalePayload(conn, body, isUpdate, invoiceId) {
  const errors = {};
  const b = body || {};
  if (isUpdate && (!b.posted_number || String(b.posted_number).trim() === '')) {
    errors.posted_number = ['The posted number field is required.'];
  }
  if (isUpdate && b.posted_number) {
    const [dup] = await conn.query('SELECT id FROM sale_invoices WHERE posted_number = ? AND id != ? LIMIT 1',
      [b.posted_number, invoiceId]);
    if (dup.length) errors.posted_number = ['The posted number has already been taken.'];
  }
  if (b.customer_id === undefined || b.customer_id === null || b.customer_id === '') {
    errors.customer_id = ['The customer id field is required.'];
  } else {
    const [c] = await conn.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [b.customer_id]);
    if (!c.length) errors.customer_id = ['The selected customer id is invalid.'];
  }
  if (!b.date) errors.date = ['The date field is required.'];
  if (!Array.isArray(b.items) || b.items.length < 1) {
    errors.items = ['At least one item is required.'];
  } else {
    b.items.forEach((it, idx) => {
      if (!it || it.product_id === undefined || it.product_id === null || it.product_id === '') {
        errors[`items.${idx}.product_id`] = ['The items.' + idx + '.product id field is required.'];
      }
      if (it && (it.price === undefined || it.price === null || it.price === '')) {
        errors[`items.${idx}.price`] = ['The items.' + idx + '.price field is required.'];
      } else if (it && Number(it.price) < 0) {
        errors[`items.${idx}.price`] = ['The items.' + idx + '.price must be at least 0.'];
      }
    });
    const pids = [...new Set(b.items.map((i) => Number(i?.product_id)).filter(Boolean))];
    if (pids.length) {
      // existence check happens in the calc step; here we only guard the shape
    }
  }
  if (b.invoice_type && !['credit', 'debit'].includes(b.invoice_type)) {
    errors.invoice_type = ['The selected invoice type is invalid.'];
  }
  // Audit 2026-12-17: a negative/NaN amount received saved verbatim.
  if (b.total_receive !== undefined && b.total_receive !== null && b.total_receive !== ''
    && (!Number.isFinite(Number(b.total_receive)) || Number(b.total_receive) < 0)) {
    errors.total_receive = ['The total receive must be at least 0.'];
  }
  if (b.payment_method && !['cash', 'card', 'bank_transfer', 'cheque', 'mobile_wallet', 'other'].includes(b.payment_method)) {
    errors.payment_method = ['The selected payment method is invalid.'];
  }
  validateSplitPaymentsShape(b, errors);
  if (b.sale_type && !['retail', 'wholesale'].includes(b.sale_type)) {
    errors.sale_type = ['The selected sale type is invalid.'];
  }
  if (b.wholesale_type && !['unit', 'pack'].includes(b.wholesale_type)) {
    errors.wholesale_type = ['The selected wholesale type is invalid.'];
  }
  if (Object.keys(errors).length) {
    fail(422, { message: 'The given data was invalid.', errors });
  }
}

// Debit (cash) sales are fully received unless the client explicitly sent a
// partial total_receive; split payments set total_receive from their sum.
function resolveTotalReceive(data, calc, body) {
  const hasExplicitReceive = body.total_receive !== undefined && body.total_receive !== null && body.total_receive !== '';
  const clientTotal = body.total !== undefined && body.total !== null && body.total !== '' && !Number.isNaN(Number(body.total))
    ? r2(Number(body.total)) : null;
  const clientReceive = hasExplicitReceive && !Number.isNaN(Number(body.total_receive)) ? r2(Number(body.total_receive)) : null;
  let totalReceive = data.total_receive !== undefined && data.total_receive !== null && data.total_receive !== ''
    ? r2(Number(data.total_receive)) : 0;
  if (Array.isArray(data.split_payments) && data.split_payments.length) {
    const splitSum = splitPaymentsSum(data.split_payments);
    if (hasExplicitReceive && clientReceive !== null
      && Math.abs(splitSum - clientReceive) > 0.009) {
      fail(422, {
        message: `Split payments Rs. ${splitSum.toFixed(2)} do not add up to the amount received Rs. ${clientReceive.toFixed(2)}.`,
        errors: { split_payments: ['Split payments must add up to the amount received.'] },
      });
    }
    totalReceive = splitSum;
  }
  const invoiceType = data.invoice_type || 'debit';
  if (invoiceType === 'debit' && !(Array.isArray(data.split_payments) && data.split_payments.length)) {
    const isFull = !hasExplicitReceive
      || (clientReceive !== null && clientTotal !== null && clientReceive >= clientTotal - 0.009)
      || (clientReceive !== null && Math.abs(clientReceive - calc.total) <= 1.0);
    if (isFull) {
      if (body.cash_given !== undefined && body.cash_given !== null && body.cash_given !== '' && !Number.isNaN(Number(body.cash_given))) {
        const cashGiven = r2(Number(body.cash_given));
        const isFullCash = (clientTotal !== null && cashGiven >= clientTotal - 0.009)
          || Math.abs(cashGiven - calc.total) <= 1.0 || cashGiven >= calc.total;
        totalReceive = isFullCash ? calc.total : Math.min(calc.total, cashGiven);
      } else {
        totalReceive = calc.total;
      }
    }
  }
  return totalReceive;
}

// Loyalty tender (2026-12-14): payload total_receive is MONEY only and
// loyalty_redeem_points is the points tender; stored total_receive is
// money + loyalty value. parseLoyaltyRedeemPoints validates the shape;
// prepareLoyaltyReceive converts the resolved money receipt into the
// stored form using the current point value (authoritative validation
// re-runs inside the sale transaction via services/loyalty.js).
function parseLoyaltyRedeemPoints(body, fallback = 0) {
  const raw = body ? body.loyalty_redeem_points : undefined;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const pts = Number(raw);
  if (!Number.isInteger(pts) || pts < 0) {
    fail(422, {
      message: 'Loyalty redeem points must be a whole number of points (0 or more).',
      errors: { loyalty_redeem_points: ['Loyalty redeem points must be a whole number of points (0 or more).'] },
    });
  }
  return pts;
}

async function prepareLoyaltyReceive(data, body, calc, moneyReceive) {
  await loyalty.ensureLoyaltySchema();
  const settings = await loyalty.loadLoyaltySettings(pool);
  const redeemAmount = r2((data.loyalty_redeem_points || 0) * Number(settings.loyalty_point_value));
  let money = r2(moneyReceive || 0);
  const hasExplicitReceive = body.total_receive !== undefined
    && body.total_receive !== null && body.total_receive !== '';
  const hasSplit = Array.isArray(data.split_payments) && data.split_payments.length > 0;
  if (redeemAmount > 0 && !hasSplit && (data.invoice_type || 'debit') === 'debit') {
    // Omitted total_receive on a debit sale means "paid in full": the
    // money due is the bill less the loyalty tender, not the full bill.
    // Same when cash_given covers the money due (change is handed back).
    const moneyDue = Math.max(0, r2(calc.total - redeemAmount));
    const cashGiven = body.cash_given !== undefined && body.cash_given !== null
      && body.cash_given !== '' && !Number.isNaN(Number(body.cash_given))
      ? r2(Number(body.cash_given)) : null;
    if ((!hasExplicitReceive || (cashGiven !== null && cashGiven >= moneyDue - 0.009))
      && money > moneyDue) {
      money = moneyDue;
    }
  }
  data._money_receive = money;
  data._loyalty_amount = redeemAmount;
  data.total_receive = r2(money + redeemAmount);
  return settings;
}

// Insurance / TPA tender (gap #7, 2026-12-14): payload total_receive is
// MONEY from the patient only; insurance_policy_id selects the policy
// whose co-pay split the server computes. Stored total_receive is
// money + loyalty value + insurer share, so remaining shows only the
// patient's unpaid co-pay and deposits move only the money part. The
// insurer share becomes a claim receivable (services/insurance.js).
function parseInsuranceSelection(body, fallback = null) {
  const b = body || {};
  const nested = b.insurance && typeof b.insurance === 'object' ? b.insurance : {};
  const explicit = b.insurance_policy_id !== undefined || nested.policy_id !== undefined;
  const rawPolicy = b.insurance_policy_id !== undefined ? b.insurance_policy_id : nested.policy_id;
  let policyId = null;
  if (explicit) {
    policyId = rawPolicy === null || rawPolicy === '' ? null : Number(rawPolicy);
    if (policyId !== null && (!Number.isInteger(policyId) || policyId <= 0)) {
      fail(422, {
        message: 'The selected insurance policy is invalid.',
        errors: { insurance_policy_id: ['The selected insurance policy is invalid.'] },
      });
    }
  } else if (fallback) {
    policyId = Number(fallback.policy_id) || null;
  }
  const pick = (key, nestedKey, fallbackVal) => {
    const v = b[key] !== undefined ? b[key] : nested[nestedKey];
    if (v !== undefined) return v === null || String(v).trim() === '' ? null : String(v).trim().slice(0, 100);
    return fallbackVal || null;
  };
  return {
    explicit,
    policy_id: policyId,
    pre_auth_no: pick('insurance_pre_auth_no', 'pre_auth_no', fallback?.pre_auth_no),
    claim_no: pick('insurance_claim_no', 'claim_no', fallback?.claim_no),
  };
}

async function prepareInsuranceReceive(data, body, calc) {
  data._insurance_amount = 0;
  data._insurance_split = null;
  if (!data.insurance_policy_id) return null;
  await insurance.ensureInsuranceSchema();
  const settings = await insurance.loadInsuranceSettings(pool);
  const [custRows] = await pool.query(
    'SELECT id, name FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
  const split = await insurance.validatePolicyForSale(pool, {
    settings, customerId: data.customer_id, customerName: custRows[0]?.name,
    policyId: data.insurance_policy_id, date: data.date,
    total: r2(calc.total - Number(data._advance_tax_charge || 0)),
    excludeInvoiceId: data._existing_invoice_id || null,
    preserveExisting: !!data._insurance_preserve,
  });
  data._insurance_split = split;
  data._insurance_amount = split.insurer_amount;
  // Patient money due = co-pay share less loyalty tender and store
  // credit applied. Money above that would double-count the insurer
  // share, so a full-pay debit sale caps at the co-pay due; explicit
  // split legs above the due are a loud 422 (they are real movements).
  if (Number(data._loyalty_amount || 0) > split.patient_amount + 0.009) {
    fail(422, {
      message: `Loyalty redemption Rs. ${Number(data._loyalty_amount).toFixed(2)} exceeds the patient co-pay share Rs. ${split.patient_amount.toFixed(2)} — points can only pay the patient's share.`,
      errors: { loyalty_redeem_points: ['Loyalty redemption exceeds the patient co-pay share.'] },
    });
  }
  const creditApplied = r2(Number(data.apply_credit_amount || 0));
  const moneyDue = Math.max(0, r2(split.patient_amount
    - Number(data._loyalty_amount || 0) - creditApplied));
  data._insurance_money_due = moneyDue;
  if (Array.isArray(data.split_payments) && data.split_payments.length) {
    const splitSum = r2(data.split_payments.reduce((sum, l) => sum + (Number(l.amount) || 0), 0));
    if (splitSum > moneyDue + 0.009) {
      fail(422, {
        message: `Split payments Rs. ${splitSum.toFixed(2)} exceed the patient co-pay due Rs. ${moneyDue.toFixed(2)} — the insurer share is a receivable, not cash at the counter.`,
        errors: { split_payments: ['Split payments exceed the patient co-pay due.'] },
      });
    }
    data._money_receive = splitSum;
  } else if (Number(data._money_receive || 0) > moneyDue) {
    data._money_receive = moneyDue;
  }
  data.total_receive = r2(Number(data._money_receive || 0)
    + Number(data._loyalty_amount || 0) + split.insurer_amount);
  return split;
}


// Advance tax u/s 236H (2026-12-14): wholesale only, retail/POS never.
// Server computes from the customer's ATL status on the goods base
// (after discounts, excluding GST). charge mode adds the amount to the
// invoice total (customer pays, shop owes FBR); absorb leaves the total
// unchanged and the shop bears it as a margin cost. An existing
// invoice's advance tax is preserved on edit even if the feature was
// later switched off, so turning it off never strands a liability.
async function prepareAdvanceTaxSale(data, body, calc, existing = null) {
  await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
  let settings = await advanceTax.loadAdvanceTaxSettings(pool);
  if (existing && Number(existing.advance_tax_amount || 0) > 0 && !settings.advance_tax_enabled) {
    settings = { ...settings, advance_tax_enabled: 1 };
  }
  const [custRows] = await pool.query(
    'SELECT id, name, tax_number, atl_status FROM customers WHERE id = ? LIMIT 1',
    [data.customer_id]).catch(() => [[]]);
  const customer = custRows[0] || null;
  const base = r2(Math.max(0, calc.gross_amount - calc.item_discount - calc.discount_amount));
  const requestedMode = body.advance_tax_mode !== undefined
    ? body.advance_tax_mode
    : (existing ? existing.advance_tax_mode : undefined);
  if (requestedMode !== undefined && requestedMode !== null && requestedMode !== ''
    && !['charge', 'absorb', 'none'].includes(String(requestedMode).toLowerCase())) {
    fail(422, {
      message: 'The advance_tax_mode must be charge, absorb or none.',
      errors: { advance_tax_mode: ['Must be charge, absorb or none.'] },
    });
  }
  const adv = advanceTax.computeSaleAdvanceTax({
    settings, saleType: data.sale_type || 'retail', customer,
    baseAmount: base, requestedMode,
  });
  data._advance_tax = adv;
  data._advance_tax_customer = customer;
  data.advance_tax_rate = adv && adv.amount > 0 ? adv.rate : null;
  data.advance_tax_amount = adv ? adv.amount : 0;
  data.advance_tax_section = adv && adv.amount > 0 ? adv.section : null;
  data.advance_tax_mode = adv ? adv.mode : null;
  data.advance_tax_cpr_no = body.advance_tax_cpr_no !== undefined
    ? (String(body.advance_tax_cpr_no || '').trim().slice(0, 100) || null)
    : (existing ? existing.advance_tax_cpr_no || null : null);
  const charge = adv && adv.mode === 'charge' ? adv.amount : 0;
  data._advance_tax_charge = charge;
  if (charge > 0) {
    calc.total = Math.round(base + calc.tax_amount + charge + Number(calc.delivery_fee || 0));
    data.total = calc.total;
  }
  return adv;
}

async function syncSaleAdvanceTaxEntry(conn, data, invoiceId, postedNumber, userId) {
  const adv = data._advance_tax;
  if (!adv || !(adv.amount > 0)) {
    await advanceTax.deleteEntryForInvoice(conn, 'sale_invoice', invoiceId);
    return null;
  }
  const customer = data._advance_tax_customer || {};
  return advanceTax.syncAdvanceTaxEntry(conn, {
    direction: 'collected', partyType: 'customer', partyId: data.customer_id,
    partyName: customer.name || null, partyTaxNumber: customer.tax_number || null,
    invoiceType: 'sale_invoice', invoiceId, invoiceNumber: postedNumber,
    date: data.date, rate: adv.rate, baseAmount: adv.base_amount,
    amount: adv.amount, mode: adv.mode, atlStatus: adv.atl_status,
    cprNo: data.advance_tax_cpr_no, userId,
  });
}
function advanceTaxResponseFields(data) {
  const adv = data._advance_tax;
  return {
    advance_tax: adv && adv.amount > 0 ? {
      section: adv.section, rate: adv.rate, amount: adv.amount,
      mode: adv.mode, base_amount: adv.base_amount, atl_status: adv.atl_status,
    } : null,
    advance_tax_amount: data.advance_tax_amount || 0,
    ...(adv && adv.unknown_atl ? {
      advance_tax_warning: 'Customer ATL status is unknown — advance tax charged at the non-ATL rate. Verify and set the customer ATL status.',
    } : {}),
  };
}

// Authoritative re-validation inside the sale tx (annual-cap usage can
// move between prepare and commit). Adjusts money/total_receive if the
// capped split changed.
async function revalidateInsuranceInTx(conn, data) {
  if (!data.insurance_policy_id) { data._insurance_split = null; data._insurance_amount = 0; return null; }
  const settings = await insurance.loadInsuranceSettings(conn);
  const [custRows] = await conn.query(
    'SELECT id, name FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
  const split = await insurance.validatePolicyForSale(conn, {
    settings, customerId: data.customer_id, customerName: custRows[0]?.name,
    policyId: data.insurance_policy_id, date: data.date,
    total: r2(data.total - Number(data._advance_tax_charge || 0)),
    excludeInvoiceId: data._existing_invoice_id || null,
    preserveExisting: !!data._insurance_preserve,
  });
  data._insurance_split = split;
  data._insurance_amount = split.insurer_amount;
  const creditApplied = r2(Number(data.apply_credit_amount || 0));
  const moneyDue = Math.max(0, r2(split.patient_amount
    - Number(data._loyalty_amount || 0) - creditApplied));
  data._insurance_money_due = moneyDue;
  if (!(Array.isArray(data.split_payments) && data.split_payments.length)
    && Number(data._money_receive || 0) > moneyDue) {
    data._money_receive = moneyDue;
  }
  data.total_receive = r2(Number(data._money_receive || 0)
    + Number(data._loyalty_amount || 0) + split.insurer_amount);
  return split;
}

// ---------- Sale receipts (2026-12-03, Malik's decision; non-cash wired
// 2026-12-04, dedicated fix run — same treatment as PIs/payments) ----------
// A sale's direct receipt, as (account, amount, method) legs. Split sales
// carry per-leg methods — each settled leg moves on its own named account
// (a cash leg into Cash in Hand, a card leg into the named bank). A
// single-method sale has one leg. Cheque and credit_note legs move nothing
// at receipt time (cheque: only once cleared via POST /:id/cheque-status;
// credit_note: not money). `headerAccountId` is the fallback account for
// legs that name none (the sale-level account_id). Resolution 422s inside
// the caller's transaction, so the whole create/edit rolls back — a settled
// non-cash leg with no (or a nonexistent) account never creates a sale
// that claims paid money with no movement. Amounts of 0 move nothing and
// resolve nothing (same amount gate as the PI/payment paths).
async function resolveSaleReceiptLegs(conn, data, headerAccountId, receivedAmount) {
  const legs = [];
  const split = Array.isArray(data.split_payments) && data.split_payments.length ? data.split_payments : null;
  if (split) {
    const shapeErrors = {};
    validateSplitPaymentsShape(data, shapeErrors);
    if (Object.keys(shapeErrors).length) {
      fail(422, { message: 'The given data was invalid.', errors: shapeErrors });
    }
    const splitSum = splitPaymentsSum(split);
    if (Math.abs(splitSum - r2(Number(receivedAmount) || 0)) > 0.009) {
      fail(422, {
        message: `Split payments Rs. ${splitSum.toFixed(2)} do not add up to the amount received Rs. ${r2(Number(receivedAmount) || 0).toFixed(2)}.`,
        errors: { split_payments: ['Split payments must add up to the amount received.'] },
      });
    }
    for (const leg of split) {
      const method = leg.payment_method || 'cash';
      const amt = r2(Number(leg.amount) || 0);
      if (method === 'cash') {
        legs.push({ account: await resolveAccount(conn, leg.account_id || headerAccountId || null, 'cash'), amount: amt, method });
      } else {
        legs.push({ account: await resolveSalePaymentAccount(conn, leg.account_id || headerAccountId || null, method), amount: amt, method });
      }
    }
    return legs;
  }
  const method = data.payment_method || 'cash';
  const amt = r2(Number(receivedAmount || 0));
  if (amt <= 0) return legs;
  if (method === 'cash') {
    legs.push({ account: await resolveAccount(conn, headerAccountId || null, 'cash'), amount: amt, method });
  } else if (SETTLED_NONCASH_METHODS.includes(method)) {
    legs.push({ account: await resolveSalePaymentAccount(conn, headerAccountId || null, method), amount: amt, method });
  }
  return legs;
}

// A sale deposits the money received into the resolved account(s) — the
// invoice's explicit account_id (per leg for split sales), else the
// default Cash in Hand account for cash. Settled non-cash methods
// (bank_transfer / card / mobile_wallet / other) deposit into the named
// account, exactly like a cash sale deposits into Cash in Hand; a cheque
// sale has no clearance lifecycle at receipt, so it moves nothing until
// cleared. The direct receipt is total_receive less allocated credit: cash
// that arrived later as a payment moves through recordPayment, not here
// (at create, applyPartyCredits runs before this call and total_receive
// is the direct receipt only).
async function postSaleReceipt(conn, data, invoiceId, postedNumber, userId) {
  // Loyalty tender is not money: only the money part deposits. Split legs
  // already carry money amounts; _money_receive is the single-method sum.
  const moneyReceive = data._money_receive !== undefined
    ? data._money_receive
    : r2(Number(data.total_receive || 0) - Number(data._loyalty_amount || 0)
      - Number(data._insurance_amount || 0));
  const legs = await resolveSaleReceiptLegs(conn, data, data.account_id || null, moneyReceive);
  const channel = channelSep.channelOf(data.sale_type);
  for (const leg of legs) {
    const txn = await deposit(conn, leg.account, leg.amount, 'sale_invoice', invoiceId, `${piMethodLabel(leg.method)} ${channel} sale ${postedNumber} received`, userId);
    if (txn?.id) {
      try { await conn.query('UPDATE account_transactions SET channel = ? WHERE id = ?', [channel, txn.id]); } catch (_) {}
    }
  }
}

// Port of SaleInvoiceController::validateCreditLimits.
async function validateCreditLimits(conn, data, user, existingInvoice) {
  const invoiceType = data.invoice_type || (existingInvoice?.invoice_type ?? 'debit');
  const customerId = Number(data.customer_id ?? existingInvoice?.customer_id ?? 0);
  const [custRows] = customerId
    ? await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]) : [[]];
  const customer = custRows[0] || null;
  const total = r2(Number(data.total || 0));
  const received = r2(Number(data.total_receive || 0));
  const creditApplied = r2(Number(data.apply_credit_amount || 0));
  const unpaidAmount = r2(Math.max(total - received - creditApplied, 0));
  const isWalkIn = customer && /walk[\s\-_]*in/i.test(String(customer.name || '').trim());

  if (customer && isWalkIn) {
    const clientTotal = data._clientTotal;
    const cashCheckTarget = clientTotal !== null && clientTotal !== undefined ? Math.min(total, clientTotal) : total;
    const cashGivenUnderpaid = data._cash_given !== undefined && data._cash_given !== null && data._cash_given !== ''
      && !Number.isNaN(Number(data._cash_given))
      && r2(Number(data._cash_given) + creditApplied + Number(data._loyalty_amount || 0)
        + Number(data._insurance_amount || 0)) < (cashCheckTarget - 0.009);
    if (invoiceType === 'credit' || unpaidAmount > 0.009 || cashGivenUnderpaid) {
      const msg = 'Walk-In Customer bills cannot be saved with unpaid credit (Udhar)—select or create a named Customer if the bill is not paid in full.';
      fail(422, { message: msg, errors: { customer_id: [msg], total_receive: [msg] } });
    }
  }
  if (invoiceType !== 'credit' || !customer) return;

  if ((customer.credit_status || 'active') === 'blocked') {
    const msg = `Customer ${customer.name} is blocked for credit transactions.`;
    fail(422, { message: msg, credit_status: 'blocked', errors: { customer_id: [msg], credit_status: [msg] } });
  }
  const override = data.credit_override === true || data.credit_override === 'true' || data.credit_override === 1;
  const authorizingUser = await resolveAuthorizingUser(user, data, 'sale-invoice.credit-override');
  if ((customer.credit_status || 'active') === 'on_hold') {
    if (!override) {
      const msg = `Customer ${customer.name} account is on hold. Requires supervisor override.`;
      fail(422, { message: msg, requires_override: true, credit_status: 'on_hold', errors: { credit_status: [msg] } });
    }
    if (!canOverrideCredit(authorizingUser)) {
      fail(403, { message: 'You do not have permission to override customer credit holds.', errors: { credit_override: ['User does not have permission to authorize credit overrides.'] } });
    }
  }
  const channelTerms = channelSep.creditTermsFor(customer, channelSep.channelOf(data.sale_type || existingInvoice?.sale_type));
  if (channelTerms.limit !== null && channelTerms.limit !== undefined && Number(channelTerms.limit) > 0) {
    let currentNet = await customerNetBalance(conn, customerId);
    if (existingInvoice && existingInvoice.invoice_type === 'credit') {
      const oldTotal = Number(existingInvoice.total || 0);
      const oldRecv = Math.min(oldTotal, Number(existingInvoice.total_receive || 0));
      currentNet = Math.max(0, currentNet - Math.max(0, oldTotal - oldRecv));
    }
    const newTotal = Number(data.total);
    const newRecv = Math.min(newTotal, Number(data.total_receive || 0));
    const newUnpaid = Math.max(0, newTotal - newRecv);
    const projected = r2(currentNet + newUnpaid);
    const limit = Number(channelTerms.limit);
    if (projected > limit) {
      if (!override) {
        const excess = r2(projected - limit);
        const msg = `Customer credit limit of Rs. ${limit.toFixed(2)} exceeded by Rs. ${excess.toFixed(2)} (projected balance: Rs. ${projected.toFixed(2)}). Requires supervisor override.`;
        fail(422, {
          message: msg, requires_override: true, excess_amount: excess, credit_limit: limit,
          current_balance: currentNet, projected_balance: projected,
          errors: { credit_limit: [`Customer credit limit of Rs. ${limit.toFixed(2)} exceeded by Rs. ${excess.toFixed(2)}. Requires supervisor override.`] },
        });
      }
      if (!canOverrideCredit(authorizingUser)) {
        fail(403, { message: 'You do not have permission to override customer credit limits.', errors: { credit_override: ['User does not have permission to authorize credit overrides.'] } });
      }
    }
  }
}

async function resolveDueDate(conn, data) {
  if (data.due_date) return String(data.due_date).slice(0, 10);
  const [rows] = data.customer_id
    ? await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [data.customer_id]) : [[]];
  const days = rows.length ? channelSep.creditTermsFor(rows[0], channelSep.channelOf(data.sale_type)).days : 30;
  const base = new Date(String(data.date).slice(0, 10) + 'T00:00:00Z');
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

// Cost snapshot: avg_price, falling back to unit_purchase_price (SaleCostSnapshot).
async function productCosts(conn, items) {
  const ids = [...new Set(items.map((i) => Number(i.product_id)).filter(Boolean))];
  if (!ids.length) return new Map();
  const [rows] = await conn.query(`SELECT id, avg_price, unit_purchase_price FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  return new Map(rows.map((r) => [Number(r.id), Number(r.avg_price || 0) > 0 ? Number(r.avg_price) : Number(r.unit_purchase_price || 0)]));
}

async function saveWholesalePrices(conn, customerId, items, user) {
  const saleType = items._saleType || 'retail';
  if (saleType !== 'wholesale') return;
  const canUpdate = isAdminUser(user) || canUser(user, 'customer.update', 'product.update');
  if (!canUpdate) return;
  for (const raw of items) {
    if (raw.is_custom_price === true) {
      const packSize = Math.max(1, Number(raw.pack_size || 1));
      const packPrice = (raw.pack_price !== undefined && raw.pack_price !== null && Number(raw.pack_price) > 0)
        ? r2(Number(raw.pack_price)) : r2(Number(raw.price) * packSize);
      await conn.query(
        `INSERT INTO customer_whole_sale_prices (customer_id, product_id, pack_price) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE pack_price = VALUES(pack_price)`,
        [customerId, raw.product_id, packPrice]);
    }
  }
}

const SALE_ITEM_FIELDS = ['sale_invoice_id', 'product_id', 'pack_size', 'batch_number', 'expiry',
  'current_quantity', 'pack_quantity', 'unit_quantity', 'quantity', 'pack_bonus', 'unit_bonus', 'bonus',
  'pack_price', 'price', 'item_discount_percentage', 'sub_total', 'sale_type', 'is_custom_price', 'cost_price_snapshot'];

function itemRow(invoiceId, it, cost) {
  return {
    sale_invoice_id: invoiceId,
    product_id: it.product_id,
    pack_size: Number(it.pack_size || 0),
    batch_number: it.batch_number ?? it.batch ?? null,
    expiry: it.expiry ?? it.expiry_date ? String(it.expiry ?? it.expiry_date).slice(0, 10) : null,
    current_quantity: Number(it.current_quantity || 0),
    pack_quantity: Number(it.pack_quantity || 0),
    unit_quantity: Number(it.unit_quantity || 0),
    quantity: Number(it.quantity || 0),
    pack_bonus: Number(it.pack_bonus || 0),
    unit_bonus: Number(it.unit_bonus || 0),
    bonus: Number(it.bonus || 0),
    pack_price: Number(it.pack_price || 0),
    price: Number(it.price || 0),
    item_discount_percentage: Number(it.item_discount_percentage || 0),
    sub_total: Number(it.sub_total || 0),
    sale_type: it.sale_type || 'retail',
    is_custom_price: it.is_custom_price ? 1 : 0,
    cost_price_snapshot: cost ?? null,
  };
}

// ------------------------------ routes ------------------------------
async function nextSalePostedNumber(conn, saleType = 'retail') {
  const prefix = channelSep.seriesPrefix(channelSep.channelOf(saleType));
  // OPTIMIZATION: allocate from document_sequences (one indexed UPDATE inside
  // the caller's transaction) instead of the old MAX+REGEXP full scan over
  // all sale_invoices (~35 ms typical, 460 ms spikes). Falls back to the MAX
  // scan only when the sequence row is missing and seeding failed.
  let nextNum = await allocDocumentNumber(conn, prefix);
  if (nextNum === null) {
    const [[row]] = await conn.query(
      `SELECT MAX(CAST(SUBSTRING(posted_number, 4) AS UNSIGNED)) AS m FROM sale_invoices WHERE posted_number REGEXP '^${prefix}-[0-9]+$'`
    );
    nextNum = (Number(row?.m) || 0) + 1;
  }
  const allocated = nextNum;
  while (true) {
    const candidate = prefix + '-' + String(nextNum).padStart(6, '0');
    const [dup] = await conn.query('SELECT id FROM sale_invoices WHERE posted_number = ? LIMIT 1', [candidate]);
    if (!dup.length) {
      // Self-heal: numbers imported above the sequence left it behind — fast-
      // forward it past the skipped range so the next create starts ahead.
      if (nextNum > allocated) {
        await conn.query(
          'UPDATE document_sequences SET last_number = ? WHERE prefix = ? AND last_number < ?',
          [nextNum, prefix, nextNum]
        );
      }
      return candidate;
    }
    nextNum++;
  }
}

// ---- Prescription attachments (2026-12-13, Malik) ----
// Drag a prescription image/PDF from the in-app WhatsApp chat (or the OS)
// onto the invoice create/show page. Create page uploads are STAGED
// (no invoice yet) and attached by the create transaction via
// prescription_upload_ids; show/edit uploads attach directly. Files on
// disk under <storage>/prescriptions/, metadata in
// sale_invoice_prescriptions, served via signed /storage URLs.
function prescriptionUploadFile(req) {
  const files = Array.isArray(req.files) ? req.files : [];
  return files.find((f) => f.fieldname === 'prescription') || files[0] || null;
}
async function auditPrescription(action, invoiceId, detail) {
  try {
    await emitActorEvent(pool, { action, entityType: 'sale_invoice', entityId: invoiceId || null, detail });
  } catch (_) { /* non-critical audit: never block the upload */ }
}

// POST /api/sale-invoices/prescriptions/stage — create-page staged upload.
router.post('/prescriptions/stage', requirePerm('sale-invoice.create'), async (req, res, next) => {
  try {
    const file = prescriptionUploadFile(req);
    if (!file) return res.status(422).json({ message: 'No prescription file was uploaded.' });
    await sweepStaleStaged();
    const row = await storePrescriptionFile({
      file, invoiceId: null, userId: req.user.id,
      source: req.body?.source, whatsappMessageId: req.body?.whatsapp_message_id,
    });
    await auditPrescription('prescription_stage', null, { prescription_id: row.id, name: row.original_name, source: row.source });
    const [[stagedCnt]] = await pool.query(
      'SELECT COUNT(*) AS n FROM sale_invoice_prescriptions WHERE sale_invoice_id IS NULL AND staged_by = ?', [req.user.id]);
    return res.status(201).json({ prescription: serializePrescription(row, {
      patientName: req.body?.patient_name, customerName: req.body?.customer_name,
      index: Number(stagedCnt.n || 1),
    }) });
  } catch (e) {
    if (e.status === 422) return res.status(422).json({ message: e.message });
    return next(e);
  }
});

// DELETE /api/sale-invoices/prescriptions/staged/:pid — remove own staged.
router.delete('/prescriptions/staged/:pid', requirePerm('sale-invoice.create'), async (req, res, next) => {
  try {
    await ensurePrescriptionsTable();
    const [[row]] = await pool.query(
      'SELECT * FROM sale_invoice_prescriptions WHERE id = ? AND sale_invoice_id IS NULL LIMIT 1', [req.params.pid]);
    if (!row) return res.status(404).json({ message: 'Staged prescription not found' });
    if (Number(row.staged_by) !== Number(req.user.id)) {
      return res.status(403).json({ message: 'This staged prescription belongs to another user.' });
    }
    await deletePrescriptionRow(row);
    return res.json({ success: true });
  } catch (e) { return next(e); }
});

// GET /api/sale-invoices/:id/prescriptions
router.get('/:id/prescriptions', requirePerm('sale-invoice.view'), async (req, res, next) => {
  try {
    const [[inv]] = await pool.query('SELECT id FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.id]);
    if (!inv) return res.status(404).json({ message: 'Not found' });
    await sweepStaleStaged();
    return res.json({ prescriptions: await listPrescriptions(Number(req.params.id)) });
  } catch (e) { return next(e); }
});

// POST /api/sale-invoices/:id/prescriptions — direct upload (show/edit).
router.post('/:id/prescriptions', requirePerm('sale-invoice.update'), async (req, res, next) => {
  try {
    const [[inv]] = await pool.query('SELECT id, status FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.id]);
    if (!inv) return res.status(404).json({ message: 'Not found' });
    const file = prescriptionUploadFile(req);
    if (!file) return res.status(422).json({ message: 'No prescription file was uploaded.' });
    const row = await storePrescriptionFile({
      file, invoiceId: Number(req.params.id), userId: req.user.id,
      source: req.body?.source, whatsappMessageId: req.body?.whatsapp_message_id,
    });
    await auditPrescription('prescription_upload', Number(req.params.id),
      { prescription_id: row.id, name: row.original_name, source: row.source });
const [[withUser]] = await pool.query(
      `SELECT p.*, u.name AS uploaded_by_name, si.patient_name AS patient_name,
              c.name AS customer_name,
              (SELECT COUNT(*) FROM sale_invoice_prescriptions p2
                WHERE p2.sale_invoice_id = p.sale_invoice_id AND p2.id <= p.id) AS rx_index
         FROM sale_invoice_prescriptions p
         LEFT JOIN users u ON u.id = p.uploaded_by
         LEFT JOIN sale_invoices si ON si.id = p.sale_invoice_id
         LEFT JOIN customers c ON c.id = si.customer_id
        WHERE p.id = ?`, [row.id]);
    return res.status(201).json({ prescription: serializePrescription(withUser || row) });
  } catch (e) {
    if (e.status === 422) return res.status(422).json({ message: e.message });
    return next(e);
  }
});

// POST /api/sale-invoices/:id/prescriptions/attach — attach staged ids
// (idempotent; covers the create dedup/replay path where the create
// transaction did not run again).
router.post('/:id/prescriptions/attach', requirePerm('sale-invoice.create', 'sale-invoice.update'), async (req, res, next) => {
  try {
    const [[inv]] = await pool.query('SELECT id FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.id]);
    if (!inv) return res.status(404).json({ message: 'Not found' });
    const attached = await attachStagedPrescriptions(pool, Number(req.params.id), req.body?.prescription_upload_ids, req.user.id);
    if (attached) {
      await auditPrescription('prescription_attach', Number(req.params.id), { attached });
    }
    return res.json({ success: true, attached, prescriptions: await listPrescriptions(Number(req.params.id)) });
  } catch (e) { return next(e); }
});

// DELETE /api/sale-invoices/:id/prescriptions/:pid
router.delete('/:id/prescriptions/:pid', requirePerm('sale-invoice.update'), async (req, res, next) => {
  try {
    await ensurePrescriptionsTable();
    const [[row]] = await pool.query(
      'SELECT * FROM sale_invoice_prescriptions WHERE id = ? AND sale_invoice_id = ? LIMIT 1',
      [req.params.pid, req.params.id]);
    if (!row) return res.status(404).json({ message: 'Prescription not found' });
    await deletePrescriptionRow(row);
    await auditPrescription('prescription_delete', Number(req.params.id),
      { prescription_id: row.id, name: row.original_name });
    return res.json({ success: true });
  } catch (e) { return next(e); }
});

// GET /api/sale-invoices/new-code
router.get('/new-code', requirePerm('sale-invoice.create'), async (req, res, next) => {
  try {
    // Preview only — peek at the sequence WITHOUT allocating. Falls back to
    // the allocating path (old MAX scan) when no sequence row exists yet.
    const prefix = channelSep.seriesPrefix(channelSep.channelOf(req.query.sale_type));
    const peeked = await peekDocumentNumber(pool, prefix);
    if (peeked !== null) {
      let n = peeked;
      while (true) {
        const candidate = prefix + '-' + String(n).padStart(6, '0');
        const [dup] = await pool.query('SELECT id FROM sale_invoices WHERE posted_number = ? LIMIT 1', [candidate]);
        if (!dup.length) return res.json({ posted_number: candidate });
        n++;
      }
    }
    // No sequence row yet: preview from the MAX scan WITHOUT allocating
    // (a preview must never burn a number).
    const [[row]] = await pool.query(
      `SELECT MAX(CAST(SUBSTRING(posted_number, 4) AS UNSIGNED)) AS m FROM sale_invoices WHERE posted_number REGEXP '^${prefix}-[0-9]+$'`
    );
    let n = (Number(row?.m) || 0) + 1;
    while (true) {
      const candidate = prefix + '-' + String(n).padStart(6, '0');
      const [dup] = await pool.query('SELECT id FROM sale_invoices WHERE posted_number = ? LIMIT 1', [candidate]);
      if (!dup.length) return res.json({ posted_number: candidate });
      n++;
    }
  } catch (e) { next(e); }
});

// GET /api/sale-invoices/search
router.get('/search', requirePerm('sale-invoice.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const customerId = req.query.customer_id;
    const { perPage, page, offset } = pageParams(req, 20, 200);
    const where = [];
    const params = [];
    if (customerId) { where.push('si.customer_id = ?'); params.push(customerId); }
    if (q !== '') {
      where.push(`(si.posted_number LIKE ? OR EXISTS (SELECT 1 FROM customers c WHERE c.id = si.customer_id AND c.name LIKE ?))`);
      params.push(`%${q}%`, `%${q}%`);
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM sale_invoices si${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT si.* FROM sale_invoices si${whereSql} ORDER BY si.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const withCust = await attachCustomers(pool, rows);
    const out = withCust.map((inv) => ({
      ...stripSaleIdempotency(inv),
      remaining: Math.max(Number(inv.total || 0) - Number(inv.total_receive || 0), 0),
      customer_name: inv.customer?.name ?? inv.customer_id ?? 'N/A',
    }));
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/sale-invoices/:saleInvoice/print-url
router.get('/:saleInvoice/print-url', requirePerm('sale-invoice.view', 'sale-invoice.create', 'barcode-pos.create'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT id FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.saleInvoice]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    // Render-time resolution: only explicit caller overrides are baked
    // into the signed URL; Settings decide paper/template at print time.
    const q = {};
    if (req.query.type) q.type = String(req.query.type).toLowerCase();
    if (req.query.template) q.template = String(req.query.template).toLowerCase();
    // Fix E-B1: carry the print language into the minted URL so the
    // popup preview/print honours English / Urdu / Both. (Language is
    // not part of the signed scope: switching it only re-renders the
    // same invoice in another language, totals unchanged.)
    if (req.query.lang) q.lang = String(req.query.lang).toLowerCase();
    const qs = Object.keys(q).length ? `?${new URLSearchParams(q).toString()}` : '';
    const url = signedUrl(`${req.protocol}://${req.get('host')}/api/sale-invoices/${req.params.saleInvoice}/print${qs}`,
      salePrintScope(req.params.saleInvoice, q));
    res.json({ url });
  } catch (e) { next(e); }
});

// PUT /api/sale-invoices/:saleInvoice/meta
router.put('/:saleInvoice/meta', requirePerm('report.sale-detail.edit'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [req.params.saleInvoice]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const inv = rows[0];
    if (inv.status === 'cancelled') return res.status(403).json({ message: 'Cancelled invoice cannot be edited' });
    // Audit 2026-12-17: meta edits landed on reversed invoices (the void
    // record changed after reversal); a bogus doctor_id FK-500'd.
    if (inv.status === 'reversed') {
      return res.status(422).json({ message: 'Reversed invoice cannot be edited' });
    }
    try { await distribution.assertWholesaleWritable(pool, inv); } catch (e) {
      if (e.status && e.body) return res.status(e.status).json(e.body);
      throw e;
    }
    if (req.body?.doctor_id) {
      const [docRows] = await pool.query('SELECT id FROM doctors WHERE id = ? LIMIT 1', [req.body.doctor_id]).catch(() => [[]]);
      if (!docRows.length) return validationError(res, { doctor_id: ['The selected doctor id is invalid.'] });
    }
    // R14-BUG-01 (sibling): the meta endpoint writes the doctor/patient
    // header fields with no length check — 300 chars 500'd.
    if (await checkStringLengths(res, 'sale_invoices', {
      doctor_name: req.body?.doctor_name, doctor_pmdc: req.body?.doctor_pmdc, doctor_hospital: req.body?.doctor_hospital,
      patient_name: req.body?.patient_name, prescription_no: req.body?.prescription_no, patient_cnic: req.body?.patient_cnic,
      patient_address: req.body?.patient_address, pharmacist_name: req.body?.pharmacist_name,
    })) return;
    const doctor = req.body?.doctor_name !== undefined ? req.body.doctor_name : inv.doctor_name;
    const doctorId = req.body?.doctor_id !== undefined ? (req.body.doctor_id ? Number(req.body.doctor_id) : null) : inv.doctor_id;
    const doctorPmdc = req.body?.doctor_pmdc !== undefined ? req.body.doctor_pmdc : inv.doctor_pmdc;
    const doctorHospital = req.body?.doctor_hospital !== undefined ? req.body.doctor_hospital : inv.doctor_hospital;
    const patient = req.body?.patient_name !== undefined ? req.body.patient_name : inv.patient_name;
    const rxNo = req.body?.prescription_no !== undefined ? req.body.prescription_no : inv.prescription_no;
    const patientCnic = req.body?.patient_cnic !== undefined ? req.body.patient_cnic : inv.patient_cnic;
    const patientAddress = req.body?.patient_address !== undefined ? req.body.patient_address : inv.patient_address;
    const pharmacist = req.body?.pharmacist_name !== undefined ? req.body.pharmacist_name : inv.pharmacist_name;
    // Gap #3: the meta endpoint writes doctor/patient directly — it must
    // not strip them (or the prescription number) from an Rx invoice.
    const [metaItems] = await pool.query(
      'SELECT product_id FROM sale_invoice_items WHERE sale_invoice_id = ?', [inv.id]);
    const rxOverride = await validateRxRequirements(pool, {
      data: {
        ...(req.body || {}),
        items: metaItems,
        doctor_name: doctor, patient_name: patient, prescription_no: rxNo,
      },
      user: req.user, existingInvoiceId: inv.id, via: 'meta',
    });
    const [docCols] = await pool.query(
      `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
         AND COLUMN_NAME IN ('doctor_id', 'doctor_pmdc', 'doctor_hospital')`
    );
    const hasDoc = new Set(docCols.map((r) => r.c));
    const setCols = ['doctor_name = ?', 'patient_name = ?', 'prescription_no = ?', 'patient_cnic = ?', 'patient_address = ?', 'pharmacist_name = ?'];
    const setVals = [doctor ?? null, patient ?? null, rxNo ?? null, patientCnic ?? null, patientAddress ?? null, pharmacist ?? null];
    if (hasDoc.has('doctor_id')) { setCols.push('doctor_id = ?'); setVals.push(doctorId ?? null); }
    if (hasDoc.has('doctor_pmdc')) { setCols.push('doctor_pmdc = ?'); setVals.push(doctorPmdc ?? null); }
    if (hasDoc.has('doctor_hospital')) { setCols.push('doctor_hospital = ?'); setVals.push(doctorHospital ?? null); }
    await pool.query(`UPDATE sale_invoices SET ${setCols.join(', ')} WHERE id = ?`, [...setVals, inv.id]);
    if (rxOverride?.override) {
      await emitActorEvent(pool, {
        action: 'rx_override', entityType: 'sale_invoice', entityId: inv.id,
        detail: {
          posted_number: inv.posted_number, via: rxOverride.via,
          reason: rxOverride.reason,
          authorizing_user_id: rxOverride.authorizingUser.id,
          authorizing_user_name: rxOverride.authorizingUser.name,
          products: rxOverride.products.map((p) => p.name),
          missing_fields: rxOverride.missing,
        },
      });
    }
    res.json({ success: true, ...(rxOverride?.warning ? { rx_warning: rxOverride } : {}), doctor_name: doctor ?? null, doctor_id: doctorId ?? null, doctor_pmdc: doctorPmdc ?? null, doctor_hospital: doctorHospital ?? null, patient_name: patient ?? null, prescription_no: rxNo ?? null, patient_cnic: patientCnic ?? null, patient_address: patientAddress ?? null, pharmacist_name: pharmacist ?? null });
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// GET /api/sale-invoices
router.get('/', requirePerm('sale-invoice.view'), async (req, res, next) => {
  try {
    const qCustomerId = req.query.customer_id;
    const qPosted = String(req.query.posted || '').trim();
    const qCustomer = String(req.query.customer || '').trim();
    const qSaleType = req.query.sale_type;
    const qInvoiceType = req.query.invoice_type;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.max(1, Math.min(parseInt(req.query.per_page, 10) || 10, 200));
    const offset = (page - 1) * perPage;
    const where = [];
    const params = [];
    if (qCustomerId) { where.push('si.customer_id = ?'); params.push(qCustomerId); }
    if (['retail', 'wholesale'].includes(qSaleType)) { where.push('si.sale_type = ?'); params.push(qSaleType); }
    if (['credit', 'debit'].includes(qInvoiceType)) { where.push('si.invoice_type = ?'); params.push(qInvoiceType); }
    if (qPosted !== '') { where.push('si.posted_number LIKE ?'); params.push(`%${qPosted}%`); }
    if (qCustomer !== '') {
      where.push('EXISTS (SELECT 1 FROM customers c WHERE c.id = si.customer_id AND c.name LIKE ?)');
      params.push(`%${qCustomer}%`);
    }
    // SQ7-BUG-05 sweep: ?search= was silently ignored. Match the invoice
    // number or the customer name (same class as the SQ2-BUG-01 returns fix).
    if (String(req.query.search || '').trim() !== '') {
      const s = `%${String(req.query.search).trim()}%`;
      where.push(`(si.posted_number LIKE ? OR EXISTS (SELECT 1 FROM customers c WHERE c.id = si.customer_id AND c.name LIKE ?))`);
      params.push(s, s);
    }
    // Optional date range (superset of Laravel, which has no date filter
    // here — direct range on the indexed date column, never DATE()).
    if (req.query.from) { where.push('si.date >= ?'); params.push(String(req.query.from).slice(0, 10)); }
    if (req.query.to) {
      const to = new Date(String(req.query.to).slice(0, 10) + 'T00:00:00Z');
      to.setUTCDate(to.getUTCDate() + 1);
      where.push('si.date < ?'); params.push(to.toISOString().slice(0, 10));
    }
    const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM sale_invoices si${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT si.* FROM sale_invoices si${whereSql} ORDER BY si.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset]);
    const out = (await attachCustomers(pool, rows)).map(stripSaleIdempotency);
    await periodLock.attachPeriodLock(out, 'date', pool); // Module 4 locked badge
    res.json(paginate(req, Number(cnt.n), out, perPage, page));
  } catch (e) { next(e); }
});

// GET /api/sale-invoices/:id
router.get('/:id', requirePerm('sale-invoice.view'), async (req, res, next) => {
  try {
    const inv = await loadInvoice(pool, req.params.id);
    if (!inv) return res.status(404).json({ message: 'Not found' });
    const out = serializeSaleInvoice(inv);
    // Module 3: scheme line tags (bonus / discount / manual rate).
    try {
      await distributionModule3.ensureModule3Schema();
      out.scheme_tags = await distributionModule3.invoiceSchemeTags(pool, Number(req.params.id));
    } catch (_) { out.scheme_tags = []; }
    await periodLock.attachPeriodLock(out, 'date', pool); // Module 4 locked badge
    res.json(out);
  } catch (e) { next(e); }
});

// POST /api/sale-invoices
router.post('/', requirePerm('sale-invoice.create', 'barcode-pos.create'), async (req, res, next) => {
  try {
    // Gap #6 runtime ensure (outside the sale tx; MySQL DDL implicit-commits).
    await clinicalChecks.ensureClinicalSchema().catch(() => {});
    await channelSep.ensureChannelSchema().catch(() => {});
    await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
    await distribution.ensureDistributionSchema().catch(() => {});
    await require('../services/distributionMedRep').ensureMedRepSchema().catch(() => {});
    const body = req.body || {};
    const data = { ...body };
    data._channel = await channelSep.enforceChannel(pool, { saleType: data.sale_type || 'retail', user: req.user });
    // Online-order-linked save: validate the order BEFORE any money
    // moves (already invoiced / held narcotic / terminal stage all
    // refuse here; the in-tx guard below is the race backstop).
    data.customer_order_id = body.customer_order_id
      ? Number(body.customer_order_id) : null;
    let customerOrder = null;
    if (data.customer_order_id) {
      const checked = await validateCustomerOrderForInvoice(data.customer_order_id);
      if (checked.error) return res.status(checked.error.status).json(checked.error.body);
      customerOrder = checked.order;
    }
    // SQ4-BUG-01: idempotency key (body `idempotency_key`, else the
    // `Idempotency-Key` header), following the payments precedent. A fresh
    // key per checkout/invoice; retries reuse it. Empty/absent = no dedup.
    // Normalised here so the length check below (VARCHAR(100)) covers both
    // sources, and the insert below stores exactly this value.
    const rawIdem = body.idempotency_key ?? req.headers['idempotency-key'];
    data.idempotency_key = (rawIdem === undefined || rawIdem === null || String(rawIdem).trim() === '')
      ? null : String(rawIdem).trim().slice(0, 1000);
    // Wholesale: a named customer is mandatory — no walk-in/default
    // auto-fallback, ever (422 with a clear message). Retail debit with
    // no customer named is a Walk-In counter sale (ensured, never the
    // lowest-id named customer).
    if (data._channel === 'wholesale') {
      await channelSep.assertWholesaleNamedCustomer(pool, { channel: data._channel, customerId: data.customer_id });
    } else if (!data.customer_id && (data.invoice_type || 'debit') !== 'credit') {
      data.customer_id = await ensureWalkInCustomerId();
    }
    if (data.date !== undefined && data.date !== null && data.date !== '') {
      const ds = String(data.date).slice(0, 10);
      const m = ds.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      const dt = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
      if (!m || !dt || dt.getUTCFullYear() !== Number(m[1]) || dt.getUTCMonth() + 1 !== Number(m[2]) || dt.getUTCDate() !== Number(m[3])) {
        return vfail({ date: ['The date is not a valid date (expected YYYY-MM-DD).'] });
      }
    }
    // SQ12 sweep: due_date was stored verbatim (resolveDueDate slices it
    // with no validation), so 2026-02-30 became a real due date feeding
    // aging/overdue reports. Same strict calendar contract as date.
    if (data.due_date !== undefined && data.due_date !== null && data.due_date !== ''
      && !isCalendarDate(String(data.due_date).slice(0, 10))) {
      return vfail({ due_date: ['The due date is not a valid date (expected YYYY-MM-DD).'] });
    }
    if (data.remarks !== undefined && data.remarks !== null && String(data.remarks).length > 255) {
      return vfail({ remarks: ['The remarks field must not be greater than 255 characters.'] });
    }
    // R14-BUG-01 (sibling): doctor/patient header fields are varchar columns
    // (doctor_name 255, doctor_pmdc 100, doctor_hospital 255, patient_name 255,
    // prescription_no 255, patient_cnic 50, patient_address 500,
    // pharmacist_name 255) and 500'd on overlong input, like products did.
    if (await checkStringLengths(res, 'sale_invoices', {
      doctor_name: data.doctor_name, doctor_pmdc: data.doctor_pmdc, doctor_hospital: data.doctor_hospital,
      patient_name: data.patient_name, prescription_no: data.prescription_no, patient_cnic: data.patient_cnic,
      patient_address: data.patient_address, pharmacist_name: data.pharmacist_name,
      idempotency_key: data.idempotency_key,
    })) return;
    await validateSalePayload(pool, data, false, null);
    // Module 3 schemes: resolve declared bonus/rate per line BEFORE calc
    // (product search modal untouched; scheme applies after qty chosen).
    // Nothing persists here — applySchemePlan runs inside the save tx.
    await distributionModule3.ensureModule3Schema().catch(() => {});
    await distributionModule3.prepareSchemeItems(pool, data, req.user);
    const calc = await calculateAndValidateSale(data, req.user, req.body?.discount_override === true);
    data.gross_amount = calc.gross_amount;
    data.item_discount = calc.item_discount;
    data.discount_percentage = calc.discount_percentage;
    data.discount_amount = calc.discount_amount;
    data.tax_percentage = calc.tax_percentage;
    data.tax_amount = calc.tax_amount;
    data.delivery_fee = calc.delivery_fee || 0;
    data.total = calc.total;
    data.items = calc.items;
    await prepareAdvanceTaxSale(data, body, calc);
    const applyCredit = r2(Number(data.apply_credit_amount || 0));
    if (applyCredit > 0) data.invoice_type = 'credit';
    data.loyalty_redeem_points = parseLoyaltyRedeemPoints(body, 0);
    const insuranceSel = parseInsuranceSelection(body);
    data.insurance_policy_id = insuranceSel.policy_id;
    data.insurance_pre_auth_no = insuranceSel.pre_auth_no;
    data.insurance_claim_no = insuranceSel.claim_no;
    const moneyReceive = resolveTotalReceive(data, calc, body);
    await prepareLoyaltyReceive(data, body, calc, moneyReceive);
    await prepareInsuranceReceive(data, body, calc);
    validateSplitPaymentsSum(data, calc);
    // SQ5-BUG-01: bind the key to the canonical payload (hash of the
    // server-validated payload). Computed here — after calc + total_receive
    // are final — so every dedup point below compares the same value.
    if (data.idempotency_key) data.idempotency_payload_hash = idempotencyPayloadHash(data, calc.items);
    data._clientTotal = (body.total !== undefined && body.total !== null && body.total !== '' && !Number.isNaN(Number(body.total)))
      ? r2(Number(body.total)) : null;
    data._cash_given = body.cash_given;
    const dueDate = await resolveDueDate(pool, data);
    data._channel_warnings = data._channel === 'wholesale'
      ? await channelSep.wholesalePriceWarnings(pool, { customerId: data.customer_id, items: calc.items }) : [];

    const lockKey = `sale_dup:${req.user.id}:${Number(data.customer_id || 0)}:${String(data.date).slice(0, 10)}:${Number(data.total || 0)}`;
    // SQ4-BUG-01: idempotency-key dedup (payments precedent). Phase 0.5:
    // the key is scoped per user + terminal in the maps AND in the DB
    // lookup below — one cashier's key must never replay another's sale
    // (a cross-scope collision 409s without naming the other invoice; the
    // unique index still prevents a second row carrying the key). No key
    // = no dedup: every POST creates, however identical or fast — a
    // distinct sequential sale is a new sale. A sequential retry with the
    // same key returns the original invoice (200 already_posted); a
    // concurrent same-key submit waits for the in-flight create and is
    // answered with its invoice. Keys expire after 72h (cleanup in
    // services/idempotency.js releases the column).
    const idemScopeTerminal = currentTerminalId() || 0;
    const idemKey = data.idempotency_key ? `idem:${req.user.id}:${idemScopeTerminal}:${data.idempotency_key}` : null;
    if (idemKey) {
      const done = completedIdemLookup(idemKey);
      if (done) {
        // SQ5-BUG-01: same key + different payload is a key collision, not
        // a retry — 409. (A NULL stored hash predates the fix: fall back to
        // the old key-only answer.)
        if (done.hash && done.hash !== data.idempotency_payload_hash) {
          return res.status(409).json(idemMismatchBody(done));
        }
        return res.status(200).json({ message: 'Sale Invoice already created', id: done.id, posted_number: done.posted_number, already_posted: true });
      }
      const existing = inFlightIdemKeys.get(idemKey);
      if (existing) {
        // SQ5-BUG-01: a waiter with a different payload must not be
        // answered with the first request's invoice — 409 at once, without
        // waiting for a sale that isn't theirs.
        if (existing.hash && existing.hash !== data.idempotency_payload_hash) {
          return res.status(409).json({ message: 'Idempotency key already used with a different sale payload.', already_posted: false, payload_mismatch: true });
        }
        const outcome = await waitForInFlightIdem(existing);
        if (outcome && outcome.id && !outcome.timedOut) {
          return res.status(200).json({ message: 'Sale Invoice already created', id: outcome.id, posted_number: outcome.posted_number, already_posted: true });
        }
        // First create failed, timed out, or did not create (draft re-post):
        // fall through and create normally.
      }
    }
    let idemResolve = null;
    let idemEntry = null;
    if (idemKey) {
      const idemPromise = new Promise((resolve) => { idemResolve = resolve; });
      idemEntry = { promise: idemPromise, resolve: idemResolve, hash: data.idempotency_payload_hash };
      inFlightIdemKeys.set(idemKey, idemEntry);
    }
    // Tombstone lookup inside the tx needs the table to exist on a
    // live DB that was never migrated (self-create outside the tx so a
    // rollback cannot strand the cached ensure).
    if (idemKey) await ensureIdempotencyTable().catch(() => {});
    // Phase 1E: outbox table must exist before the money tx opens.
    await ensureLiveBillingTable();
    let lockConn = null;
    let result;
    try {
      lockConn = await pool.getConnection();
      await lockConn.query('SELECT GET_LOCK(?, 10)', [lockKey]);
      const createTx = async (conn) => {
      await validateCreditLimits(conn, data, req.user, null);
      if (data.draft_id) {
        const [draftRows] = await conn.query('SELECT * FROM invoice_drafts WHERE id = ? FOR UPDATE', [data.draft_id]);
        const draft = draftRows[0];
        if (draft && draft.status === 'posted') {
          const [posted] = await conn.query('SELECT posted_number FROM sale_invoices WHERE id = ? LIMIT 1', [draft.posted_invoice_id]);
          return { status: 200, body: { message: 'Sale Invoice already created', id: draft.posted_invoice_id, posted_number: posted[0]?.posted_number } };
        }
      }
      // SQ4-BUG-01: idempotency-key lookup (payments precedent) — the
      // authoritative dedup. The old 5-second DB window is gone, so a
      // sequential identical sale with no key (or a different key) inserts
      // normally. The GET_LOCK above still serializes identical-payload
      // creates, and the retry loop still handles the posted-number race
      // for different-total concurrent creates (R17-BUG-02 / R18-BUG-03).
      // A same-key retry that reaches here (e.g. after a restart cleared
      // the in-memory maps) is answered with the original invoice.
      if (idemKey) {
        const [keyRows] = await conn.query(
          'SELECT id, posted_number, status, user_id, terminal_id, idempotency_payload_hash FROM sale_invoices WHERE idempotency_key = ? LIMIT 1',
          [data.idempotency_key]
        );
        if (keyRows.length) {
          const row = keyRows[0];
          if (Number(row.user_id) !== Number(req.user.id) || Number(row.terminal_id || 0) !== idemScopeTerminal) {
            // Phase 0.5 scope: the key belongs to another cashier/terminal.
            // Never replay their sale and never name it — 409, use a new key.
            // Applies to reversed originals too (correction 2): scope is
            // checked before status, forever.
            return { status: 409, body: { message: 'Idempotency key already used by another cashier or terminal. Use a new key for this sale.', already_posted: false, payload_mismatch: true } };
          }
          if (!idemHashMatches(row.idempotency_payload_hash, data, calc.items)) {
            // Same key, different payload: a key collision, not a retry —
            // 409 forever, including after reversal (correction 2).
            return { status: 409, body: idemMismatchBody(row) };
          }
          // Same key + same payload (or a pre-fix row with no stored
          // hash): the original invoice — INCLUDING when it has since
          // been reversed (correction 2: reversal never releases the
          // key, so this delayed retry returns the reversed original
          // with its status visible and never recreates the sale).
          return { status: 200, body: {
            message: row.status === 'reversed'
              ? 'Sale Invoice already created and later reversed'
              : 'Sale Invoice already created',
            id: row.id, posted_number: row.posted_number,
            status: row.status || null, reversed: row.status === 'reversed',
            already_posted: true, idempotent_replay: true,
          } };
        }
        // No live row carries the key: a hard-deleted original left a
        // permanent tombstone (correction 2). Answer from it — never
        // recreate a deleted sale on a delayed retry.
        const tomb = await findEntityTombstone(conn, 'POST /api/sale-invoices', data.idempotency_key);
        if (tomb) {
          if (Number(tomb.user_id) !== Number(req.user.id) || Number(tomb.terminal_id || 0) !== idemScopeTerminal) {
            return { status: 409, body: { message: 'Idempotency key already used by another cashier or terminal. Use a new key for this sale.', already_posted: false, payload_mismatch: true } };
          }
          if (!idemHashMatches(tomb.payload_hash, data, calc.items)) {
            let original = {};
            try { original = JSON.parse(tomb.response_body || '{}') || {}; } catch { /* ignore */ }
            return { status: 409, body: idemMismatchBody({
              id: tomb.result_entity_id, posted_number: original.posted_number || null,
            }) };
          }
          let original = {};
          try { original = JSON.parse(tomb.response_body || '{}') || {}; } catch { /* ignore */ }
          return { status: 200, body: {
            message: 'Sale Invoice already created and later deleted',
            id: tomb.result_entity_id !== null && tomb.result_entity_id !== undefined
              ? Number(tomb.result_entity_id) : (original.id ?? null),
            posted_number: original.posted_number || null,
            status: 'deleted', reversed: false,
            already_posted: true, idempotent_replay: true, tombstone: true,
          } };
        }
      }
      // Gap #3: server-side Rx validation on EVERY create path (retail,
      // wholesale, Barcode POS, API, held-draft convert, booker desk).
      // Runs after idempotency dedup so a replay answers with the
      // original invoice instead of re-validating a sale that exists.
      data._rxOverride = await validateRxRequirements(conn, {
        data, user: req.user, via: 'create',
      });
      // Gap #6: clinical checks on EVERY create path (retail, wholesale,
      // Barcode POS, API, held-draft convert). After idempotency dedup,
      // like Rx, so a replay answers with the original invoice.
      data._clinical = await clinicalChecks.validateClinicalChecks(conn, {
        data, user: req.user, via: 'create',
      });
      // Deal free lines may duplicate a paid allocation only on a
      // customer-app order invoice (see stock.js): either the desk
      // form's validated customer_order_id, or convert-to-invoice,
      // which identifies its order by passing the order's own
      // idempotency_key as the sale idempotency_key (accepted/
      // packing, not yet invoiced). No other sale gets the exception.
      let allowFreeDuplicateLine = !!data.customer_order_id;
      if (!allowFreeDuplicateLine && data.idempotency_key) {
        const [convRows] = await conn.query(
          `SELECT id FROM order_requests
            WHERE idempotency_key = ? AND channel = 'customer_app'
              AND sale_invoice_id IS NULL
              AND status IN ('accepted', 'packing') LIMIT 1`,
          [data.idempotency_key]).catch(() => [[]]);
        allowFreeDuplicateLine = convRows.length > 0;
      }
      // Distribution Module 1: snapshot town/area/salesman + customer
      // licence/NTN onto the invoice; licence Enforce gate (wholesale
      // only, manager PIN override). Retail returns an empty snapshot.
      data._distribution = await distribution.prepareDistributionSale(conn, { data });
      // Modules 12-14: sample-only products cannot be sold; shift tag
      // (Off/Warn never block retail, Enforce only when owner set it);
      // invoice book serial validated (duplicate blocked).
      data._modules814 = await require('../services/distributionModules814')
        .prepareSaleTags(conn, { data, user: req.user });
      await validateSaleAvailability(conn, calc.items, null, {
        user: req.user, expiredOverride: req.body?.expired_override === true, canOverrideExpired,
        allowFreeDuplicateLine,
      });
      // Resolve missing expiry from matching batch for legacy `batch` payloads
      for (const it of calc.items) {
        const bNo = String(it.batch_number ?? it.batch ?? '').trim();
        const exp = String(it.expiry ?? it.expiry_date ?? '').trim();
        if (bNo !== '' && bNo !== '__unbatched__' && exp === '') {
          const [bRows] = await conn.query(
            'SELECT expiry_date FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY (quantity > 0) DESC, quantity DESC, id ASC LIMIT 1',
            [it.product_id, bNo]
          );
          if (bRows.length && bRows[0].expiry_date) {
            it.expiry = String(bRows[0].expiry_date).slice(0, 10);
          }
        }
      }
      // Loyalty: authoritative redeem validation (enabled, named customer,
      // balance after expiry sweep, min, max % of bill, value <= total)
      // and earn calculation, inside the sale tx. Ledger/lots are applied
      // after the invoice row exists (below); a failure here rolls the
      // whole sale back, so points can never move without the sale.
      const loyaltySettings = await loyalty.loadLoyaltySettings(conn);
      const [loyaltyCustRows] = await conn.query(
        'SELECT * FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
      const loyaltyCustomer = loyaltyCustRows[0] || null;
      const loyaltyRedeem = await loyalty.validateRedeem(conn, loyaltySettings, {
        customer: loyaltyCustomer, points: data.loyalty_redeem_points || 0,
        billTotal: r2(data.total - Number(data._advance_tax_charge || 0)), userId: req.user.id,
      });
      const loyaltyEarn = await loyalty.calculateEarn(conn, loyaltySettings, loyaltyCustomer, calc.items);
      data._loyalty_amount = loyaltyRedeem.amount;
      data.total_receive = r2(Number(data._money_receive || 0) + loyaltyRedeem.amount);
      data._loyalty_customer = loyaltyCustomer;
      data._loyalty_settings = loyaltySettings;
      // Insurance: authoritative split inside the tx (annual cap usage
      // re-read); total_receive gains the insurer receivable share.
      await revalidateInsuranceInTx(conn, data);
      const posted = await nextSalePostedNumber(conn, data.sale_type || 'retail');
      const [docCols] = await conn.query(
        `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
           AND COLUMN_NAME IN ('doctor_id', 'doctor_pmdc', 'doctor_hospital',
             'loyalty_points_earned', 'loyalty_points_redeemed', 'loyalty_redeem_amount',
             'insurance_policy_id', 'insurance_payer_id', 'insurance_patient_amount',
             'insurance_insurer_amount', 'insurance_copay_percent', 'insurance_payer_name',
             'insurance_member_no', 'insurance_pre_auth_no', 'insurance_claim_no',
             'advance_tax_rate', 'advance_tax_amount', 'advance_tax_section',
             'advance_tax_mode', 'advance_tax_cpr_no', 'delivery_fee',
             'distribution_zone_id', 'distribution_block_id', 'distribution_zone_name',
             'distribution_block_name',
             'distribution_town_id', 'distribution_area_id', 'distribution_salesman_id',
             'distribution_town_name', 'distribution_area_name', 'distribution_salesman_name',
             'customer_licence_no', 'customer_licence_expiry', 'customer_ntn',
             'distribution_customer_type',
             'distribution_med_rep_id', 'distribution_med_rep_name',
             'distribution_doctor_id', 'distribution_doctor_name',
             'distribution_spo_id', 'distribution_spo_number',
             'distribution_company_id', 'distribution_company_name',
             'distribution_commission_percent')`
      );
      const hasDoc = new Set(docCols.map((r) => r.c));
      const insCols = ['user_id', 'customer_id', 'invoice_type', 'sale_type', 'wholesale_type', 'posted_number',
        'date', 'due_date', 'remarks', 'doctor_name'];
      const insVals = [req.user.id, data.customer_id, data.invoice_type || 'debit', data.sale_type || 'retail',
        data.wholesale_type || 'unit', posted, String(data.date).slice(0, 10), dueDate,
        data.remarks ?? null, data.doctor_name ?? null];
      if (hasDoc.has('doctor_id')) { insCols.push('doctor_id'); insVals.push(data.doctor_id ? Number(data.doctor_id) : null); }
      if (hasDoc.has('doctor_pmdc')) { insCols.push('doctor_pmdc'); insVals.push(data.doctor_pmdc ?? null); }
      if (hasDoc.has('doctor_hospital')) { insCols.push('doctor_hospital'); insVals.push(data.doctor_hospital ?? null); }
      insCols.push('patient_name', 'prescription_no', 'patient_cnic', 'patient_address', 'pharmacist_name',
        'discount_percentage', 'discount_amount',
        'tax_percentage', 'tax_amount', 'item_discount', 'gross_amount', 'total', 'total_receive',
        'payment_method', 'account_id', 'salesman_id', 'idempotency_key', 'idempotency_payload_hash', 'terminal_id');
      insVals.push(data.patient_name ?? null, data.prescription_no ?? null,
        data.patient_cnic ?? null, data.patient_address ?? null, data.pharmacist_name ?? null,
        data.discount_percentage ?? 0, data.discount_amount ?? 0, data.tax_percentage ?? 0, data.tax_amount ?? 0,
        data.item_discount ?? 0, data.gross_amount, data.total, data.total_receive ?? 0,
        data.payment_method || 'cash', data.account_id ? Number(data.account_id) : null,
        data.salesman_id ? Number(data.salesman_id) : null, data.idempotency_key ?? null,
        data.idempotency_payload_hash ?? null, currentTerminalId());
      if (hasDoc.has('loyalty_points_earned')) {
        insCols.push('loyalty_points_earned', 'loyalty_points_redeemed', 'loyalty_redeem_amount');
        insVals.push(loyaltyEarn.points, loyaltyRedeem.points, loyaltyRedeem.amount);
      }
      if (hasDoc.has('insurance_policy_id')) {
        const sp = data._insurance_split;
        insCols.push('insurance_policy_id', 'insurance_payer_id', 'insurance_patient_amount',
          'insurance_insurer_amount', 'insurance_copay_percent', 'insurance_payer_name',
          'insurance_member_no', 'insurance_pre_auth_no', 'insurance_claim_no');
        insVals.push(sp ? Number(sp.policy.id) : null, sp ? sp.payer_id : null,
          sp ? sp.patient_amount : 0, sp ? sp.insurer_amount : 0,
          sp ? sp.copay_percent : null, sp ? sp.payer_name : null,
          sp ? sp.member_no : null, sp ? (data.insurance_pre_auth_no || null) : null,
          sp ? (data.insurance_claim_no || null) : null);
      }
      if (hasDoc.has('advance_tax_amount')) {
        insCols.push('advance_tax_rate', 'advance_tax_amount', 'advance_tax_section',
          'advance_tax_mode', 'advance_tax_cpr_no');
        insVals.push(data.advance_tax_rate, data.advance_tax_amount || 0,
          data.advance_tax_section, data.advance_tax_mode, data.advance_tax_cpr_no);
      }
      if (hasDoc.has('delivery_fee')) {
        insCols.push('delivery_fee');
        insVals.push(data.delivery_fee || 0);
      }
      if (hasDoc.has('distribution_town_id')) {
        const snap = data._distribution?.snapshot || distribution.EMPTY_SNAPSHOT;
        insCols.push('distribution_town_id', 'distribution_area_id', 'distribution_salesman_id',
          'distribution_town_name', 'distribution_area_name', 'distribution_salesman_name',
          'customer_licence_no', 'customer_licence_expiry', 'customer_ntn',
          ...(hasDoc.has('distribution_zone_id')
            ? ['distribution_zone_id', 'distribution_block_id',
              'distribution_zone_name', 'distribution_block_name'] : []),
          ...(hasDoc.has('distribution_customer_type') ? ['distribution_customer_type'] : []),
          ...(hasDoc.has('distribution_med_rep_id')
            ? ['distribution_med_rep_id', 'distribution_med_rep_name',
              'distribution_doctor_id', 'distribution_doctor_name',
              'distribution_spo_id', 'distribution_spo_number',
              'distribution_company_id', 'distribution_company_name',
              'distribution_commission_percent'] : []));
        insVals.push(snap.distribution_town_id, snap.distribution_area_id,
          snap.distribution_salesman_id, snap.distribution_town_name,
          snap.distribution_area_name, snap.distribution_salesman_name,
          snap.customer_licence_no, snap.customer_licence_expiry, snap.customer_ntn,
          ...(hasDoc.has('distribution_zone_id')
            ? [snap.distribution_zone_id ?? null, snap.distribution_block_id ?? null,
              snap.distribution_zone_name ?? null, snap.distribution_block_name ?? null] : []),
          ...(hasDoc.has('distribution_customer_type') ? [snap.distribution_customer_type ?? null] : []),
          ...(hasDoc.has('distribution_med_rep_id')
            ? [snap.distribution_med_rep_id ?? null, snap.distribution_med_rep_name ?? null,
              snap.distribution_doctor_id ?? null, snap.distribution_doctor_name ?? null,
              snap.distribution_spo_id ?? null, snap.distribution_spo_number ?? null,
              snap.distribution_company_id ?? null, snap.distribution_company_name ?? null,
              snap.distribution_commission_percent ?? null] : []));
      }
      const [ins] = await conn.query(
        `INSERT INTO sale_invoices (${insCols.join(', ')}) VALUES (${insCols.map(() => '?').join(', ')})`,
        insVals);
      const invoiceId = ins.insertId;
      // Modules 13-14: tag shift + consume the book serial once,
      // inside the same transaction as the bill.
      await require('../services/distributionModules814')
        .consumeSaleTags(conn, data._modules814, invoiceId, posted, req.user);
      if (req.body?.discount_override === true) {
        await emitActorEvent(conn, {
          action: 'discount_override', entityType: 'sale_invoice', entityId: invoiceId,
          detail: { posted_number: posted, discount_amount: data.discount_amount ?? 0, item_discount: data.item_discount ?? 0, total: data.total },
        });
      }
      if (data.credit_override === true || data.credit_override === 'true' || data.credit_override === 1) {
        await emitActorEvent(conn, {
          action: 'credit_override', entityType: 'sale_invoice', entityId: invoiceId,
          detail: { posted_number: posted, customer_id: data.customer_id, total: data.total },
        });
      }
      if (data._rxOverride?.override) {
        await emitActorEvent(conn, {
          action: 'rx_override', entityType: 'sale_invoice', entityId: invoiceId,
          detail: {
            posted_number: posted, via: data._rxOverride.via,
            reason: data._rxOverride.reason,
            authorizing_user_id: data._rxOverride.authorizingUser.id,
            authorizing_user_name: data._rxOverride.authorizingUser.name,
            products: data._rxOverride.products.map((p) => p.name),
            missing_fields: data._rxOverride.missing,
          },
        });
      }
      await emitClinicalOverride(conn, data._clinical, invoiceId, posted);
      if (data._distribution?.override) {
        await emitActorEvent(conn, {
          action: 'distribution_licence_override', entityType: 'sale_invoice', entityId: invoiceId,
          detail: {
            posted_number: posted,
            authorizing_user_id: data._distribution.override.authorizingUser.id,
            authorizing_user_name: data._distribution.override.authorizingUser.name,
            licence_status: data._distribution.override.status,
            problems: data._distribution.override.problems,
          },
        });
      }
      const costs = await productCosts(conn, calc.items);
      for (const it of calc.items) {
        if (it.batch_number && !it.expiry && !it.expiry_date) {
          const [bRows] = await conn.query(
            'SELECT expiry_date FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY id LIMIT 1',
            [it.product_id, it.batch_number]
          );
          if (bRows.length && bRows[0].expiry_date) {
            it.expiry = bRows[0].expiry_date instanceof Date
              ? bRows[0].expiry_date.toISOString().slice(0, 10)
              : String(bRows[0].expiry_date).slice(0, 10);
          }
        }
      }
      await bulkInsert(conn, 'sale_invoice_items',
        calc.items.map((it) => itemRow(invoiceId, it, costs.get(Number(it.product_id)) ?? null)), SALE_ITEM_FIELDS);
      // Module 3: persist scheme applications + rest-bonus in the sale tx.
      data._scheme_applied = await distributionModule3.applySchemePlan(
        conn, invoiceId, data._scheme_plan, req.user);
      await applySaleDeltas(conn, calc.items.map((it) => ({
        product_id: it.product_id,
        batch_number: it.batch_number ?? it.batch ?? null,
        expiry: it.expiry ?? it.expiry_date ?? null,
        delta: -((Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0)),
      })));
      data._price_memory_updated = await channelSep.saveCustomerPriceMemory(conn, {
        customerId: data.customer_id, channel: data._channel, items: calc.items, invoiceId,
      });
      // Loyalty ledger + lots, same tx as the sale. Unique ledger keys
      // (earn/redeem:sale:<id>:g<n>) plus the sale idempotency dedup above
      // make a replayed create move points exactly once.
      data._loyalty = await loyalty.applySaleLoyalty(conn, {
        settings: data._loyalty_settings, customer: data._loyalty_customer,
        invoiceId, postedNumber: posted, items: calc.items,
        redeemPoints: data.loyalty_redeem_points || 0,
        billTotal: r2(data.total - Number(data._advance_tax_charge || 0)),
        userId: req.user.id,
      });
      // Insurance claim auto-created in the same tx; the sale
      // idempotency dedup above + the unique claim-per-invoice index
      // make a replayed create produce exactly one claim.
      data._insurance = data._insurance_split
        ? await insurance.applySaleInsurance(conn, {
          invoiceId, postedNumber: posted, customerId: data.customer_id,
          date: data.date, split: data._insurance_split,
          preAuthNo: data.insurance_pre_auth_no, claimNo: data.insurance_claim_no,
          userId: req.user.id,
        })
        : null;
      data._advance_tax_entry_id = await syncSaleAdvanceTaxEntry(
        conn, data, invoiceId, posted, req.user.id);
      if ((data.invoice_type || 'debit') === 'credit') {
        await createCustomerInvoiceLedger(conn, {
          customerId: data.customer_id, invoiceId, entryDate: String(data.date).slice(0, 10),
          dueDate, postedNumber: posted, total: data.total, received: data.total_receive ?? 0,
        });
      }
      if (data.draft_id) {
        await conn.query("UPDATE invoice_drafts SET status = 'posted', posted_invoice_id = ?, posted_invoice_type = 'App\\\\Models\\\\SaleInvoice' WHERE id = ?",
          [invoiceId, data.draft_id]);
      }
      if (applyCredit > 0) {
        const remainingOnInvoice = r2(Math.max(Number(data.total) - Number(data.total_receive ?? 0), 0));
        const creditToApply = Math.min(applyCredit, remainingOnInvoice);
        if (creditToApply > 0) {
          await applyPartyCredits(conn, 'customer', Number(data.customer_id), [{ invoice_id: invoiceId, amount: creditToApply }], req.user);
        }
      }
      // Cash in Hand: a sale deposits the money received now.
      await postSaleReceipt(conn, data, invoiceId, posted, req.user.id);
      // Phase 1E transactional outbox: same tx as the sale — committed
      // together or not at all. Publisher wakes after commit (below).
      await emitBillingEvent(conn, {
        type: 'sale_created', entityType: 'sale_invoice', entityId: invoiceId,
        postedNumber: posted, amount: data.total,
        paymentMethod: data.payment_method || 'cash',
        itemCount: calc.items.length,
        discountAmount: (Number(data.discount_amount) || 0) + (Number(data.item_discount) || 0),
        discountPercentage: data.discount_percentage ?? 0,
        detail: {
          customer_id: data.customer_id, invoice_type: data.invoice_type || 'debit',
          sale_type: data.sale_type || 'retail', total_receive: data.total_receive ?? 0,
          gross_amount: data.gross_amount,
          loyalty_points_earned: data._loyalty?.earned ?? 0,
          loyalty_points_redeemed: data._loyalty?.redeemed ?? 0,
          loyalty_redeem_amount: data._loyalty?.redeem_amount ?? 0,
          insurance_claim_id: data._insurance?.claim_id ?? null,
          insurance_insurer_amount: data._insurance?.insurer_amount ?? 0,
          insurance_patient_amount: data._insurance?.patient_amount ?? 0,
        },
      });
      // Prescriptions staged on the create page attach in the same
      // transaction — the invoice and its prescription link commit
      // together or not at all.
      if (Array.isArray(data.prescription_upload_ids) && data.prescription_upload_ids.length) {
        await attachStagedPrescriptions(conn, invoiceId, data.prescription_upload_ids, req.user.id);
      }
      // Online order link, same tx as the sale: order -> Invoice
      // generated / Packed. The guarded UPDATE is the double-invoice
      // backstop — if another terminal invoiced this order first,
      // affectedRows is 0 and the whole sale rolls back instead of
      // creating a second invoice for one order.
      let customerOrderBody = null;
      if (data.customer_order_id) {
        const [upd] = await conn.query(
          `UPDATE order_requests SET sale_invoice_id = ?, status = 'invoiced',
             invoiced_at = NOW(), updated_at = NOW()
            WHERE id = ? AND channel = 'customer_app'
              AND sale_invoice_id IS NULL
              AND status IN ('received', 'under_review', 'accepted', 'packing')`,
          [invoiceId, data.customer_order_id]);
        if (!upd.affectedRows) {
          const err = new Error(
            `Order ${customerOrder?.reference || data.customer_order_id} was already invoiced or changed — this invoice was not saved. Open the order to see its current stage.`);
          err.status = 422;
          err.body = { message: err.message, errors: { customer_order_id: ['Already invoiced or changed.'] } };
          throw err;
        }
        await conn.query(
          'UPDATE sale_invoices SET order_request_id = ? WHERE id = ? AND (order_request_id IS NULL OR order_request_id = ?)',
          [data.customer_order_id, invoiceId, data.customer_order_id]).catch(() => {});
        customerOrderBody = {
          id: data.customer_order_id,
          reference: customerOrder?.reference || null,
          status: 'invoiced',
        };
      }
      return { status: 201, body: {
        ...(customerOrderBody ? { customer_order: customerOrderBody } : {}),
        message: 'Sale Invoice created', id: invoiceId, posted_number: posted,
        loyalty: data._loyalty || null,
        loyalty_points_earned: data._loyalty?.earned ?? 0,
        loyalty_points_redeemed: data._loyalty?.redeemed ?? 0,
        loyalty_redeem_amount: data._loyalty?.redeem_amount ?? 0,
        loyalty_points_balance: data._loyalty?.balance ?? null,
        insurance: data._insurance || null,
        ...advanceTaxResponseFields(data),
        channel: data._channel,
        channel_warnings: data._channel_warnings || [],
        price_memory_updated: data._price_memory_updated || 0,
        ...(data._rxOverride?.warning ? { rx_warning: data._rxOverride } : {}),
        ...clinicalWarningFields(data._clinical),
        distribution_licence_status: data._distribution?.licence_status ?? null,
        distribution_snapshot: data._distribution?.snapshot ?? null,
        distribution_warnings: [
          ...(data._distribution?.route_warnings || []),
          ...(data._distribution?.medrep_warnings || []),
          ...(data._modules814?.warnings || []),
        ],
        shift_id: data._modules814?.shift_id ?? null,
        invoice_book_serial: data._modules814?.invoice_book_serial ?? null,
        scheme_tags: data._scheme_tags || [],
      } };
      };
      // R17-BUG-02 (allocator scan): nextSalePostedNumber is MAX+1 with a
      // taken-skip loop but no lock, and GET_LOCK only serializes identical
      // payloads — two concurrent creates with different totals compute the
      // same number and the loser 500s on the unique key. Retry the whole
      // transaction (the number is regenerated from MAX+1, which then sees
      // the winner's row). The named lock stays held across retries, and the
      // in-flight entry stays registered across retries (SQ4-BUG-01), so a
      // concurrent identical submit waits on it and a retry cannot
      // double-post. Up to 3 attempts.
      // R18-BUG-03: the deadlock fires at the double-submit guard's
      // FOR UPDATE select and validateSaleAvailability, not at the number
      // — so ER_DUP_ENTRY alone was never enough. Retry ER_LOCK_DEADLOCK
      // too, mirroring the purchase-invoice fix (which covers both and
      // passes 3/3).
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          result = await withTx(res, next, createTx);
          break;
        } catch (e) {
          const isTransient = e.code === 'ER_LOCK_DEADLOCK'
            || (e.code === 'ER_DUP_ENTRY' && String(e.message || '').includes('sale_invoices_posted_number_unique'));
          if (!isTransient || attempt === 3) {
            // SQ4-BUG-01: same-key race — two requests with the same key
            // both passed the lookup and the second hit the unique index on
            // insert. SQ5-BUG-01: that is a dedup ONLY when the payloads
            // match — a different payload is a 409. Correction 2: a
            // reversed original does NOT free the key; it replays as the
            // reversed original, exactly like the lookup path.
            if (idemKey && e.code === 'ER_DUP_ENTRY'
              && String(e.message || '').includes('sale_invoices_idempotency_key_unique')) {
              const [keyRows] = await pool.query(
                'SELECT id, posted_number, status, user_id, terminal_id, idempotency_payload_hash FROM sale_invoices WHERE idempotency_key = ? LIMIT 1',
                [data.idempotency_key]
              );
              if (keyRows.length) {
                const row = keyRows[0];
                if (Number(row.user_id) !== Number(req.user.id) || Number(row.terminal_id || 0) !== idemScopeTerminal) {
                  // Phase 0.5 scope: another cashier/terminal's key — 409
                  // without naming their invoice (see lookup above).
                  result = { status: 409, body: { message: 'Idempotency key already used by another cashier or terminal. Use a new key for this sale.', already_posted: false, payload_mismatch: true } };
                  break;
                }
                if (!idemHashMatches(row.idempotency_payload_hash, data, calc.items)) {
                  result = { status: 409, body: idemMismatchBody(row) };
                  break;
                }
                result = { status: 200, body: {
                  message: row.status === 'reversed'
                    ? 'Sale Invoice already created and later reversed'
                    : 'Sale Invoice already created',
                  id: row.id, posted_number: row.posted_number,
                  status: row.status || null, reversed: row.status === 'reversed',
                  already_posted: true, idempotent_replay: true,
                } };
                break;
              }
            }
            throw e;
          }
        }
      }
    } finally {
      if (lockConn) {
        await lockConn.query('SELECT RELEASE_LOCK(?)', [lockKey]).catch(() => {});
        lockConn.release();
      }
      // SQ4-BUG-01: settle the in-flight idempotency entry — waiters dedup
      // only on a real 201 create; anything else lets them create fresh.
      // Delete only if this entry is still the current one (a timed-out
      // waiter may have replaced it). A 201 also records the key as
      // completed (10-min TTL fast path for sequential retries).
      if (idemKey) {
        if (inFlightIdemKeys.get(idemKey) === idemEntry) inFlightIdemKeys.delete(idemKey);
        const created = result && result.status === 201
          ? { id: result.body.id, posted_number: result.body.posted_number, hash: data.idempotency_payload_hash } : null;
        if (created) {
          completedIdemKeys.set(idemKey, { ...created, expiresAt: Date.now() + IDEM_TTL_MS });
          if (completedIdemKeys.size > 5000) {
            for (const [k, v] of completedIdemKeys) {
              if (v.expiresAt <= Date.now()) completedIdemKeys.delete(k);
              if (completedIdemKeys.size <= 5000) break;
            }
          }
        }
        idemResolve(created || { error: true });
      }
    }
    if (result && result.status === 201) {
      wakeLiveBillingPublisher();
      if (data.customer_order_id) {
        await afterCustomerOrderInvoiced(data.customer_order_id, result.body.id);
      }
      // FBR auto-sync (enabled + fbr_auto_sync only; fire-and-forget —
      // the queue row records the outcome, the sale never waits on FBR).
      maybeTriggerFbrAutoSync(result.body.id).catch(() => {});
    }
    if (result) return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// PUT /api/sale-invoices/:id
router.put('/:id', requirePerm('sale-invoice.update'), async (req, res, next) => {
  try {
    await clinicalChecks.ensureClinicalSchema().catch(() => {});
    await channelSep.ensureChannelSchema().catch(() => {});
    await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
    await distribution.ensureDistributionSchema().catch(() => {});
    await require('../services/distributionMedRep').ensureMedRepSchema().catch(() => {});
    const id = Number(req.params.id);
    const [existingRows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
    if (!existingRows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = existingRows[0];
    if (invoice.status === 'reversed') {
      return res.status(422).json({ message: 'Cannot edit an invoice that has been reversed.' });
    }
    // Fix E-B2: read-only distribution blocks wholesale edit up front.
    try { await distribution.assertWholesaleWritable(pool, invoice); } catch (e) {
      if (e.status && e.body) return res.status(e.status).json(e.body);
      throw e;
    }
    await advanceTax.assertNotDeposited(pool, 'sale_invoice', id, 'edited');
    const body = req.body || {};
    const data = { ...body };
    if (!data.sale_type) data.sale_type = invoice.sale_type || 'retail';
    data._channel = await channelSep.enforceChannel(pool, { saleType: data.sale_type, user: req.user });
    if (data._channel === 'wholesale') {
      // Omitted customer_id keeps the invoice's customer (then it must
      // still be a named one — a legacy walk-in wholesale bill cannot be
      // re-saved until a named customer is picked); an explicit
      // null/empty/walk-in/default customer is rejected 422.
      if (data.customer_id === undefined) data.customer_id = invoice.customer_id;
      await channelSep.assertWholesaleNamedCustomer(pool, { channel: data._channel, customerId: data.customer_id });
    } else if (!data.customer_id && (data.invoice_type || invoice.invoice_type || 'debit') !== 'credit') {
      data.customer_id = await ensureWalkInCustomerId();
    }
    // SQ12 sweep: the create path strict-checks date (inline, above) but
    // the update path had no check at all — PUT with 2026-02-30 stored it
    // verbatim. Same contract as POST, for date and due_date alike.
    if (data.date !== undefined && data.date !== null && data.date !== ''
      && !isCalendarDate(String(data.date).slice(0, 10))) {
      return vfail({ date: ['The date is not a valid date (expected YYYY-MM-DD).'] });
    }
    if (data.due_date !== undefined && data.due_date !== null && data.due_date !== ''
      && !isCalendarDate(String(data.due_date).slice(0, 10))) {
      return vfail({ due_date: ['The due date is not a valid date (expected YYYY-MM-DD).'] });
    }
    await validateSalePayload(pool, data, true, id);
    // R14-BUG-01 (sibling): the update path writes remarks + doctor fields
    // too, with no length check (the create-path remarks check above is
    // create-only). Same shared validator.
    if (data.remarks !== undefined && data.remarks !== null && String(data.remarks).length > 255) {
      return vfail({ remarks: ['The remarks field must not be greater than 255 characters.'] });
    }
    if (await checkStringLengths(res, 'sale_invoices', {
      doctor_name: data.doctor_name, doctor_pmdc: data.doctor_pmdc, doctor_hospital: data.doctor_hospital,
      patient_name: data.patient_name, prescription_no: data.prescription_no,
      // R15-BUG-06: the three patient fields were validated on create but
      // never stored — and the PUT check did not even list them, so overlong
      // values were silently dropped with 200. They are stored now (see
      // updSets below), so they are checked here too. (The Run 14 fix
      // report's claim that PUT validated them was wrong — it was true only
      // for the /meta endpoint.)
      patient_cnic: data.patient_cnic, patient_address: data.patient_address,
      pharmacist_name: data.pharmacist_name,
    })) return;
    // Delivery fee (customer app): an omitted delivery_fee preserves the
    // fee already on the invoice (legacy edit forms send none); an
    // explicit value (including 0) replaces it.
    if (data.delivery_fee === undefined || data.delivery_fee === null || data.delivery_fee === '') {
      data.delivery_fee = Number(invoice.delivery_fee || 0);
    }
    await distributionModule3.ensureModule3Schema().catch(() => {});
    await distributionModule3.prepareSchemeItems(pool, data, req.user, { excludeInvoiceId: id });
    const calc = await calculateAndValidateSale(data, req.user, body.discount_override === true);
    data.gross_amount = calc.gross_amount;
    data.item_discount = calc.item_discount;
    data.discount_percentage = calc.discount_percentage;
    data.discount_amount = calc.discount_amount;
    data.tax_percentage = calc.tax_percentage;
    data.tax_amount = calc.tax_amount;
    data.delivery_fee = calc.delivery_fee || 0;
    data.total = calc.total;
    data.items = calc.items;
    await prepareAdvanceTaxSale(data, body, calc, invoice);
    const hasExplicitReceive = body.total_receive !== undefined && body.total_receive !== null && body.total_receive !== '';
    const allocatedPre = await getAllocatedAmountForInvoice(pool, 'sale_invoice', id);
    let moneyReceive;
    if (Array.isArray(data.split_payments) && data.split_payments.length) {
      const splitSum = splitPaymentsSum(data.split_payments);
      // Edit forms may send total_receive including already-allocated
      // settle payments; the split legs themselves are the direct money.
      if (hasExplicitReceive
        && Math.abs(r2(Number(body.total_receive)) - r2(splitSum + allocatedPre)) <= 0.009
        && Math.abs(r2(Number(body.total_receive)) - splitSum) > 0.009) {
        moneyReceive = splitSum;
      } else {
        moneyReceive = resolveTotalReceive(data, calc, body);
      }
    } else {
      moneyReceive = resolveTotalReceive(data, calc, body);
    }
    // Loyalty: an omitted loyalty_redeem_points preserves the points
    // already redeemed on this invoice (legacy edit forms); an explicit
    // value (including 0) replaces it. total_receive is money only.
    data._loyalty_preserve = body.loyalty_redeem_points === undefined
      || body.loyalty_redeem_points === null || body.loyalty_redeem_points === '';
    data.loyalty_redeem_points = parseLoyaltyRedeemPoints(
      body, Math.trunc(Number(invoice.loyalty_points_redeemed) || 0));
    // Insurance: an omitted policy preserves the invoice's existing
    // policy (legacy edit forms); an explicit null removes insurance
    // (paid claims block in applySaleInsurance). Preserving the same
    // policy waives the enabled check so turning insurance off never
    // strands an existing claim.
    const insuranceSel = parseInsuranceSelection(body, invoice.insurance_policy_id ? {
      policy_id: invoice.insurance_policy_id,
      pre_auth_no: invoice.insurance_pre_auth_no,
      claim_no: invoice.insurance_claim_no,
    } : null);
    data.insurance_policy_id = insuranceSel.policy_id;
    data.insurance_pre_auth_no = insuranceSel.pre_auth_no;
    data.insurance_claim_no = insuranceSel.claim_no;
    data._existing_invoice_id = id;
    data._insurance_preserve = !!invoice.insurance_policy_id
      && Number(data.insurance_policy_id) === Number(invoice.insurance_policy_id)
      && Number(data.customer_id) === Number(invoice.customer_id);
    await prepareLoyaltyReceive(data, body, calc, moneyReceive);
    await prepareInsuranceReceive(data, body, calc);
    validateSplitPaymentsSum(data, calc, allocatedPre);
    data._clientTotal = (body.total !== undefined && body.total !== null && body.total !== '' && !Number.isNaN(Number(body.total)))
      ? r2(Number(body.total)) : null;
    data._cash_given = body.cash_given;
    // Gap #3: edits cannot strip doctor/patient/prescription from an Rx
    // sale (or add Rx items without them) — same server rule as create.
    data._rxOverride = await validateRxRequirements(pool, {
      data, user: req.user, existingInvoiceId: id, via: 'update',
    });
    // Gap #6: edits run the same clinical checks as create.
    data._clinical = await clinicalChecks.validateClinicalChecks(pool, {
      data, user: req.user, via: 'update',
    });
    // Distribution Module 1 snapshot + licence Enforce gate (see create).
    data._distribution = await distribution.prepareDistributionSale(pool, {
      data, existingInvoice: invoice,
    });
    await validateCreditLimits(pool, data, req.user, invoice);
    const dueDate = await resolveDueDate(pool, data);

    await ensureLiveBillingTable();
    const result = await withTx(res, next, async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      const allocated = await getAllocatedAmountForInvoice(conn, 'sale_invoice', id);
      const oldType = locked.invoice_type || 'debit';
      let newType = data.invoice_type || oldType;
      if (allocated > 0.009 && (newType !== 'credit' || Number(data.customer_id) !== Number(locked.customer_id))) {
        fail(422, { message: 'The given data was invalid.', errors: { invoice_type: ['Cannot change customer or convert a credit invoice with active payment/credit allocations to cash/debit. Detach or reverse payments first.'] } });
      }
      const [origItemRows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ? ORDER BY id', [id]);
      const originalItems = origItemRows;
      // Loyalty reverse + reapply, same tx as the edit: linked returns'
      // clawback/restore are undone first, then the invoice's earn/redeem,
      // then the new sale loyalty is applied and the returns re-applied
      // against the edited totals — so an edit never double-claws or
      // strands points. Any failure rolls the whole edit back.
      const [loyaltyReturnRows] = await conn.query(
        'SELECT * FROM sale_returns WHERE sale_invoice_id = ? ORDER BY id ASC', [id])
        .catch(() => [[]]);
      for (const ret of loyaltyReturnRows) {
        await loyalty.reverseReturnLoyalty(conn, { returnId: ret.id, userId: req.user.id });
      }
      await loyalty.reverseInvoiceLoyalty(conn, {
        invoiceId: id, postedNumber: locked.posted_number,
        reason: 'Invoice edited — loyalty reversed before reapply', userId: req.user.id,
      });
      const [loyaltyCustRows] = await conn.query(
        'SELECT * FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
      data._loyalty = await loyalty.applySaleLoyalty(conn, {
        settings: await loyalty.loadLoyaltySettings(conn),
        customer: loyaltyCustRows[0] || null,
        invoiceId: id, postedNumber: data.posted_number || locked.posted_number,
        items: calc.items, redeemPoints: data.loyalty_redeem_points || 0,
        billTotal: r2(data.total - Number(data._advance_tax_charge || 0)),
        preserveExisting: !!data._loyalty_preserve
          && Number(data.customer_id) === Number(locked.customer_id),
        userId: req.user.id,
      });
      data._loyalty_amount = data._loyalty.redeem_amount;
      data.total_receive = r2(Number(data._money_receive || 0) + data._loyalty.redeem_amount);
      // Insurance recalculation in the same tx: split re-validated
      // against current annual-cap usage (this invoice excluded), the
      // claim amount/ledger sync to the edited bill less returns, a
      // removed policy cancels the claim, paid claims guard changes.
      await revalidateInsuranceInTx(conn, data);
      data._insurance = await insurance.applySaleInsurance(conn, {
        invoiceId: id, postedNumber: data.posted_number || locked.posted_number,
        customerId: data.customer_id, date: data.date,
        split: data._insurance_split,
        preAuthNo: data.insurance_pre_auth_no, claimNo: data.insurance_claim_no,
        userId: req.user.id,
      });
      // Patient shortfall (approved < claim): the difference is patient
      // receivable, so stored total_receive carries only the approved
      // insurer share. applySaleInsurance synced the claim's shortfall;
      // the invoice UPDATE below must not overwrite it back to full.
      const patientShortfall = r2(Number(data._insurance?.patient_shortfall_amount || 0));
      if (patientShortfall > 0) {
        data.total_receive = r2(Number(data.total_receive || 0) - patientShortfall);
        data._insurance_amount = r2(Number(data._insurance_amount || 0) - patientShortfall);
        newType = 'credit';
        data.invoice_type = 'credit';
      }
      for (const ret of loyaltyReturnRows) {
        await loyalty.applyReturnLoyalty(conn, {
          returnId: ret.id, postedNumber: ret.posted_number,
          invoice: { id, customer_id: data.customer_id, total: data.total },
          returnTotal: ret.total, userId: req.user.id,
        });
      }
      // Same gate on edit: only an invoice actually linked to a
      // customer-app order may keep/add a deal free duplicate line.
      const [custOrderRows] = await conn.query(
        `SELECT id FROM order_requests
          WHERE sale_invoice_id = ? AND channel = 'customer_app' LIMIT 1`,
        [id]).catch(() => [[]]);
      await validateSaleAvailability(conn, calc.items, originalItems, {
        user: req.user, expiredOverride: body.expired_override === true, canOverrideExpired,
        allowFreeDuplicateLine: custOrderRows.length > 0,
      });
      const costs = await productCosts(conn, calc.items);
      // Module 3: supersede old scheme applications (rest-bonus restored)
      // before the new plan applies below — an edit never double-counts.
      await distributionModule3.reverseSchemeApplications(conn, id, { supersede: true });
      // Revert old stock, then delete old items.
      await applySaleDeltas(conn, originalItems.map((it) => ({
        product_id: it.product_id, batch_number: it.batch_number, expiry: it.expiry,
        delta: (Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0),
      })));
      await conn.query('DELETE FROM sale_invoice_items WHERE sale_invoice_id = ?', [id]);

      let submittedReceive = r2(Number(data.total_receive ?? 0));
      const isSplitPutEarly = Array.isArray(data.split_payments) && data.split_payments.length > 0;
      if (allocated > 0 && (isSplitPutEarly
        || (newType === 'credit' && submittedReceive < allocated))) {
        // Split legs are the direct money; stored total_receive also
        // carries the already-allocated settle payments.
        submittedReceive = r2(submittedReceive + allocated);
      }
      const [docCols] = await conn.query(
        `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
           AND COLUMN_NAME IN ('doctor_id', 'doctor_pmdc', 'doctor_hospital',
             'loyalty_points_earned', 'loyalty_points_redeemed', 'loyalty_redeem_amount',
             'insurance_policy_id', 'insurance_payer_id', 'insurance_patient_amount',
             'insurance_insurer_amount', 'insurance_copay_percent', 'insurance_payer_name',
             'insurance_member_no', 'insurance_pre_auth_no', 'insurance_claim_no',
             'advance_tax_rate', 'advance_tax_amount', 'advance_tax_section',
             'advance_tax_mode', 'advance_tax_cpr_no', 'delivery_fee',
             'distribution_zone_id', 'distribution_block_id', 'distribution_zone_name',
             'distribution_block_name',
             'distribution_town_id', 'distribution_area_id', 'distribution_salesman_id',
             'distribution_town_name', 'distribution_area_name', 'distribution_salesman_name',
             'customer_licence_no', 'customer_licence_expiry', 'customer_ntn',
             'distribution_customer_type',
             'distribution_med_rep_id', 'distribution_med_rep_name',
             'distribution_doctor_id', 'distribution_doctor_name',
             'distribution_spo_id', 'distribution_spo_number',
             'distribution_company_id', 'distribution_company_name',
             'distribution_commission_percent')`
      );
      const hasDoc = new Set(docCols.map((r) => r.c));
      // Sale money moves with the edit (dedicated non-cash-sales fix run,
      // Malik's decision 2026-12-04 — same treatment as PIs/payments, fix
      // runs 10/11/14). Old money is what this invoice actually moved,
      // per account, read from the account_transactions log
      // (invoiceMoneyMovedByAccount) — not total_receive less allocated,
      // which cannot tell a split sale's cash leg from its card leg (the
      // legs are not stored) and would count money a pre-fix sale never
      // deposited. New money is the same measure after the edit (per-leg
      // accounts for split sales, the named account for a settled single
      // method). A method/account change moves old→new with the withdraw
      // guard; the whole edit rolls back if the guard fires. Resolution
      // happens BEFORE the UPDATE so the stored account_id moves with the
      // money. Cash resolves to the drawer when the method changes to cash
      // or no account is named (never to the old bank — the pre-fix PUT
      // deposited the cash delta into the stored bank account); a cash
      // sale edited in place keeps its stored cash account.
      const oldSaleMethod = locked.payment_method || 'cash';
      const newSaleMethod = data.payment_method || locked.payment_method || 'cash';
      const isSplitPut = Array.isArray(data.split_payments) && data.split_payments.length > 0;
      const oldSaleMoney = await invoiceMoneyMovedByAccount(conn, ['sale_invoice', 'sale_invoice_update'], id, { includeDrawerSkips: true });
      let saleHeaderAccountId;
      if (isSplitPut) {
        saleHeaderAccountId = data.account_id !== undefined ? data.account_id : null;
      } else if (newSaleMethod === 'cash') {
        saleHeaderAccountId = data.account_id !== undefined ? data.account_id : (oldSaleMethod === 'cash' ? locked.account_id : null);
      } else {
        saleHeaderAccountId = data.account_id !== undefined ? data.account_id : locked.account_id;
      }
      const directReceiveTarget = Math.max(0, r2(submittedReceive - allocated
        - Number(data._loyalty_amount || 0) - Number(data._insurance_amount || 0)));
      // Cleared-cheque edit: a cheque that already cleared has real money
      // in the log. Treating the edited cheque as "moves nothing" made
      // every unchanged edit withdraw the cleared amount (and a later
      // re-clear deposit it again). Target logic: staying on cheque
      // keeps the cleared money as the target on its account — an
      // unchanged edit is a zero delta, an amount edit adjusts by the
      // difference, a pending cheque (no money in the log) stays at 0,
      // and switching away from cheque still refunds the old money.
      const oldSaleNet = r2([...oldSaleMoney.values()].reduce((sum, v) => sum + v, 0));
      const isClearedChequeEdit = !isSplitPut && oldSaleMethod === 'cheque'
        && newSaleMethod === 'cheque' && oldSaleNet > 0.009;
      let newSaleLegs;
      if (isClearedChequeEdit) {
        let targetAmount = directReceiveTarget;
        if (targetAmount <= 0.009
          && Math.abs(submittedReceive - r2(Number(locked.total_receive || 0))) <= 0.009) {
          targetAmount = oldSaleNet;
        }
        const oldPositive = [...oldSaleMoney.entries()]
          .filter(([, v]) => v > 0.009).sort((a, b) => b[1] - a[1]);
        const targetAccountId = data.account_id !== undefined && data.account_id
          ? Number(data.account_id)
          : (oldPositive[0] ? Number(oldPositive[0][0]) : (locked.account_id || null));
        let targetAccount = null;
        if (targetAccountId) {
          const [[accRow]] = await conn.query(
            'SELECT * FROM accounts WHERE id = ? LIMIT 1', [targetAccountId]);
          targetAccount = accRow || null;
          if (!targetAccount && data.account_id) {
            fail(422, {
              message: 'The selected account does not exist.',
              errors: { account_id: ['The selected account does not exist.'] },
            });
          }
          if (targetAccount && data.account_id && targetAccount.type !== 'bank') {
            fail(422, {
              message: 'A cheque must clear into a bank account.',
              errors: { account_id: ['A cheque must clear into a bank account.'] },
            });
          }
        }
        newSaleLegs = targetAmount > 0.009 && targetAccountId
          ? [{ account: targetAccount || { id: targetAccountId }, amount: targetAmount, method: 'cheque' }]
          : [];
      } else {
        newSaleLegs = (isSplitPut || newSaleMethod === 'cash' || SETTLED_NONCASH_METHODS.includes(newSaleMethod))
          ? await resolveSaleReceiptLegs(conn, data, saleHeaderAccountId || null, directReceiveTarget)
          : [];
      }
      const newSaleMoney = new Map(); // accountId -> { account, amount, method }
      for (const leg of newSaleLegs) {
        const cur = newSaleMoney.get(leg.account.id);
        if (cur) cur.amount = r2(cur.amount + leg.amount);
        else newSaleMoney.set(leg.account.id, { account: leg.account, amount: leg.amount, method: leg.method });
      }
      let storedSaleAccountId;
      if (isSplitPut) {
        storedSaleAccountId = data.account_id !== undefined ? (data.account_id ? Number(data.account_id) : null) : (locked.account_id ?? null);
      } else if (newSaleMethod === 'cash') {
        const cashLeg = [...newSaleMoney.values()][0];
        storedSaleAccountId = cashLeg
          ? (isDefaultCashDrawerAccount(cashLeg.account) ? null : cashLeg.account.id)
          : (saleHeaderAccountId ? Number(saleHeaderAccountId) : null);
      } else if (SETTLED_NONCASH_METHODS.includes(newSaleMethod)) {
        const leg = [...newSaleMoney.values()][0];
        storedSaleAccountId = leg ? leg.account.id : (saleHeaderAccountId ? Number(saleHeaderAccountId) : null);
      } else {
        // cheque (or anything else that moves no money at sale level):
        // the stored id is the cheque's bank when the body names one,
        // else the previously stored one — the clearance route
        // (POST /:id/cheque-status) uses it.
        const chequeLeg = isClearedChequeEdit ? newSaleLegs[0] : null;
        storedSaleAccountId = chequeLeg
          ? chequeLeg.account.id
          : (data.account_id !== undefined
            ? (data.account_id ? Number(data.account_id) : null)
            : (locked.account_id ?? null));
      }

      const updSets = [
        'customer_id = ?', 'invoice_type = ?', 'sale_type = ?', 'wholesale_type = ?',
        'posted_number = ?', 'date = ?', 'due_date = ?', 'remarks = ?', 'doctor_name = ?',
      ];
      const updVals = [
        data.customer_id, newType, data.sale_type || locked.sale_type || 'retail',
        data.wholesale_type || locked.wholesale_type || 'unit', data.posted_number,
        String(data.date).slice(0, 10), dueDate, data.remarks ?? null, data.doctor_name ?? null,
      ];
      if (hasDoc.has('doctor_id')) { updSets.push('doctor_id = ?'); updVals.push(data.doctor_id ? Number(data.doctor_id) : null); }
      if (hasDoc.has('doctor_pmdc')) { updSets.push('doctor_pmdc = ?'); updVals.push(data.doctor_pmdc ?? null); }
      if (hasDoc.has('doctor_hospital')) { updSets.push('doctor_hospital = ?'); updVals.push(data.doctor_hospital ?? null); }
      updSets.push(
        'patient_name = ?', 'prescription_no = ?',
        // R15-BUG-06: patient_cnic / patient_address / pharmacist_name were
        // validated on create but never written on create or PUT.
        'patient_cnic = ?', 'patient_address = ?', 'pharmacist_name = ?',
        'discount_percentage = ?', 'discount_amount = ?', 'tax_percentage = ?', 'tax_amount = ?', 'item_discount = ?',
        'gross_amount = ?', 'total = ?', 'total_receive = ?', 'payment_method = ?', 'account_id = ?'
      );
      updVals.push(
        data.patient_name ?? null, data.prescription_no ?? null,
        data.patient_cnic ?? null, data.patient_address ?? null, data.pharmacist_name ?? null,
        data.discount_percentage ?? 0, data.discount_amount ?? 0,
        data.tax_percentage ?? 0, data.tax_amount ?? 0, data.item_discount ?? 0,
        data.gross_amount, data.total, submittedReceive,
        data.payment_method || locked.payment_method || 'cash', storedSaleAccountId
      );
      if (hasDoc.has('loyalty_points_earned')) {
        updSets.push('loyalty_points_earned = ?', 'loyalty_points_redeemed = ?', 'loyalty_redeem_amount = ?');
        updVals.push(data._loyalty?.earned ?? 0, data._loyalty?.redeemed ?? 0,
          data._loyalty?.redeem_amount ?? 0);
      }
      if (hasDoc.has('insurance_policy_id')) {
        const sp = data._insurance_split;
        updSets.push('insurance_policy_id = ?', 'insurance_payer_id = ?',
          'insurance_patient_amount = ?', 'insurance_insurer_amount = ?',
          'insurance_copay_percent = ?', 'insurance_payer_name = ?',
          'insurance_member_no = ?', 'insurance_pre_auth_no = ?', 'insurance_claim_no = ?');
        updVals.push(sp ? Number(sp.policy.id) : null, sp ? sp.payer_id : null,
          sp ? sp.patient_amount : 0, sp ? sp.insurer_amount : 0,
          sp ? sp.copay_percent : null, sp ? sp.payer_name : null,
          sp ? sp.member_no : null, sp ? (data.insurance_pre_auth_no || null) : null,
          sp ? (data.insurance_claim_no || null) : null);
      }
      if (hasDoc.has('advance_tax_amount')) {
        updSets.push('advance_tax_rate = ?', 'advance_tax_amount = ?',
          'advance_tax_section = ?', 'advance_tax_mode = ?', 'advance_tax_cpr_no = ?');
        updVals.push(data.advance_tax_rate, data.advance_tax_amount || 0,
          data.advance_tax_section, data.advance_tax_mode, data.advance_tax_cpr_no);
      }
      if (hasDoc.has('delivery_fee')) {
        updSets.push('delivery_fee = ?');
        updVals.push(data.delivery_fee || 0);
      }
      if (hasDoc.has('distribution_town_id')) {
        const snap = data._distribution?.snapshot || distribution.EMPTY_SNAPSHOT;
        updSets.push('distribution_town_id = ?', 'distribution_area_id = ?',
          'distribution_salesman_id = ?', 'distribution_town_name = ?',
          'distribution_area_name = ?', 'distribution_salesman_name = ?',
          'customer_licence_no = ?', 'customer_licence_expiry = ?', 'customer_ntn = ?',
          ...(hasDoc.has('distribution_zone_id')
            ? ['distribution_zone_id = ?', 'distribution_block_id = ?',
              'distribution_zone_name = ?', 'distribution_block_name = ?'] : []),
          ...(hasDoc.has('distribution_customer_type') ? ['distribution_customer_type = ?'] : []),
          ...(hasDoc.has('distribution_med_rep_id')
            ? ['distribution_med_rep_id = ?', 'distribution_med_rep_name = ?',
              'distribution_doctor_id = ?', 'distribution_doctor_name = ?',
              'distribution_spo_id = ?', 'distribution_spo_number = ?',
              'distribution_company_id = ?', 'distribution_company_name = ?',
              'distribution_commission_percent = ?'] : []));
        updVals.push(snap.distribution_town_id, snap.distribution_area_id,
          snap.distribution_salesman_id, snap.distribution_town_name,
          snap.distribution_area_name, snap.distribution_salesman_name,
          snap.customer_licence_no, snap.customer_licence_expiry, snap.customer_ntn,
          ...(hasDoc.has('distribution_zone_id')
            ? [snap.distribution_zone_id ?? null, snap.distribution_block_id ?? null,
              snap.distribution_zone_name ?? null, snap.distribution_block_name ?? null] : []),
          ...(hasDoc.has('distribution_customer_type') ? [snap.distribution_customer_type ?? null] : []),
          ...(hasDoc.has('distribution_med_rep_id')
            ? [snap.distribution_med_rep_id ?? null, snap.distribution_med_rep_name ?? null,
              snap.distribution_doctor_id ?? null, snap.distribution_doctor_name ?? null,
              snap.distribution_spo_id ?? null, snap.distribution_spo_number ?? null,
              snap.distribution_company_id ?? null, snap.distribution_company_name ?? null,
              snap.distribution_commission_percent ?? null] : []));
      }
      updVals.push(id);
      await conn.query(`UPDATE sale_invoices SET ${updSets.join(', ')} WHERE id = ?`, updVals);
      if (body.discount_override === true) {
        await emitActorEvent(conn, {
          action: 'discount_override', entityType: 'sale_invoice', entityId: id,
          detail: { posted_number: locked.posted_number, discount_amount: data.discount_amount ?? 0, item_discount: data.item_discount ?? 0, total: data.total, via: 'update' },
        });
      }
      if (data._rxOverride?.override) {
        await emitActorEvent(conn, {
          action: 'rx_override', entityType: 'sale_invoice', entityId: id,
          detail: {
            posted_number: locked.posted_number, via: data._rxOverride.via,
            reason: data._rxOverride.reason,
            authorizing_user_id: data._rxOverride.authorizingUser.id,
            authorizing_user_name: data._rxOverride.authorizingUser.name,
            products: data._rxOverride.products.map((p) => p.name),
            missing_fields: data._rxOverride.missing,
          },
        });
      }

      await emitClinicalOverride(conn, data._clinical, id, locked.posted_number);
      if (data._distribution?.override) {
        await emitActorEvent(conn, {
          action: 'distribution_licence_override', entityType: 'sale_invoice', entityId: id,
          detail: {
            posted_number: locked.posted_number, via: 'update',
            authorizing_user_id: data._distribution.override.authorizingUser.id,
            authorizing_user_name: data._distribution.override.authorizingUser.name,
            licence_status: data._distribution.override.status,
            problems: data._distribution.override.problems,
          },
        });
      }

      // Per-account delta: each account the invoice's money lives on (or
      // moves to) is settled independently — old money is returned to its
      // account first when the method/account changes, the withdraw guard
      // applies, and the whole edit rolls back on 422. A deposit leg is
      // described by its own (new) method; a withdrawal leg by the old
      // header method when the old money sat on one account, else
      // neutrally (split sales have no single old method on file).
      const saleMoneyAccounts = new Set([...oldSaleMoney.keys(), ...newSaleMoney.keys()]);
      const oldSalePositive = [...oldSaleMoney.values()].filter((v) => v > 0.009).length;
      const keepDrawer = keepDrawerAsIs(body);
      for (const accountId of saleMoneyAccounts) {
        const oldAmt = Math.max(0, oldSaleMoney.get(accountId) || 0);
        const next = newSaleMoney.get(accountId);
        const newAmt = next ? next.amount : 0;
        const saleDelta = r2(newAmt - oldAmt);
        if (saleDelta === 0) continue;
        if (keepDrawer) {
          // "No, Keep Drawer As-Is": no movement on a cash account; the
          // skipped difference is recorded so it is never caught up later.
          let acct = next?.account;
          if (!acct?.type) {
            const [[accRow]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
            acct = accRow;
          }
          if (acct?.type === 'cash') {
            await recordDrawerSkip(conn, acct, saleDelta, 'sale_invoice_update', id,
              `Drawer kept as-is editing sale ${data.posted_number || locked.posted_number} — cash difference ${saleDelta.toFixed(2)} not applied`, req.user.id);
            continue;
          }
        }
        if (saleDelta > 0) {
          await deposit(conn, next.account, saleDelta, 'sale_invoice_update', id, `${piMethodLabel(next.method)} sale ${data.posted_number || locked.posted_number} updated`, req.user.id);
        } else {
          const [[oldRow]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
          if (!oldRow) continue;
          const desc = oldSalePositive === 1
            ? `${piMethodLabel(oldSaleMethod)} sale ${data.posted_number || locked.posted_number} updated`
            : `Sale ${data.posted_number || locked.posted_number} updated`;
          await withdraw(conn, oldRow, -saleDelta, 'sale_invoice_update', id, desc, req.user.id);
        }
      }

      await bulkInsert(conn, 'sale_invoice_items',
        calc.items.map((it) => itemRow(id, it, costs.get(Number(it.product_id)) ?? null)), SALE_ITEM_FIELDS);
      data._scheme_applied = await distributionModule3.applySchemePlan(
        conn, id, data._scheme_plan, req.user);
      await distributionModule3.resyncSchemeForInvoiceReturns(conn, id);
      await applySaleDeltas(conn, calc.items.map((it) => ({
        product_id: it.product_id,
        batch_number: it.batch_number ?? it.batch ?? null,
        expiry: it.expiry ?? it.expiry_date ?? null,
        delta: -((Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0)),
      })));
      data._price_memory_updated = await channelSep.saveCustomerPriceMemory(conn, {
        customerId: data.customer_id, channel: data._channel, items: calc.items, invoiceId: id,
      });
      data._channel_warnings = data._channel === 'wholesale'
        ? await channelSep.wholesalePriceWarnings(conn, { customerId: data.customer_id, items: calc.items }) : [];
      await advanceTax.assertNotDeposited(conn, 'sale_invoice', id, 'edited');
      data._advance_tax_entry_id = await syncSaleAdvanceTaxEntry(
        conn, data, id, data.posted_number || locked.posted_number, req.user.id);

      if (newType !== 'credit') {
        await deleteCustomerInvoiceLedger(conn, Number(locked.customer_id), id, locked.posted_number);
      } else {
        await deleteCustomerInvoiceLedger(conn, Number(locked.customer_id), id, locked.posted_number);
        const rawRecv = Number(submittedReceive);
        const directRecv = Math.max(0, r2(rawRecv - allocated));
        const recvOnInv = Math.min(directRecv, Number(data.total));
        const excessRecv = Math.max(0, r2(directRecv - Math.max(0, Number(data.total) - allocated)));
        await conn.query(
          `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, due_date, posted_number, invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
           VALUES (?, ?, 'invoice', 0, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`,
          [data.customer_id, id, String(data.date).slice(0, 10), dueDate, data.posted_number,
           data.total, recvOnInv, Math.max(Number(data.total) - recvOnInv, 0),
           `Sale invoice ${data.posted_number}`, req.user.id]);
        if (excessRecv > 0) {
          await conn.query(
            `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual, entry_date, posted_number, invoice_total, total_received, balance_remaining, credited_amount, payment_ref, description, created_by)
             VALUES (?, NULL, 'payment', 0, ?, ?, 0, 0, 0, ?, ?, ?, ?)`,
            [data.customer_id, String(data.date).slice(0, 10), data.posted_number, excessRecv,
             `Inv #${data.posted_number}`, `Payment received on invoice ${data.posted_number}`, req.user.id]);
        }
      }
      return { status: 200, body: {
        message: 'Sale Invoice updated', id,
        loyalty: data._loyalty || null,
        loyalty_points_earned: data._loyalty?.earned ?? 0,
        loyalty_points_redeemed: data._loyalty?.redeemed ?? 0,
        loyalty_redeem_amount: data._loyalty?.redeem_amount ?? 0,
        loyalty_points_balance: data._loyalty?.balance ?? null,
        insurance: data._insurance || null,
        ...advanceTaxResponseFields(data),
        channel: data._channel,
        channel_warnings: data._channel_warnings || [],
        price_memory_updated: data._price_memory_updated || 0,
        ...(data._rxOverride?.warning ? { rx_warning: data._rxOverride } : {}),
        ...clinicalWarningFields(data._clinical),
        distribution_licence_status: data._distribution?.licence_status ?? null,
        distribution_snapshot: data._distribution?.snapshot ?? null,
        distribution_warnings: [
          ...(data._distribution?.route_warnings || []),
          ...(data._distribution?.medrep_warnings || []),
        ],
        scheme_tags: data._scheme_tags || [],
      } };
    });
    if (result && result.status === 200) {
      // Linked online order: push the edited invoice snapshot to the
      // customer's phone now (best-effort, never fails the edit).
      await syncCustomerOrderForInvoice(id);
    }
    if (result) return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/sale-invoices/:id/reverse
router.post('/:id/reverse', requirePerm('sale-invoice.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim();
    if (reason.length < 3) {
      return validationError(res, { reason: ['The reason field is required and must be at least 3 characters.'] });
    }
    const [rows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = rows[0];
    if (invoice.status === 'reversed') {
      return res.status(422).json({ message: 'Invoice has already been reversed.' });
    }
    const [[ret]] = await pool.query('SELECT id FROM sale_returns WHERE sale_invoice_id = ? LIMIT 1', [id]);
    if (ret) {
      return res.status(422).json({ message: 'Cannot reverse this invoice because linked sale returns exist. Please reverse or remove the returns first.' });
    }
    await loyalty.ensureLoyaltySchema();
    await insurance.ensureInsuranceSchema();
    await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
    await distribution.ensureDistributionSchema().catch(() => {});
    await advanceTax.assertNotDeposited(pool, 'sale_invoice', id, 'reversed');
    try { await distribution.assertWholesaleWritable(pool, invoice); } catch (e) {
      if (e.status && e.body) return res.status(e.status).json(e.body);
      throw e;
    }
    const result = await withTx(res, next, async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      await advanceTax.assertNotDeposited(conn, 'sale_invoice', id, 'reversed');
      // SQ5-BUG-02: a posted payment made to settle this invoice must not
      // survive the reversal as spendable unapplied credit (one payment
      // would fund two invoices in sequence). Block until the operator
      // reverses the payment first — an explicit refund — instead of the
      // reversal silently keeping it as credit. Older credit consumed via
      // apply-credits is excluded by findPostedSettleAllocations.
      const blocking = await findPostedSettleAllocations(conn, 'sale_invoice', id);
      if (blocking.length) {
        return { status: 422, body: { message: `Cannot reverse this invoice because payment ${blocking.map((b) => b.payment_number).join(', ')} is still posted against it. Reverse the payment first.` } };
      }
      // Sale money: reversing a sale returns the money received — exactly
      // what this invoice actually moved, per account, read from the
      // account_transactions log (invoiceMoneyMovedByAccount). The log is
      // the source of truth: it holds every leg of a split sale on its own
      // account (the legs are not stored on the row) and nothing at all
      // for a pre-fix sale, so the reversal can neither over-withdraw a
      // card leg nor withdraw money a pre-fix sale never deposited. The
      // withdraw guard applies per account (same as the cash path): if
      // the money was already spent, the reversal 422s instead of driving
      // the account negative. Cash that arrived later as a settle payment
      // is handled by the SQ5-BUG-02 block above (the operator reverses
      // the payment first); older credit consumed via apply-credits stays
      // posted and unapplied, so only the invoice's own direct receipt
      // comes back here.
      const revSaleMoney = await invoiceMoneyMovedByAccount(conn, ['sale_invoice', 'sale_invoice_update'], id);
      const revSalePositive = [...revSaleMoney.entries()].filter(([, v]) => v > 0.009);
      const [itemRows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ? ORDER BY id', [id]);
      await applySaleDeltas(conn, itemRows.map((it) => ({
        product_id: it.product_id, batch_number: it.batch_number, expiry: it.expiry,
        delta: (Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0),
      })));
      await detachInvoiceAllocations(conn, 'sale_invoice', id);
      for (const [accountId, amt] of revSalePositive) {
        const [[revRow]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
        if (!revRow) continue;
        const desc = revSalePositive.length === 1
          ? `Reversal of ${piMethodLabel(locked.payment_method || 'cash').toLowerCase()} sale ${locked.posted_number}`
          : `Reversal of sale ${locked.posted_number}`;
        await withdraw(conn, revRow, amt, 'sale_invoice_reversal', id, desc, req.user.id);
      }
      if ((locked.invoice_type || 'debit') === 'credit') {
        await deleteCustomerInvoiceLedger(conn, Number(locked.customer_id), id, locked.posted_number);
      }
      // Loyalty: earned points clawed back, redeemed points restored to
      // their lots — same tx as the reversal.
      const loyaltyReversal = await loyalty.reverseInvoiceLoyalty(conn, {
        invoiceId: id, postedNumber: locked.posted_number,
        reason: `Invoice reversed: ${reason}`, userId: req.user.id,
      });
      // Insurance: claim cancelled + receivable written off in the same
      // tx; a claim the payer already paid blocks the reversal.
      const insuranceCancellation = await insurance.cancelClaimForInvoice(conn, {
        invoiceId: id, postedNumber: locked.posted_number,
        reason: `Invoice reversed: ${reason}`, userId: req.user.id,
      });
      await advanceTax.deleteEntryForInvoice(conn, 'sale_invoice', id);
      // Module 3: scheme bonus/rest-bonus reverse exactly with the invoice.
      await distributionModule3.ensureModule3Schema().catch(() => {});
      await distributionModule3.reverseSchemeApplications(conn, id);
      const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
      // Correction 2: idempotency_key + hash stay on the reversed row
      // permanently — the row is the tombstone. A delayed retry of the
      // original create returns this reversed invoice, never a new sale.
      await conn.query(
        "UPDATE sale_invoices SET status = 'reversed', reversed_at = ?, reversed_by_id = ?, reversal_reason = ? WHERE id = ?",
        [now, req.user.id, reason, id]);
      await emitActorEvent(conn, {
        action: 'void', entityType: 'sale_invoice', entityId: id,
        detail: { posted_number: locked.posted_number, total: locked.total, reason },
      });
      // Phase 1E outbox: void lands in the same tx as the reversal.
      // Attribution: the reversing user/terminal, original bill number.
      await emitBillingEvent(conn, {
        type: 'sale_void', entityType: 'sale_invoice', entityId: id,
        postedNumber: locked.posted_number, amount: locked.total,
        paymentMethod: locked.payment_method || 'cash',
        discountAmount: (Number(locked.discount_amount) || 0) + (Number(locked.item_discount) || 0),
        discountPercentage: locked.discount_percentage ?? 0,
        detail: { reason, original_user_id: locked.user_id, original_terminal_id: locked.terminal_id ?? null },
      });
      const customerOrder = await unlinkCustomerOrderFromInvoice(conn, id);
      const fresh = await loadInvoice(conn, id);
      return { status: 200, body: {
        message: 'Sale invoice reversed successfully.', invoice: serializeSaleInvoice(fresh),
        loyalty: loyaltyReversal, insurance: insuranceCancellation,
        ...(customerOrder ? { customer_order: customerOrder } : {}),
      } };
    });
    if (result) {
      // Correction 2: forget the in-memory dedup entries so a retry is
      // answered by the authoritative DB lookup WITH the reversed
      // status — the key itself is never released.
      if (result.status === 200) wakeLiveBillingPublisher();
      if (result.status === 200 && result.body.customer_order?.unlinked) {
        const { syncOrderStatus } = require('../services/customerAppStatus');
        await syncOrderStatus(result.body.customer_order.id).catch(() => {});
      }
      if (result.status === 200 && invoice.idempotency_key) evictIdemKey(invoice.idempotency_key);
      return res.status(result.status).json(result.body);
    }
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// POST /api/sale-invoices/:id/cheque-status — dedicated non-cash-sales fix
// run (Malik's decision 2026-12-04): the clearance flow for cheque sales,
// mirroring POST /api/purchase-invoices/:id/cheque-status (SQ11-BUG-03).
// A cheque sale moves nothing at creation (pending until cleared); clearing
// deposits total_receive into the clearance account exactly once. No schema
// change: sale_invoices has no cheque_status column, and clearance state is
// derived from the account_transactions log — the same source reverse/delete
// already trust (invoiceMoneyMovedByAccount). Only 'cleared' is supported:
// 'pending'/'deposited' move nothing and there is no column to record
// them; 'bounced' means the cheque never clears — reverse the sale (or PUT
// it to another method). The clearance account is the body's account_id,
// else the sale's stored account_id, else the single configured default
// bank (resolveChequeAccount, the SQ1-BUG-04 rule — never an arbitrary
// bank). The clearance account is stored on the sale so reverse/delete
// return the money to the account it came from.
router.post('/:id/cheque-status', requirePerm('sale-invoice.update'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const status = body.status || body.cheque_status;
    if (status !== 'cleared') {
      return validationError(res, { status: ['Only clearing a sale-invoice cheque is supported. A cheque sale stays pending until it is cleared here; to cancel it, reverse the invoice or change its payment method.'] });
    }
    const [rows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const result = await withTx(res, next, async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Cannot clear the cheque on a reversed invoice.' } };
      }
      if ((locked.payment_method || 'cash') !== 'cheque') {
        return { status: 422, body: { message: 'Only a cheque sale invoice can be cleared here.' } };
      }
      // A posted settle payment owns this invoice's money (SQ5-BUG-02
      // class): clearing the sale as well would move it twice. Settle +
      // clear the payment instead.
      const blocking = await findPostedSettleAllocations(conn, 'sale_invoice', id);
      if (blocking.length) {
        return { status: 422, body: { message: `This invoice has posted payment ${blocking.map((b) => b.payment_number).join(', ')} against it. Clear the payment instead of the invoice.` } };
      }
      // Stored total_receive includes any loyalty tender; a cheque only
      // ever clears the money part.
      const clearAmount = r2(Number(locked.total_receive || 0)
        - Number(locked.loyalty_redeem_amount || 0)
        - Number(locked.insurance_insurer_amount || 0));
      if (!(clearAmount > 0)) {
        return { status: 422, body: { message: 'There is no received amount to clear on this invoice.' } };
      }
      // Already cleared? Any net deposit for this sale in the log means the
      // money already moved (via a previous clear, or via a PUT to a
      // settled method). A refund withdrawal (settled -> cheque PUT) nets
      // the log back to ~0, so it does not block a later clear.
      const moved = await invoiceMoneyMovedByAccount(conn, ['sale_invoice', 'sale_invoice_update'], id);
      let net = 0;
      for (const v of moved.values()) net = r2(net + v);
      if (net > 0.009) {
        return { status: 422, body: { message: 'This sale invoice cheque has already been cleared (the money already moved).' } };
      }
      const clearAccount = await resolveChequeAccount(conn, body.account_id ? Number(body.account_id) : (locked.account_id || null));
      await deposit(conn, clearAccount, clearAmount, 'sale_invoice', id, `Cheque sale ${locked.posted_number} cleared`, req.user.id);
      await conn.query('UPDATE sale_invoices SET account_id = ? WHERE id = ?', [clearAccount.id, id]);
      const fresh = await loadInvoice(conn, id);
      return { status: 200, body: { message: 'Cheque cleared. The sale amount has been deposited into ' + clearAccount.name + '.', invoice: serializeSaleInvoice(fresh) } };
    });
    if (result) return res.status(result.status).json(result.body);
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

// DELETE /api/sale-invoices/:id
router.delete('/:id', requirePerm('sale-invoice.delete'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await pool.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const invoice = rows[0];
    const [[ret]] = await pool.query('SELECT id FROM sale_returns WHERE sale_invoice_id = ? LIMIT 1', [id]);
    if (ret) {
      return res.status(422).json({ message: 'Cannot delete this invoice because linked sale returns exist. Please delete the returns first.' });
    }
    const mode = ['none', 'credit', 'refund'].includes(String(req.query.mode || req.body?.mode || 'none').toLowerCase())
      ? String(req.query.mode || req.body?.mode || 'none').toLowerCase() : 'none';
    if (invoice.idempotency_key) await ensureIdempotencyTable().catch(() => {});
    await ensureLiveBillingTable();
    await loyalty.ensureLoyaltySchema();
    await insurance.ensureInsuranceSchema();
    await advanceTax.ensureAdvanceTaxSchema().catch(() => {});
    await distribution.ensureDistributionSchema().catch(() => {});
    await advanceTax.assertNotDeposited(pool, 'sale_invoice', id, 'deleted');
    try { await distribution.assertWholesaleWritable(pool, invoice); } catch (e) {
      if (e.status && e.body) return res.status(e.status).json(e.body);
      throw e;
    }
    let deletedPrescriptionRows = [];
    const result = await withTx(res, next, async (conn) => {
      const [lockedRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? FOR UPDATE', [id]);
      const locked = lockedRows[0];
      if (!locked) return { status: 404, body: { message: 'Not found' } };
      if (locked.status === 'reversed') {
        return { status: 422, body: { message: 'Invoice has already been reversed.' } };
      }
      // SQ5-BUG-02 (same as the reverse handler): deleting a settled
      // invoice would orphan its settle payment as spendable unapplied
      // credit — block until the operator reverses the payment first.
      const blocking = await findPostedSettleAllocations(conn, 'sale_invoice', id);
      if (blocking.length) {
        return { status: 422, body: { message: `Cannot delete this invoice because payment ${blocking.map((b) => b.payment_number).join(', ')} is still posted against it. Reverse the payment first.` } };
      }
      if (locked.status !== 'reversed') {
        // Sale money: deleting a sale returns the money received — unless
        // the mode converts it to store credit (the shop keeps the money
        // and owes the customer credit instead). The amount is what this
        // invoice actually moved, per account, read from the
        // account_transactions log (invoiceMoneyMovedByAccount) — exact
        // for split sales and 0 for pre-fix sales, which never deposited
        // anything. The withdraw guard applies per account.
        const delSaleMoney = mode !== 'credit'
          ? await invoiceMoneyMovedByAccount(conn, ['sale_invoice', 'sale_invoice_update'], id) : new Map();
        const delSalePositive = [...delSaleMoney.entries()].filter(([, v]) => v > 0.009);
        const [itemRows] = await conn.query('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ? ORDER BY id', [id]);
        await applySaleDeltas(conn, itemRows.map((it) => ({
          product_id: it.product_id, batch_number: it.batch_number, expiry: it.expiry,
          delta: (Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0),
        })));
        await detachInvoiceAllocations(conn, 'sale_invoice', id);
        for (const [accountId, amt] of delSalePositive) {
          const [[delRow]] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1', [accountId]);
          if (!delRow) continue;
          const desc = delSalePositive.length === 1
            ? `${piMethodLabel(locked.payment_method || 'cash')} sale ${locked.posted_number} deleted`
            : `Sale ${locked.posted_number} deleted`;
          await withdraw(conn, delRow, amt, 'sale_invoice_deletion', id, desc, req.user.id);
        }
        // Audit 2026-12-17: mode=credit on a cash (debit) sale kept the
        // money (no withdraw) but recorded no store credit, because the
        // ledger insert lived inside the credit-invoice branch only.
        if ((locked.invoice_type || 'debit') === 'credit' || mode === 'credit') {
          // Store credit is money the shop kept; loyalty tender is
          // restored as points below, never converted to credit.
          const received = r2(Number(locked.total_receive || 0)
            - Number(locked.loyalty_redeem_amount || 0)
            - Number(locked.insurance_insurer_amount || 0));
          await deleteCustomerInvoiceLedger(conn, Number(locked.customer_id), id, locked.posted_number);
          if (mode === 'credit' && received > 0) {
            await conn.query(
              `INSERT INTO customer_ledgers (customer_id, entry_type, is_manual, entry_date, posted_number, invoice_total, total_received, balance_remaining, credited_amount, payment_ref, sale_invoice_id, description, created_by)
               VALUES (?, 'manual', 1, ?, ?, ?, 0, 0, 0, NULL, NULL, ?, ?)`,
              [Number(locked.customer_id), String(locked.date).slice(0, 10), locked.posted_number,
               -received, `Store credit for deleted invoice ${locked.posted_number}`, req.user.id]);
          }
        }
      }
      await distributionModule3.ensureModule3Schema().catch(() => {});
      await distributionModule3.reverseSchemeApplications(conn, id);
      // Loyalty: same undo as reversal (earn clawed, redeem restored)
      // before the invoice row goes; ledger rows survive with
      // sale_invoice_id SET NULL.
      await loyalty.reverseInvoiceLoyalty(conn, {
        invoiceId: id, postedNumber: locked.posted_number,
        reason: 'Invoice deleted — loyalty reversed', userId: req.user.id,
      });
      // Insurance: claim cancelled before the invoice row goes (the
      // cancelled claim + ledger survive with sale_invoice_id SET NULL);
      // a paid claim blocks the delete.
      await insurance.cancelClaimForInvoice(conn, {
        invoiceId: id, postedNumber: locked.posted_number,
        reason: 'Invoice deleted — claim cancelled', userId: req.user.id,
      });
      await advanceTax.assertNotDeposited(conn, 'sale_invoice', id, 'deleted');
      await advanceTax.deleteEntryForInvoice(conn, 'sale_invoice', id);
      await emitActorEvent(conn, {
        action: 'cancel', entityType: 'sale_invoice', entityId: id,
        detail: { posted_number: locked.posted_number, total: locked.total, mode },
      });
      // Phase 1E outbox: cancel in the same tx; the event row survives
      // the invoice hard-delete so the window shows the cancellation.
      await emitBillingEvent(conn, {
        type: 'sale_cancelled', entityType: 'sale_invoice', entityId: id,
        postedNumber: locked.posted_number, amount: locked.total,
        paymentMethod: locked.payment_method || 'cash',
        discountAmount: (Number(locked.discount_amount) || 0) + (Number(locked.item_discount) || 0),
        discountPercentage: locked.discount_percentage ?? 0,
        detail: { mode, original_user_id: locked.user_id, original_terminal_id: locked.terminal_id ?? null },
      });
      // Correction 2: hard delete must not release the original
      // create's idempotency identity. Write the permanent tombstone
      // (original scope + key + payload fingerprint + entity ref)
      // inside this transaction, before the row goes — a delayed
      // retry of the original create is answered from the tombstone
      // and can never recreate the deleted sale.
      if (locked.idempotency_key) {
        await recordEntityTombstone(conn, {
          userId: locked.user_id,
          terminalId: locked.terminal_id || 0,
          operation: 'POST /api/sale-invoices',
          key: locked.idempotency_key,
          payloadHash: locked.idempotency_payload_hash,
          entityType: 'sale_invoice',
          entityId: id,
          postedNumber: locked.posted_number,
        });
      }
      await conn.query('DELETE FROM sale_invoice_items WHERE sale_invoice_id = ?', [id]);
      // Prescription rows go with the invoice (files swept after commit).
      await ensurePrescriptionsTable().catch(() => {});
      const [rxRows] = await conn.query(
        'SELECT * FROM sale_invoice_prescriptions WHERE sale_invoice_id = ?', [id]).catch(() => [[]]);
      if (rxRows.length) {
        await conn.query('DELETE FROM sale_invoice_prescriptions WHERE sale_invoice_id = ?', [id]);
        deletedPrescriptionRows = rxRows;
      }
      const customerOrder = await unlinkCustomerOrderFromInvoice(conn, id);
      await conn.query('DELETE FROM sale_invoices WHERE id = ?', [id]);
      return { status: 200, body: {
        message: 'Sale Invoice deleted',
        ...(customerOrder ? { customer_order: customerOrder } : {}),
      } };
    });
    if (result) {
      // Correction 2: the tombstone written in the delete tx keeps the
      // key permanently claimed; forget the in-memory dedup entries so
      // a retry is answered from the tombstone, never from memory.
      if (result.status === 200 && invoice.idempotency_key) evictIdemKey(invoice.idempotency_key);
      if (result.status === 200 && result.body.customer_order?.unlinked) {
        const { syncOrderStatus } = require('../services/customerAppStatus');
        await syncOrderStatus(result.body.customer_order.id).catch(() => {});
      }
      if (result.status === 200) {
        const { removeStoredFile } = require('../services/prescriptions');
        for (const row of deletedPrescriptionRows) removeStoredFile(row.stored_path);
      }
      return res.status(result.status).json(result.body);
    }
  } catch (e) {
    if (e.status && e.body) return res.status(e.status).json(e.body);
    next(e);
  }
});

module.exports = router;
