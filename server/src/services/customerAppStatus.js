// City Pharmacy customer app — order status writeback to the relay
// (Phase 2, 2026-12-16). The customer app listens on
// customer_order_status/<idempotency_key> (uid-scoped by
// firestore.rules); this module builds that doc from the desk's
// serialized order and writes it through the relay adapter.
//
// Rules of the road:
// - Customer-safe whitelist only: status, totals the customer agreed,
//   line states. No stock counts, costs, supplier/batch data, desk
//   flags or prescription refs ever leave the shop PC here (the
//   customer's own doctor/patient names echo back to them).
// - Best-effort, always: a relay failure must NEVER fail the desk
//   action that triggered it (accept/pack/convert on a busy counter
//   cannot wait on Firebase). syncOrderStatus catches everything,
//   logs, and reports { ok:false } — the next transition re-writes
//   the full doc, so a missed write self-heals.
// - File-relay mode is a no-op (Phase 1 behaviour): status docs are
//   only written when the relay mode resolves to Firebase, unless a
//   relay adapter is injected (tests).
'use strict';

const { pool } = require('../db');
const svc = require('./customerAppOrders');
const { getRelayAdapter, resolveRelayMode } = require('./customerAppRelay');

// serialized: svc.serializeCustomerOrder() output.
// orderRow: the raw order_requests row (idempotency_key / relay_uid).
// Plain customer-facing line per stage (Malik 2026-12-18 timeline:
// Received -> Invoice generated / Packed -> Dispatched -> Delivered).
function statusMessage(s) {
  const pickup = s.fulfilment === 'pickup';
  switch (s.status) {
    case 'received':
    case 'under_review':
      return 'Order received — waiting for the pharmacy.';
    case 'accepted':
      return 'Accepted by City Pharmacy.';
    case 'packing':
      return 'Your medicines are being packed.';
    case 'invoiced':
      return pickup
        ? 'Invoice generated — your medicines are packed and ready for pickup.'
        : 'Invoice generated — your medicines are packed.';
    case 'dispatched':
      return 'Dispatched — your medicines are on the way.';
    case 'delivered':
      return pickup ? 'Collected. Thank you!' : 'Delivered. Thank you!';
    case 'rejected':
      return s.rejected_reason
        ? `Could not be accepted: ${s.rejected_reason}`
        : 'Could not be accepted — please call the pharmacy.';
    case 'cancelled':
      return 'This order was cancelled.';
    default:
      return null;
  }
}

// DB timestamp (shop-local 'YYYY-MM-DD HH:MM:SS', or an ISO string)
// -> ISO instant for the app, or null. The customer's own stamp in
// Firestore is a server Timestamp; when the desk re-writes the doc
// after draining it, the value must stay the same instant.
function isoInstant(value) {
  if (!value) return null;
  const raw = String(value);
  const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)
    ? raw : `${raw.replace(' ', 'T')}`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function buildStatusDoc(serialized, orderRow = {}) {
  const s = serialized || {};
  const customerReceivedAt = isoInstant(
    s.customer_received_at || orderRow.customer_received_at);
  return {
    v: 1,
    reference: s.reference || null,
    idempotency_key: orderRow.idempotency_key || s.idempotency_key || null,
    uid: orderRow.relay_uid || s.relay_uid || null,
    status: s.status || null,
    message: statusMessage(s),
    sale_invoice_number: s.sale_invoice?.posted_number || null,
    // Live invoice snapshot (2026-12-19): exact field names the app
    // reads. Null/[] until invoiced; an invoice edit re-syncs these
    // so the phone always shows the current bill, not the estimate.
    invoice_no: s.invoice_no || s.sale_invoice?.posted_number || null,
    invoice_total: s.invoice_total ?? null,
    discount_amount: s.discount_amount ?? null,
    invoice_items: Array.isArray(s.invoice_items) ? s.invoice_items : [],
    fulfilment: s.fulfilment || null,
    payment_method: s.payment_method || null,
    subtotal: s.confirmed_subtotal ?? s.subtotal ?? null,
    // History/reorder summary (Phase 5): what was discounted and the
    // final payable goods total, so the app's order history shows
    // the same money the desk sees. coupon_code is the customer's
    // own code echoed back, never a list of codes.
    deal_discount: s.deal_discount ?? 0,
    coupon_code: s.coupon_code || null,
    coupon_discount: s.coupon_discount ?? 0,
    payable_subtotal: s.payable_subtotal ?? null,
    address_label: s.customer?.address_label || null,
    // Invoiced: the invoice delivery fee (serializer already prefers
    // it over the order's repriced fee).
    delivery_fee: s.delivery_fee ?? null,
    // Legacy app fallback total: the invoice total once invoiced.
    confirmed_total: s.total ?? s.confirmed_total ?? null,
    total: s.total ?? s.confirmed_total ?? null,
    rejected_reason: s.rejected_reason || null,
    prescription_hold: Boolean(s.prescription_hold),
    prescription_hold_reason: s.prescription_hold_reason || null,
    // Review state of the customer's own uploaded prescription
    // (pending_review/accepted/rejected/reference_only/none) — never
    // file paths or refs.
    prescription_status: s.prescription_status || 'none',
    // The customer's own typed prescription names, echoed back so the
    // tracking screen shows whose prescription the pharmacy is
    // reviewing. Never refs/file paths.
    prescription_doctor_name: s.prescription_doctor_name || null,
    prescription_patient_name: s.prescription_patient_name || null,
    prescription_reject_reason: s.prescription_reject_reason || null,
    prescription_reviewed_at: isoInstant(s.prescription_reviewed_at),
    lines: (s.lines || []).map((l) => ({
      product_id: l.product_id,
      product_name: l.product_name || null,
      sell_kind: l.sell_kind || 'unit',
      qty: l.qty,
      confirmed_qty: l.confirmed_qty ?? null,
      line_state: l.line_state || 'pending',
      price: l.price ?? null,
      line_total: l.confirmed_line_total ?? l.line_total ?? null,
      requires_prescription: Boolean(l.requires_prescription),
      is_free: Boolean(l.is_free),
      deal_title: l.deal_title || null,
    })),
    received_at: s.received_at || null,
    accepted_at: s.accepted_at || null,
    packing_at: s.packing_at || null,
    invoiced_at: s.invoiced_at || null,
    dispatched_at: s.dispatched_at || null,
    delivered_at: s.delivered_at || null,
    rejected_at: s.rejected_at || null,
    cancelled_at: s.cancelled_at || null,
    // ONLY when the shop PC has drained the customer's stamp: the
    // status write is a merge, so omitting the key preserves the
    // customer-written server timestamp. Writing null here would
    // erase a Mark-as-Received the watcher has not drained yet.
    ...(customerReceivedAt
      ? { customer_received_at: customerReceivedAt } : {}),
  };
}

// Write the current status of one order to the relay. Accepts either
// a loaded { order, items } pair or an order id. Never throws.
async function syncOrderStatus(loadedOrId, { relay = null } = {}) {
  try {
    const adapter = relay || (resolveRelayMode() === 'firebase'
      ? getRelayAdapter() : null);
    if (!adapter) return { ok: false, skipped: 'file-relay' };
    let loaded = loadedOrId;
    if (!loaded || typeof loaded !== 'object' || !loaded.order) {
      loaded = await svc.loadCustomerOrder(pool, Number(loadedOrId));
    }
    if (!loaded || !loaded.order || loaded.order.channel !== 'customer_app') {
      return { ok: false, skipped: 'not-customer-order' };
    }
    const invoice = await svc.loadInvoiceSnapshot(pool, loaded.order.sale_invoice_id)
      .catch(() => null);
    const serialized = svc.serializeCustomerOrder(loaded.order, loaded.items, invoice);
    const doc = buildStatusDoc(serialized, loaded.order);
    await adapter.writeOrderStatus(loaded.order.reference, doc);
    return { ok: true, reference: loaded.order.reference, status: doc.status };
  } catch (e) {
    console.error('[customer-app] status writeback failed (desk action unaffected):',
      e.message);
    return { ok: false, error: e.message };
  }
}

module.exports = { buildStatusDoc, syncOrderStatus };
