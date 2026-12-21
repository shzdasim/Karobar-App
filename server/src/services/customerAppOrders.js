// City Pharmacy customer app — order import + desk operations
// (Phase 1 Slice C, 2026-12-15). Architecture §3.4-3.9, §4.2, §5.
//
// An imported customer order is a REQUEST, exactly like a booker order:
// nothing here touches sale_invoices, products.quantity or batches at
// import. Stock moves only when the desk converts an accepted order
// through the existing POST /api/sale-invoices path (retail, SI- series)
// in routes/customerAppOrders.js.
//
// Classification is imported from Slice B's publisher
// (customerAppPublisher.js classifyProduct/isNarcotic) so catalogue
// listing and order validation can never drift. Malik policy
// 2026-12-16:
//   narcotic   = narcotic flag OR schedule 'narcotic' — the ONLY class
//                that requires a prescription.
//   controlled = schedule controlled/schedule_x/schedule_b/schedule_d
//                (non-narcotic): orderable, no prescription gate, no
//                pickup-only rule.
//   rx         = schedule_h/schedule_g/unknown non-otc (non-narcotic):
//                orderable, no prescription gate, no pickup-only rule.
// A narcotic line ordered WITHOUT a prescription is not rejected and
// never dispensed: the order imports HELD (prescription_hold) and the
// desk cannot accept/pack/convert/dispatch it until a pharmacist has
// VIEWED and explicitly ACCEPTED the prescription (Malik 2026-12-21:
// doctor name + patient name replace the single prescription-reference
// field; typed names or a legacy typed reference NEVER lift the hold
// by themselves). routes/customerAppOrders.js guards every one of
// those paths, convert included.
'use strict';

const crypto = require('crypto');
const { pool } = require('../db');
const { recordHistory } = require('./documentHistory');
const customerAppSettings = require('./customerAppSettings');
const customerAppDeals = require('./customerAppDeals');
const customerAppCoupons = require('./customerAppCoupons');
const rxFiles = require('./customerAppPrescriptions');
const {
  ORDER_STATUSES, STAGE_AT_COLUMN, availableStockForProducts, loadSaleInvoiceLink,
} = require('./bookerOrders');

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;

const MAX_LINES = 50;
const MAX_QTY_PER_LINE = 50;
const DUPLICATE_WINDOW_MINUTES = 30;

class OrderError extends Error {
  constructor(status, code, message, errors) {
    super(message);
    this.status = status;
    this.code = code;
    if (errors) this.errors = errors;
  }
}
const reject = (code, message, field) => new OrderError(
  422, code, message, field ? { [field]: [message] } : undefined);

// ---- classification (Slice B publisher is the single source) -----------
const publisher = require('./customerAppPublisher');
function classifyProduct(product) {
  const cls = publisher.classifyProduct(product);
  return {
    narcotic: cls === 'narcotic',
    controlled: cls === 'controlled',
    rx: cls === 'rx',
    requires_prescription: publisher.requiresPrescription(product),
    schedule: String(product?.drug_schedule || '').trim().toLowerCase() || null,
  };
}
const isNarcotic = (product) => publisher.isNarcotic(product);

// ---- phone ---------------------------------------------------------------
// Pakistani mobile: normalize +92 / 0092 / 0 prefixes to +923XXXXXXXXX.
// Accepts spaces/dashes/parentheses. Landlines and short numbers reject.
function normalizePhone(raw) {
  let s = String(raw ?? '').replace(/[\s\-()]/g, '');
  if (s.startsWith('0092')) s = `+92${s.slice(4)}`;
  else if (s.startsWith('92') && s.length === 12) s = `+${s}`;
  else if (s.startsWith('0')) s = `+92${s.slice(1)}`;
  return /^\+923\d{9}$/.test(s) ? s : null;
}

// ---- payload hash (booker SQ5-BUG-01 pattern) ----------------------------
// Binds the idempotency key to ONE submission: same key + same payload
// replays the original order; same key + different payload is a 409.
function pinCoord(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1e7) / 1e7 : String(v);
}

// Doctor / patient names on the prescription (Malik 2026-12-21: two
// fields instead of one prescription-reference field). Accepts the
// flat payload keys the Android app sends, plus a nested
// prescription { doctor_name, patient_name } shape. Trimmed, capped
// at the column width; '' when absent (legacy payloads).
function prescriptionName(p, which) {
  const flat = which === 'doctor'
    ? p?.prescription_doctor_name : p?.prescription_patient_name;
  const nested = which === 'doctor'
    ? p?.prescription?.doctor_name : p?.prescription?.patient_name;
  return String(flat ?? nested ?? '').trim().slice(0, 255);
}
function prescriptionNamesFromOrder(order) {
  return {
    doctor: String(order?.prescription_doctor_name || '').trim(),
    patient: String(order?.prescription_patient_name || '').trim(),
  };
}
function hasPrescriptionDetails(order) {
  const n = prescriptionNamesFromOrder(order);
  return Boolean(n.doctor && n.patient);
}

function customerOrderPayloadHash(p) {
  const canonical = {
    v: Number(p.v) || 1,
    customer: {
      name: String(p.customer?.name || '').trim(),
      phone: normalizePhone(p.customer?.phone) || String(p.customer?.phone || ''),
      address: String(p.customer?.address || '').trim(),
      area: String(p.customer?.area || '').trim(),
      address_label: String(p.customer?.address_label ?? p.address_label ?? '').trim(),
      address_lat: pinCoord(p.customer?.address_lat ?? p.customer?.latitude ?? p.customer?.lat ?? p.address_lat ?? p.latitude ?? p.lat),
      address_lng: pinCoord(p.customer?.address_lng ?? p.customer?.longitude ?? p.customer?.lng ?? p.address_lng ?? p.longitude ?? p.lng),
    },
    coupon_code: customerAppCoupons.normalizeCode(p.coupon_code),
    fulfilment: p.fulfilment || null,
    payment_method: p.payment_method || null,
    lines: (Array.isArray(p.lines) ? p.lines : []).map((l) => ({
      product_id: Number(l?.product_id) || 0,
      sell_kind: l?.sell_kind || 'unit',
      qty: Number(l?.qty) || 0,
      price_seen: l?.price_seen === undefined || l?.price_seen === null
        ? null : r2(Number(l.price_seen)),
    })).sort((a, b) => a.product_id - b.product_id
      || String(a.sell_kind).localeCompare(String(b.sell_kind))),
    prescription_refs: (Array.isArray(p.prescription_refs) ? p.prescription_refs : [])
      .map(String).sort(),
    prescription_doctor_name: prescriptionName(p, 'doctor'),
    prescription_patient_name: prescriptionName(p, 'patient'),
    prescription_files: (Array.isArray(p.prescription_files) ? p.prescription_files : [])
      .map((f) => ({
        storage_path: String(f?.storage_path || ''),
        file_name: String(f?.file_name || ''),
        content_type: String(f?.content_type || ''),
        size_bytes: Number(f?.size_bytes) || 0,
        uploaded_at: String(f?.uploaded_at || ''),
      }))
      .sort((a, b) => a.storage_path.localeCompare(b.storage_path)),
    note: String(p.note || ''),
    catalogue_version_seen: p.catalogue_version_seen || null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

// Next CP-YYYY-NNNN reference (channel-aware sibling of booker ORD-).
// MAX+1 inside the caller's transaction with a taken-skip loop; the
// UNIQUE key on reference is the backstop.
async function nextCustomerReference(conn) {
  const year = new Date().getFullYear();
  const prefix = `CP-${year}-`;
  const [[m]] = await conn.query(
    `SELECT COALESCE(MAX(CAST(SUBSTRING(reference, 9) AS UNSIGNED)), 0) AS m
     FROM order_requests WHERE reference LIKE ?`,
    [`${prefix}%`]);
  let n = (Number(m?.m) || 0) + 1;
  for (;;) {
    const candidate = prefix + String(n).padStart(4, '0');
    const [dup] = await conn.query(
      'SELECT id FROM order_requests WHERE reference = ? LIMIT 1', [candidate]);
    if (!dup.length) return candidate;
    n += 1;
  }
}

async function loadSettings(conn) {
  // customerAppSettings reads via the shared pool; when a transaction
  // connection is supplied, read the same row through it so import sees
  // one consistent snapshot. normalizeSettings is the shared shape.
  if (conn && conn !== pool) {
    const [rows] = await conn.query(
      'SELECT * FROM customer_app_settings WHERE id = 1 LIMIT 1');
    if (rows.length) return customerAppSettings.normalizeSettings(rows[0]);
  }
  return customerAppSettings.getSettings();
}

function parseRefs(value) {
  if (Array.isArray(value)) return value.map(String);
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}
function parseFlags(value) {
  if (Array.isArray(value)) return value.map(String);
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}

// Retail price for one line by sell_kind. unit = unit_sale_price (per
// base unit/strip), pack = pack_sale_price (per full pack). Falls back
// to deriving one from the other via pack_size when only one is set;
// null when the product has no retail price at all.
function retailPrice(product, sellKind) {
  const packSize = Math.max(1, Number(product.pack_size) || 1);
  const unit = Number(product.unit_sale_price) > 0 ? r2(Number(product.unit_sale_price)) : null;
  const pack = Number(product.pack_sale_price) > 0 ? r2(Number(product.pack_sale_price)) : null;
  if (sellKind === 'pack') return pack ?? (unit !== null ? r2(unit * packSize) : null);
  return unit ?? (pack !== null ? r4(pack / packSize) : null);
}

// -------------------------------------------------------------------------
// importCustomerOrder(db, payload, actor)
//   db: pool-like (query + getConnection) or a transaction connection.
//   actor: { userId, terminalId, source } — source 'system-import' for the
//          relay watcher, 'customer-submit' for a direct submit.
// Returns { order, items, already_submitted } serialized for the desk.
// Throws OrderError with .status/.code on every validation rejection.
// -------------------------------------------------------------------------
async function importCustomerOrder(db, payload, actor = {}) {
  const conn0 = db || pool;
  const p = payload && typeof payload === 'object' ? payload : {};
  const idemKey = typeof p.idempotency_key === 'string' ? p.idempotency_key.trim() : '';
  if (!idemKey || idemKey.length > 100) {
    throw reject('idempotency_key_required',
      'idempotency_key is required (client-generated UUID).', 'idempotency_key');
  }
  const payloadHash = customerOrderPayloadHash(p);

  // Idempotent replay first: a retry must return the original even if
  // ordering has since been switched off or the phone blocklisted.
  const [existing] = await conn0.query(
    'SELECT * FROM order_requests WHERE idempotency_key = ? LIMIT 1', [idemKey]);
  if (existing.length) {
    if (existing[0].channel !== 'customer_app'
      || (existing[0].payload_hash && existing[0].payload_hash !== payloadHash)) {
      throw new OrderError(409, 'idempotency_conflict',
        `Idempotency key already used for a different order (${existing[0].reference}) — start a new order instead of retrying this one.`);
    }
    // Relay replay may be the first time we learn the customer app's
    // anonymous-auth uid (e.g. first import came via the desk import
    // endpoint): backfill it so status writeback can scope the
    // customer_order_status doc to that uid. Best-effort — a replay
    // must never fail on bookkeeping.
    if (actor.relayUid && !existing[0].relay_uid) {
      await conn0.query(
        'UPDATE order_requests SET relay_uid = ? WHERE id = ? AND relay_uid IS NULL',
        [String(actor.relayUid).slice(0, 128), existing[0].id]).catch(() => {});
    }
    const loaded = await loadCustomerOrder(conn0, existing[0].id);
    const invoice = await loadInvoiceSnapshot(
      conn0, loaded.order.sale_invoice_id).catch(() => null);
    return { ...serializeCustomerOrder(loaded.order, loaded.items, invoice),
      already_submitted: true };
  }

  const settings = await loadSettings(conn0);
  if (!settings.ordering_enabled) {
    throw reject('ordering_disabled',
      'Customer ordering is currently switched off at the shop.', 'ordering_enabled');
  }

  const customer = p.customer && typeof p.customer === 'object' ? p.customer : {};
  const name = String(customer.name || '').trim().slice(0, 255);
  if (!name) throw reject('name_required', 'Customer name is required.', 'customer.name');
  const phone = normalizePhone(customer.phone);
  if (!phone) {
    throw reject('phone_invalid',
      'A valid Pakistani mobile number is required (e.g. 0300 1234567).', 'customer.phone');
  }
  const address = String(customer.address || '').trim().slice(0, 2000) || null;
  const area = String(customer.area || '').trim().slice(0, 255) || null;
  // Saved-address label + map pin (Phase 3): the address book lives
  // in the app; the order carries the chosen label/pin so the desk
  // and rider see exactly where to go. Both coords or neither.
  const addressLabel = String(customer.address_label ?? p.address_label ?? '')
    .trim().slice(0, 100) || null;
  const rawLat = customer.address_lat ?? customer.latitude ?? customer.lat ?? p.address_lat ?? p.latitude ?? p.lat;
  const rawLng = customer.address_lng ?? customer.longitude ?? customer.lng ?? p.address_lng ?? p.longitude ?? p.lng;
  let addressLat = null; let addressLng = null;
  if ((rawLat !== undefined && rawLat !== null && rawLat !== '')
    || (rawLng !== undefined && rawLng !== null && rawLng !== '')) {
    addressLat = Number(rawLat); addressLng = Number(rawLng);
    if (!Number.isFinite(addressLat) || !Number.isFinite(addressLng)
      || addressLat < -90 || addressLat > 90
      || addressLng < -180 || addressLng > 180) {
      throw reject('address_pin_invalid',
        'The map pin on this address is not valid. Pick the pin again in the app.',
        'customer.address_lat');
    }
    addressLat = Math.round(addressLat * 1e7) / 1e7;
    addressLng = Math.round(addressLng * 1e7) / 1e7;
  }

  const fulfilment = String(p.fulfilment || '').trim().toLowerCase();
  if (!['delivery', 'pickup'].includes(fulfilment)) {
    throw reject('fulfilment_invalid', 'fulfilment must be delivery or pickup.', 'fulfilment');
  }
  if (fulfilment === 'delivery' && !settings.delivery_enabled) {
    throw reject('delivery_disabled', 'Delivery is currently switched off; pickup only.', 'fulfilment');
  }
  if (fulfilment === 'pickup' && !settings.pickup_enabled) {
    throw reject('pickup_disabled', 'Pickup is currently switched off; delivery only.', 'fulfilment');
  }
  if (fulfilment === 'delivery' && !address) {
    throw reject('address_required', 'A delivery address is required.', 'customer.address');
  }
  // Payment/fulfilment combo is strict in v1: COD rides with delivery,
  // pay-at-pickup rides with pickup. Anything else is a client bug.
  const paymentMethod = String(p.payment_method || '').trim().toLowerCase();
  if (!['cod', 'pay_at_pickup'].includes(paymentMethod)) {
    throw reject('payment_method_invalid',
      'payment_method must be cod or pay_at_pickup.', 'payment_method');
  }
  if ((fulfilment === 'delivery' && paymentMethod !== 'cod')
    || (fulfilment === 'pickup' && paymentMethod !== 'pay_at_pickup')) {
    throw reject('payment_fulfilment_mismatch',
      'cod is for delivery orders and pay_at_pickup is for pickup orders.', 'payment_method');
  }

  const prescriptionRefs = (Array.isArray(p.prescription_refs) ? p.prescription_refs : [])
    .map((r) => String(r).trim()).filter(Boolean).slice(0, 10);
  // Uploaded prescription files (metadata only, no URLs): validated
  // against the placing customer's uid — the watcher's relay uid, or
  // payload uid on the desk import endpoint. Throws 422 on any
  // path/type/size violation (customerAppPrescriptions.js).
  const prescriptionFiles = rxFiles.validatePrescriptionFiles(
    p.prescription_files, { uid: actor.relayUid || p.uid || null });
  const prescriptionDoctorName = prescriptionName(p, 'doctor');
  const prescriptionPatientName = prescriptionName(p, 'patient');
  // Both names are required by the Android checkout and the desk
  // record form. Import itself never rejects for missing/partial
  // names: a queued order must land HELD on the desk (where staff
  // complete the details), never stranded in the relay.
  const hasPrescriptionNames = Boolean(
    prescriptionDoctorName && prescriptionPatientName);
  const prescriptionStatus = prescriptionFiles.length
    ? 'pending_review'
    : (prescriptionRefs.length || hasPrescriptionNames
      ? 'reference_only' : 'none');
  const rawLines = Array.isArray(p.lines) ? p.lines : null;
  if (rawLines === null) {
    throw reject('lines_invalid', 'lines must be an array.', 'lines');
  }
  if (rawLines.length === 0 && prescriptionRefs.length === 0
    && prescriptionFiles.length === 0) {
    throw reject('empty_order',
      'An order needs at least one line, or a prescription photo to order from.', 'lines');
  }
  if (rawLines.length > MAX_LINES) {
    throw reject('too_many_lines', `An order can have at most ${MAX_LINES} lines.`, 'lines');
  }

  // Blocklist (phone stored normalized; also match the raw form a desk
  // user may have typed before normalization existed).
  const [blocked] = await conn0.query(
    'SELECT id FROM customer_app_blocklist WHERE phone IN (?, ?) LIMIT 1',
    [phone, String(customer.phone || '').trim()]);
  if (blocked.length) {
    throw reject('phone_blocklisted',
      'This phone number cannot place customer app orders. Please call the shop.', 'customer.phone');
  }

  // Per-phone daily cap (customer channel only, shop-local day).
  const cap = Number(settings.per_phone_daily_cap) || 0;
  if (cap > 0) {
    const [[cnt]] = await conn0.query(
      `SELECT COUNT(*) AS n FROM order_requests
        WHERE channel = 'customer_app' AND customer_phone = ?
          AND DATE(created_at) = CURDATE()`, [phone]);
    if (Number(cnt.n) >= cap) {
      throw reject('daily_cap_reached',
        `Daily order limit reached for this phone number (${cap}). Please call the shop.`,
        'customer.phone');
    }
  }

  // Price + classify every line from CURRENT retail prices. price_seen
  // is evidence for the desk diff, never authority.
  const productIds = [...new Set(rawLines.map((l) => Number(l?.product_id) || 0).filter(Boolean))];
  const [prodRows] = productIds.length
    ? await conn0.query(
      `SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds)
    : [[]];
  const products = new Map(prodRows.map((pr) => [Number(pr.id), pr]));
  const stock = await availableStockForProducts(conn0, productIds);

  const lines = [];
  let subtotal = 0;
  let hasNarcotic = false;
  for (let idx = 0; idx < rawLines.length; idx++) {
    const raw = rawLines[idx] || {};
    const productId = Number(raw.product_id) || 0;
    const product = products.get(productId);
    if (!product) {
      throw reject('product_not_found', `Product #${productId} not found.`,
        `lines.${idx}.product_id`);
    }
    const sellKind = String(raw.sell_kind || 'unit').trim().toLowerCase();
    if (!['unit', 'pack'].includes(sellKind)) {
      throw reject('sell_kind_invalid', 'sell_kind must be unit or pack.',
        `lines.${idx}.sell_kind`);
    }
    const qty = Number(raw.qty);
    if (!Number.isInteger(qty) || qty < 1) {
      throw reject('qty_invalid', 'Quantity must be a whole number of at least 1.',
        `lines.${idx}.qty`);
    }
    if (qty > MAX_QTY_PER_LINE) {
      throw reject('qty_cap_exceeded',
        `Quantity per line is capped at ${MAX_QTY_PER_LINE}; please call the shop for bulk orders.`,
        `lines.${idx}.qty`);
    }
    const cls = classifyProduct(product);
    // No class is rejected at import (Malik policy 2026-12-16):
    // non-narcotic Rx/controlled order freely; a narcotic line without
    // a prescription imports HELD below, never dispensed.
    if (cls.narcotic) hasNarcotic = true;
    const price = retailPrice(product, sellKind);
    if (price === null) {
      throw reject('product_no_price', `Product '${product.name}' has no retail price set.`,
        `lines.${idx}.product_id`);
    }
    const packSize = Math.max(1, Number(product.pack_size) || 1);
    const totalUnits = sellKind === 'pack' ? qty * packSize : qty;
    const avail = stock.get(productId);
    const lineTotal = r2(qty * price);
    subtotal = r2(subtotal + lineTotal);
    lines.push({
      product_id: productId,
      product_name: product.name,
      sell_kind: sellKind,
      qty,
      pack_size: packSize,
      pack_quantity: sellKind === 'pack' ? qty : 0,
      unit_quantity: sellKind === 'unit' ? qty : 0,
      // pack_price snapshot column: retail price per pack (booker
      // semantics preserved); unit lines derive it from the unit price.
      pack_price: sellKind === 'pack' ? price : r2(price * packSize),
      unit_price: sellKind === 'unit' ? price : r4(price / packSize),
      price,
      price_seen: raw.price_seen === undefined || raw.price_seen === null
        ? null : r2(Number(raw.price_seen)),
      line_total: lineTotal,
      needs_stock_confirmation: avail ? totalUnits > avail.available_units : false,
      narcotic: cls.narcotic,
      controlled: cls.controlled,
      rx: cls.rx,
      requires_prescription: cls.requires_prescription,
    });
  }

  // Deals (2026-12-18): evaluated by the server from the repriced
  // paid lines — any client-claimed deal/total is ignored. Free lines
  // join the order at price 0 (explicit is_free/deal columns); bundle
  // discount comes off the paid subtotal. Free products are loaded
  // and classified like paid ones, so a free narcotic holds the order
  // below exactly like a paid narcotic.
  const { deals: activeDeals } = await customerAppDeals
    .loadDeals(conn0, { activeOnly: true });
  const dealResult = customerAppDeals.evaluateDeals(
    lines.map((l) => ({
      product_id: l.product_id, sell_kind: l.sell_kind, qty: l.qty,
      price: l.price, line_total: l.line_total,
    })), activeDeals);
  const dealDiscount = dealResult.discount_total;
  const appliedDeals = dealResult.applied;
  const freeLines = [];
  for (const free of dealResult.free_lines) {
    let product = products.get(free.product_id);
    if (!product) {
      const [[row]] = await conn0.query(
        'SELECT * FROM products WHERE id = ? LIMIT 1', [free.product_id]);
      product = row || null;
      if (product) products.set(free.product_id, product);
    }
    if (!product) continue; // deleted after publish: no free line, no crash
    const cls = classifyProduct(product);
    if (cls.narcotic) hasNarcotic = true;
    const packSize = Math.max(1, Number(product.pack_size) || 1);
    const totalUnits = free.sell_kind === 'pack' ? free.qty * packSize : free.qty;
    const freeStock = await availableStockForProducts(conn0, [free.product_id]);
    const avail = freeStock.get(free.product_id);
    freeLines.push({
      product_id: free.product_id,
      product_name: product.name,
      sell_kind: free.sell_kind,
      qty: free.qty,
      pack_size: packSize,
      pack_quantity: free.sell_kind === 'pack' ? free.qty : 0,
      unit_quantity: free.sell_kind === 'unit' ? free.qty : 0,
      pack_price: 0,
      unit_price: 0,
      price: 0,
      price_seen: null,
      line_total: 0,
      needs_stock_confirmation: avail ? totalUnits > avail.available_units : false,
      narcotic: cls.narcotic,
      controlled: cls.controlled,
      rx: cls.rx,
      requires_prescription: cls.requires_prescription,
      is_free: true,
      deal_id: free.deal_id,
      deal_title: free.title,
      line_note: `FREE — deal: ${free.title || ''}`.trim(),
    });
  }
  const allLines = [...lines, ...freeLines];
  // Goods total the customer actually pays: paid subtotal less deal
  // discount. Min-order and the free-delivery threshold judge THIS
  // amount (documented in customerAppDeals.js).
  const payableAfterDeals = r2(Math.max(0, subtotal - dealDiscount));
  // Coupon (Phase 3): stacked AFTER deals on the payable goods total.
  // An invalid code rejects the import (customer retries without it)
  // rather than silently charging full price. Prescription-only
  // orders have no priced lines yet, so a coupon cannot apply — the
  // code is rejected plainly instead of being swallowed.
  let coupon = null; let couponDiscount = 0;
  if (customerAppCoupons.normalizeCode(p.coupon_code)) {
    if (lines.length === 0) {
      throw reject('coupon_invalid',
        'A voucher cannot be used on a prescription-photo order. Remove the voucher and place the order, or call the pharmacy.',
        'coupon_code');
    }
    const evaluated = await customerAppCoupons.evaluateCoupon(
      conn0, p.coupon_code, { payableAfterDeals, phone });
    coupon = evaluated.coupon;
    couponDiscount = evaluated.discount;
  }
  const payableSubtotal = r2(Math.max(0, payableAfterDeals - couponDiscount));

  // Narcotic without a prescription: HELD, not rejected. The desk sees
  // prescription_hold + the flag, and accept/pack/convert/dispatch are
  // all guarded until a prescription is recorded. Non-narcotic Rx and
  // controlled lines have no gate and no pickup-only rule at all.
  // NOTHING the customer types lifts the hold — not the doctor /
  // patient names, not a legacy typed reference, not the uploaded
  // files themselves. Only a pharmacist viewing and explicitly
  // accepting the prescription at the desk (audited) lifts it.
  const prescriptionHold = hasNarcotic;
  // Prescription-photo-only orders have no priced lines yet: the
  // pharmacist builds the order at the desk, so min-order does not apply.
  const prescriptionOnly = lines.length === 0;
  // Shop minimum judged after deals, BEFORE coupon: a voucher must
  // not push a qualifying order under the minimum. Free delivery
  // below judges the final payable (after deal + coupon).
  if (!prescriptionOnly && payableAfterDeals < Number(settings.min_order)) {
    throw reject('below_min_order',
      `Minimum order is Rs. ${Number(settings.min_order).toFixed(0)} (your items total Rs. ${payableAfterDeals.toFixed(2)} after deals).`,
      'lines');
  }

  const deliveryFee = fulfilment === 'pickup' || prescriptionOnly
    ? (fulfilment === 'pickup' ? 0 : r2(settings.delivery_fee))
    : (Number(settings.free_delivery_above) > 0
        && payableSubtotal >= Number(settings.free_delivery_above)
      ? 0 : r2(settings.delivery_fee));
  const confirmedTotal = r2(payableSubtotal + deliveryFee);
  const note = String(p.note || '').trim().slice(0, 1000) || null;

  // Desk flags (architecture §3.9): duplicate cart, first order, high
  // value, narcotic hold/attached, refused-COD history.
  const flags = [];
  const [[prior]] = await conn0.query(
    `SELECT COUNT(*) AS n, COALESCE(SUM(refused_cod), 0) AS refused
       FROM order_requests WHERE channel = 'customer_app' AND customer_phone = ?`,
    [phone]);
  if (Number(prior.n) === 0) flags.push('first_order');
  if (Number(prior.refused) > 0) flags.push('refused_cod_history');
  if (prescriptionHold) flags.push('narcotic_prescription_hold');
  if (hasNarcotic && (prescriptionRefs.length || prescriptionFiles.length
    || hasPrescriptionNames)) {
    flags.push('narcotic_prescription_attached');
  }
  if (prescriptionFiles.length) flags.push('prescription_pending_review');
  if ((prescriptionRefs.length || hasPrescriptionNames)
    && !prescriptionFiles.length) {
    flags.push('prescription_reference_only');
  }
  if (prescriptionOnly) flags.push('rx');
  if (appliedDeals.length) flags.push('deal_applied');
  if (coupon) flags.push('coupon_applied');
  if (confirmedTotal >= Number(settings.high_value_confirm_threshold)
    && Number(settings.high_value_confirm_threshold) > 0) flags.push('high_value');
  let duplicateFlag = 0;
  if (lines.length) {
    const [recent] = await conn0.query(
      `SELECT id, estimated_total FROM order_requests
        WHERE channel = 'customer_app' AND customer_phone = ?
          AND status NOT IN ('rejected', 'cancelled')
          AND created_at >= DATE_SUB(NOW(), INTERVAL ${DUPLICATE_WINDOW_MINUTES} MINUTE)
        ORDER BY id DESC LIMIT 5`,
      [phone]);
    for (const r of recent) {
      if (Math.abs(Number(r.estimated_total) - subtotal) > 0.005) continue;
      const [rItems] = await conn0.query(
        'SELECT product_id, sell_kind, pack_quantity, unit_quantity FROM order_request_items WHERE order_request_id = ?',
        [r.id]);
      const key = (arr) => arr.map((i) => `${i.product_id}:${i.sell_kind || 'unit'}:`
        + `${Number(i.pack_quantity) || Number(i.unit_quantity)}`).sort().join('|');
      if (key(rItems) === key(lines.map((l) => ({
        product_id: l.product_id, sell_kind: l.sell_kind,
        pack_quantity: l.pack_quantity, unit_quantity: l.unit_quantity,
      })))) {
        duplicateFlag = 1;
        flags.push('possible_duplicate');
        break;
      }
    }
  }
  if (flags.some((f) => ['first_order', 'high_value', 'rx',
    'narcotic_prescription_hold', 'narcotic_prescription_attached',
    'prescription_pending_review',
    'refused_cod_history'].includes(f))) {
    flags.push('confirm_call_required');
  }

  const insert = async (conn) => {
    const reference = await nextCustomerReference(conn);
    const [ins] = await conn.query(
      `INSERT INTO order_requests
         (reference, channel, booker_user_id, customer_id, status, delivery_note,
          estimated_total, confirmed_total, delivery_fee, idempotency_key, payload_hash,
          customer_name, customer_phone, customer_address, customer_area,
          fulfilment, payment_method, prescription_refs,
          prescription_doctor_name, prescription_patient_name,
          source_catalogue_version,
          duplicate_flag, desk_flags, relay_uid, prescription_files,
          prescription_status, deal_discount, applied_deals_json,
          coupon_id, coupon_code, coupon_discount,
          customer_address_label, address_lat, address_lng, received_at)
       VALUES (?, 'customer_app', NULL, NULL, 'received', ?, ?, ?, ?, ?, ?,
               ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [reference, note, subtotal, confirmedTotal, deliveryFee, idemKey, payloadHash,
        name, phone, address, area, fulfilment, paymentMethod,
        JSON.stringify(prescriptionRefs),
        prescriptionDoctorName || null, prescriptionPatientName || null,
        p.catalogue_version_seen ? String(p.catalogue_version_seen).slice(0, 64) : null,
        duplicateFlag, JSON.stringify(flags),
        actor.relayUid ? String(actor.relayUid).slice(0, 128) : null,
        prescriptionFiles.length ? JSON.stringify(prescriptionFiles) : null,
        prescriptionStatus, dealDiscount,
        appliedDeals.length ? JSON.stringify(appliedDeals) : null,
        coupon ? coupon.id : null, coupon ? coupon.code : null, couponDiscount,
        addressLabel, addressLat, addressLng]);
    if (coupon) {
      // Usage counted on import, inside the same transaction.
      await conn.query(
        'UPDATE customer_app_coupons SET used_count = used_count + 1, updated_at = NOW() WHERE id = ?',
        [coupon.id]);
    }
    const orderId = ins.insertId;
    for (const l of allLines) {
      await conn.query(
        `INSERT INTO order_request_items
           (order_request_id, product_id, pack_size, pack_quantity, unit_quantity,
            pack_price, needs_stock_confirmation, sell_kind, price_seen,
            line_state, confirmed_qty, line_note, deal_id, deal_title, is_free)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?)`,
        [orderId, l.product_id, l.pack_size, l.pack_quantity, l.unit_quantity,
          l.pack_price, l.needs_stock_confirmation ? 1 : 0, l.sell_kind, l.price_seen,
          l.line_note || null, l.deal_id || null, l.deal_title || null,
          l.is_free ? 1 : 0]);
    }
    return orderId;
  };

  let orderId;
  if (typeof conn0.getConnection === 'function') {
    const conn = await conn0.getConnection();
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          await conn.beginTransaction();
          orderId = await insert(conn);
          await conn.commit();
          break;
        } catch (e) {
          await conn.rollback().catch(() => {});
          const refCollision = String(e.message || '').includes('order_requests_reference_unique')
            || e.code === 'ER_DUP_ENTRY';
          // A concurrent import of the same key won: replay it.
          if (String(e.message || '').includes('idempotency')) {
            const [again] = await pool.query(
              'SELECT * FROM order_requests WHERE idempotency_key = ? LIMIT 1', [idemKey]);
            if (again.length && again[0].payload_hash === payloadHash) {
              const loaded = await loadCustomerOrder(pool, again[0].id);
              const invoice = await loadInvoiceSnapshot(
                pool, loaded.order.sale_invoice_id).catch(() => null);
              return { ...serializeCustomerOrder(loaded.order, loaded.items, invoice),
                already_submitted: true };
            }
            throw new OrderError(409, 'idempotency_conflict',
              'Idempotency key already used for a different order.');
          }
          if (!refCollision || attempt === 3) throw e;
        }
      }
    } finally {
      conn.release();
    }
  } else {
    orderId = await insert(conn0);
  }

  const loaded = await loadCustomerOrder(pool, orderId);
  await auditOrder(actor, loaded.order, 'created',
    `Customer app order ${loaded.order.reference} received (${actor.source || 'system-import'})`,
    null, {
      reference: loaded.order.reference, channel: 'customer_app',
      customer_phone: phone, fulfilment, payment_method: paymentMethod,
      subtotal, deal_discount: dealDiscount, applied_deals: appliedDeals,
      coupon_code: coupon ? coupon.code : null, coupon_discount: couponDiscount,
      address_label: addressLabel, has_map_pin: addressLat !== null,
      free_lines: freeLines.length,
      delivery_fee: deliveryFee, confirmed_total: confirmedTotal,
      lines: lines.length, prescription_refs: prescriptionRefs.length,
      prescription_doctor_name: prescriptionDoctorName || null,
      prescription_patient_name: prescriptionPatientName || null,
      prescription_files: prescriptionFiles.length,
      prescription_status: prescriptionStatus,
      has_narcotic: hasNarcotic, prescription_hold: prescriptionHold,
      flags, source: actor.source || 'system-import',
    });
  return { ...serializeCustomerOrder(loaded.order, loaded.items, null),
    already_submitted: false };
}

async function auditOrder(actor, order, action, reason, before, after) {
  await recordHistory({
    userId: actor?.userId ?? null,
    terminalId: actor?.terminalId ?? null,
    entityType: 'customer_app_order',
    entityId: order.id,
    action,
    reason,
    before,
    after,
  });
}

async function loadCustomerOrder(conn, orderId) {
  const [rows] = await conn.query(
    'SELECT * FROM order_requests WHERE id = ? LIMIT 1', [orderId]);
  if (!rows.length) return null;
  const order = rows[0];
  const [items] = await conn.query(
    `SELECT i.*, p.name AS product_name, p.product_code,
            p.unit_sale_price, p.pack_sale_price, p.narcotic, p.drug_schedule
       FROM order_request_items i
       LEFT JOIN products p ON p.id = i.product_id
      WHERE i.order_request_id = ? ORDER BY i.id ASC`, [orderId]);
  return { order, items };
}

// Live invoice snapshot for a linked customer order (2026-12-19):
// the sale invoice is the money truth once it exists, so the desk API
// and the customer status doc carry invoice_no / invoice_total /
// discount_amount / delivery_fee / invoice_items straight from the
// invoice rows — an invoice edit is reflected on the next sync, never
// a stale copy stored on the order. Items merge batch-split rows of
// the same product/price (FEFO allocation can split one ordered line
// across batches); qty/unit_price are per base unit as invoiced, a
// 0-price line is a free deal line. Customer-safe fields only: no
// batch, cost or stock data. Returns null when there is no invoice.
function buildInvoiceSnapshot(inv, itemRows) {
  const merged = [];
  for (const it of itemRows) {
    const qty = Number(it.quantity) || 0;
    const unitPrice = r2(Number(it.price) || 0);
    const lineTotal = r2(Number(it.sub_total) || 0);
    const isFree = unitPrice === 0 && lineTotal === 0;
    const twin = merged.find((m) => m._product_id === Number(it.product_id)
      && m.unit_price === unitPrice && m.is_free === isFree);
    if (twin) {
      twin.qty += qty;
      twin.line_total = r2(twin.line_total + lineTotal);
    } else {
      merged.push({
        _product_id: Number(it.product_id),
        name: it.product_name || `Product #${it.product_id}`,
        qty,
        unit_price: unitPrice,
        line_total: lineTotal,
        is_free: isFree,
      });
    }
  }
  return {
    id: inv.id,
    posted_number: inv.posted_number,
    invoice_no: inv.posted_number,
    status: inv.status || null,
    total: inv.total === null || inv.total === undefined
      ? null : Number(inv.total),
    invoice_total: inv.total === null || inv.total === undefined
      ? null : Number(inv.total),
    discount_amount: r2(Number(inv.discount_amount) || 0),
    item_discount: r2(Number(inv.item_discount) || 0),
    tax_amount: r2(Number(inv.tax_amount) || 0),
    gross_amount: inv.gross_amount === null || inv.gross_amount === undefined
      ? null : Number(inv.gross_amount),
    delivery_fee: inv.delivery_fee === null || inv.delivery_fee === undefined
      ? null : Number(inv.delivery_fee),
    invoice_items: merged.map(({ _product_id, ...item }) => item),
  };
}

async function loadInvoiceSnapshot(conn, saleInvoiceId) {
  if (!saleInvoiceId) return null;
  const [rows] = await conn.query(
    `SELECT id, posted_number, status, total, discount_amount,
            item_discount, tax_amount, delivery_fee, gross_amount
       FROM sale_invoices WHERE id = ? LIMIT 1`, [saleInvoiceId])
    .catch(() => [[]]);
  if (!rows.length) return null;
  const inv = rows[0];
  const [itemRows] = await conn.query(
    `SELECT sii.product_id, sii.quantity, sii.price, sii.sub_total,
            p.name AS product_name
       FROM sale_invoice_items sii
       LEFT JOIN products p ON p.id = sii.product_id
      WHERE sii.sale_invoice_id = ? ORDER BY sii.id ASC`, [saleInvoiceId])
    .catch(() => [[]]);
  return buildInvoiceSnapshot(inv, itemRows);
}

// Perf Batch 3 (audit Q11): batch loaders for the unified desk list.
// The list was ~4 queries PER ROW (order re-fetch + items + invoice
// header + invoice items, sequential). These load a whole page in
// 3 queries with identical output and error semantics: customer
// invoice queries keep their .catch(() => [[]]) (header failure =>
// snapshot null, items failure => snapshot with no items); booker
// invoice links keep NO catch, exactly as loadSaleInvoiceLink.
async function loadOrderItemsForOrders(conn, orderIds) {
  const byOrder = new Map();
  const ids = [...new Set((orderIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return byOrder;
  const [items] = await conn.query(
    `SELECT i.*, p.name AS product_name, p.product_code,
            p.unit_sale_price, p.pack_sale_price, p.narcotic, p.drug_schedule
       FROM order_request_items i
       LEFT JOIN products p ON p.id = i.product_id
      WHERE i.order_request_id IN (${ids.map(() => '?').join(',')})
      ORDER BY i.id ASC`, ids);
  for (const it of items) {
    const key = Number(it.order_request_id);
    if (!byOrder.has(key)) byOrder.set(key, []);
    byOrder.get(key).push(it);
  }
  return byOrder;
}

async function loadInvoiceSnapshots(conn, saleInvoiceIds) {
  const byInvoice = new Map();
  const ids = [...new Set((saleInvoiceIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return byInvoice;
  const [rows] = await conn.query(
    `SELECT id, posted_number, status, total, discount_amount,
            item_discount, tax_amount, delivery_fee, gross_amount
       FROM sale_invoices WHERE id IN (${ids.map(() => '?').join(',')})`, ids)
    .catch(() => [[]]);
  if (!rows.length) return byInvoice;
  const foundIds = rows.map((r) => Number(r.id));
  const [itemRows] = await conn.query(
    `SELECT sii.sale_invoice_id, sii.product_id, sii.quantity, sii.price,
            sii.sub_total, p.name AS product_name
       FROM sale_invoice_items sii
       LEFT JOIN products p ON p.id = sii.product_id
      WHERE sii.sale_invoice_id IN (${foundIds.map(() => '?').join(',')})
      ORDER BY sii.id ASC`, foundIds)
    .catch(() => [[]]);
  const itemsByInvoice = new Map();
  for (const it of itemRows) {
    const key = Number(it.sale_invoice_id);
    if (!itemsByInvoice.has(key)) itemsByInvoice.set(key, []);
    itemsByInvoice.get(key).push(it);
  }
  for (const inv of rows) {
    byInvoice.set(Number(inv.id),
      buildInvoiceSnapshot(inv, itemsByInvoice.get(Number(inv.id)) || []));
  }
  return byInvoice;
}

async function loadSaleInvoiceLinks(conn, saleInvoiceIds) {
  const byInvoice = new Map();
  const ids = [...new Set((saleInvoiceIds || []).map(Number).filter(Boolean))];
  if (!ids.length) return byInvoice;
  const [rows] = await conn.query(
    `SELECT id, posted_number, status FROM sale_invoices
      WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
  for (const r of rows) byInvoice.set(Number(r.id), r);
  return byInvoice;
}

function lineQty(item) {
  return item.sell_kind === 'pack'
    ? Number(item.pack_quantity) : Number(item.unit_quantity);
}
function lineSnapshotPrice(item) {
  // Retail price snapshot per sell_kind unit.
  if (item.sell_kind === 'pack') return r2(Number(item.pack_price));
  const packSize = Math.max(1, Number(item.pack_size) || 1);
  return r4(Number(item.pack_price) / packSize);
}
function lineEffectiveQty(item) {
  if (item.line_state === 'unavailable') return 0;
  if (item.line_state === 'reduced' && item.confirmed_qty !== null
    && item.confirmed_qty !== undefined) return Number(item.confirmed_qty);
  return lineQty(item);
}

// Confirmed subtotal from line states (substitute lines keep their
// snapshot price until the desk re-prices via a new line; the note
// records what was agreed with the customer). Free deal lines carry
// pack_price 0, so they contribute 0 here by construction.
function confirmedSubtotal(items) {
  return r2((items || []).reduce(
    (sum, it) => sum + r2(lineEffectiveQty(it) * lineSnapshotPrice(it)), 0));
}

// Stored bundle discount, capped at the (confirmed) paid subtotal so
// desk line reductions can never push goods below Rs. 0. The discount
// is NOT re-evaluated when lines change — it is what the customer was
// promised at import; the cap is the only adjustment.
function dealDiscountFor(order, subtotal) {
  const stored = r2(Number(order?.deal_discount) || 0);
  return Math.min(Math.max(0, stored), Math.max(0, r2(subtotal)));
}

// Stored coupon discount, capped at what is left after the deal
// discount (same promise-at-import rule as deals: line reductions
// cap it, never re-price it).
function couponDiscountFor(order, subtotal, dealDiscount) {
  const stored = r2(Number(order?.coupon_discount) || 0);
  const room = Math.max(0, r2(subtotal) - Math.max(0, r2(dealDiscount)));
  return Math.min(Math.max(0, stored), room);
}

function parseAppliedDeals(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

// The dispensing hold, computed from CURRENT product classification and
// effective line quantities (a narcotic line marked unavailable, or a
// product re-classified after import, is reflected immediately — the
// stored desk flag is never the authority). True only while a narcotic
// line would actually be dispensed and no prescription is recorded.
// Effective prescription review state, deriving the legacy cases a
// pre-upload row can be in: files present but never stamped =
// pending_review; refs only = reference_only (legacy text path).
function prescriptionStatusFor(order) {
  const stored = String(order?.prescription_status || '').trim();
  // A pharmacist accept is final whatever evidence backed it (files,
  // doctor/patient names, or a legacy typed reference).
  if (stored === 'accepted') return 'accepted';
  const files = rxFiles.parsePrescriptionFiles(order?.prescription_files);
  if (files.length) {
    return ['pending_review', 'rejected'].includes(stored)
      ? stored : 'pending_review';
  }
  if (parseRefs(order?.prescription_refs).length > 0
    || hasPrescriptionDetails(order)) return 'reference_only';
  return 'none';
}
function prescriptionEvidenceFor(order) {
  if (rxFiles.parsePrescriptionFiles(order?.prescription_files).length) return 'files';
  if (hasPrescriptionDetails(order)) return 'details_only';
  if (parseRefs(order?.prescription_refs).length > 0) return 'reference_only';
  return 'none';
}

function prescriptionHoldFor(order, items) {
  const dispensingNarcotic = (items || []).some((it) => lineEffectiveQty(it) > 0
    && it.line_state !== 'unavailable' && isNarcotic(it));
  if (!dispensingNarcotic) return false;
  // Typed doctor/patient names and legacy typed references NEVER lift
  // the hold (Malik 2026-12-21). Only a pharmacist's explicit accept
  // after viewing the prescription (audited) does.
  return prescriptionStatusFor(order) !== 'accepted';
}

function prescriptionHoldReasonFor(order, items) {
  if (!prescriptionHoldFor(order, items)) return null;
  const status = prescriptionStatusFor(order);
  if (status === 'rejected') {
    return 'Narcotic medicine held: the uploaded prescription was '
      + 'rejected by the pharmacist'
      + (order?.prescription_reject_reason
        ? ` (${order.prescription_reject_reason})` : '')
      + '. Never dispense without an accepted prescription.';
  }
  if (status === 'reference_only') {
    return 'Narcotic medicine held: doctor / patient details recorded, '
      + 'but the pharmacist must view the prescription and accept it '
      + 'before accepting, packing or invoicing — typed details alone '
      + 'never lift this hold.';
  }
  if (status === 'pending_review') {
    return 'Narcotic medicine held: prescription uploaded and awaiting '
      + 'pharmacist review. View the prescription and accept it before '
      + 'accepting, packing or invoicing — never dispense without one.';
  }
  return 'Narcotic medicine ordered without a prescription — held. '
    + 'Record a prescription before accepting, packing or invoicing; '
    + 'never dispense without one.';
}

function serializeCustomerOrder(order, items, invoice) {
  const lines = (items || []).map((it) => {
    const qty = lineQty(it);
    const snapshot = lineSnapshotPrice(it);
    const current = it.product_id && (it.unit_sale_price !== undefined)
      ? retailPrice(it, it.sell_kind || 'unit') : null;
    const cls = classifyProduct(it);
    return {
      id: it.id,
      product_id: it.product_id,
      product_name: it.product_name || null,
      sell_kind: it.sell_kind || 'unit',
      qty,
      pack_size: it.pack_size,
      price: snapshot,
      price_seen: it.price_seen === null || it.price_seen === undefined
        ? null : Number(it.price_seen),
      current_price: current,
      // Free deal lines snapshot at 0 on purpose — no price warning.
      price_diff: current === null || Number(it.is_free) === 1
        ? null : r2(current - snapshot),
      price_seen_diff: it.price_seen === null || it.price_seen === undefined
        ? null : r2(snapshot - Number(it.price_seen)),
      line_total: r2(qty * snapshot),
      line_state: it.line_state || 'pending',
      confirmed_qty: it.confirmed_qty === null || it.confirmed_qty === undefined
        ? null : Number(it.confirmed_qty),
      confirmed_line_total: r2(lineEffectiveQty(it) * snapshot),
      line_note: it.line_note || null,
      is_free: Number(it.is_free) === 1,
      deal_id: it.deal_id === null || it.deal_id === undefined
        ? null : Number(it.deal_id),
      deal_title: it.deal_title || null,
      needs_stock_confirmation: Number(it.needs_stock_confirmation) === 1,
      narcotic: cls.narcotic,
      controlled: cls.controlled,
      rx: cls.rx,
      requires_prescription: cls.requires_prescription,
    };
  });
  const subtotal = r2(lines.reduce((s, l) => s + l.line_total, 0));
  const confSubtotal = confirmedSubtotal(items);
  const dealDiscount = dealDiscountFor(order, confSubtotal);
  const couponDiscount = couponDiscountFor(order, confSubtotal, dealDiscount);
  const payableSubtotal = r2(Math.max(
    0, confSubtotal - dealDiscount - couponDiscount));
  const prescriptionHold = prescriptionHoldFor(order, items);
  const prescriptionStatus = prescriptionStatusFor(order);
  const prescriptionEvidence = prescriptionEvidenceFor(order);
  const prescriptionFiles = rxFiles.parsePrescriptionFiles(order.prescription_files);
  // Stored flags reconciled with the live hold/review state (legacy
  // orders and desk-recorded prescriptions included).
  const flags = parseFlags(order.desk_flags)
    .filter((f) => !['narcotic_prescription_hold',
      'prescription_pending_review', 'prescription_rejected',
      'prescription_reference_only'].includes(f));
  if (prescriptionHold) flags.push('narcotic_prescription_hold');
  if (prescriptionStatus === 'pending_review') flags.push('prescription_pending_review');
  if (prescriptionStatus === 'rejected') flags.push('prescription_rejected');
  if (['reference_only', 'details_only'].includes(prescriptionEvidence)) {
    flags.push('prescription_reference_only');
  }
  // Invoice truth (2026-12-19): once invoiced, invoice_total (after
  // the invoice discount_amount, plus its delivery_fee) is what the
  // customer pays — `total` below is that, not the pre-invoice
  // confirmed_total estimate (kept alongside for the desk history).
  // `invoice` may be a full snapshot (loadInvoiceSnapshot) or the
  // light link row; missing money fields stay null, never invented.
  const invoiceTotalRaw = invoice
    ? (invoice.invoice_total ?? invoice.total) : null;
  const invoiceTotal = invoiceTotalRaw === null
    || invoiceTotalRaw === undefined
    || !Number.isFinite(Number(invoiceTotalRaw))
    ? null : Number(invoiceTotalRaw);
  const invoiceDiscount = invoice
    && invoice.discount_amount !== null
    && invoice.discount_amount !== undefined
    && Number.isFinite(Number(invoice.discount_amount))
    ? r2(Number(invoice.discount_amount)) : null;
  const invoiceDeliveryFee = invoice
    && invoice.delivery_fee !== null && invoice.delivery_fee !== undefined
    && Number.isFinite(Number(invoice.delivery_fee))
    ? Number(invoice.delivery_fee) : null;
  const confirmedTotal = order.confirmed_total === null
    || order.confirmed_total === undefined
    ? r2(payableSubtotal + (Number(order.delivery_fee) || 0))
    : Number(order.confirmed_total);
  return {
    id: order.id,
    reference: order.reference,
    channel: order.channel || 'booker',
    status: order.status,
    customer: {
      name: order.customer_name || null,
      phone: order.customer_phone || null,
      address: order.customer_address || null,
      area: order.customer_area || null,
      address_label: order.customer_address_label || null,
      address_lat: order.address_lat === null || order.address_lat === undefined
        ? null : Number(order.address_lat),
      address_lng: order.address_lng === null || order.address_lng === undefined
        ? null : Number(order.address_lng),
      maps_url: order.address_lat !== null && order.address_lat !== undefined
        && order.address_lng !== null && order.address_lng !== undefined
        ? `https://www.google.com/maps/search/?api=1&query=${Number(order.address_lat)},${Number(order.address_lng)}`
        : null,
    },
    fulfilment: order.fulfilment || null,
    payment_method: order.payment_method || null,
    note: order.delivery_note || null,
    prescription_refs: parseRefs(order.prescription_refs),
    prescription_doctor_name: order.prescription_doctor_name || null,
    prescription_patient_name: order.prescription_patient_name || null,
    // Uploaded files, desk-safe: index-addressed metadata only, no
    // storage/local paths. Bytes come from the audited endpoint
    // GET /customer-app/orders/:id/prescription-files/:index.
    prescription_files: prescriptionFiles.map(
      (f, i) => rxFiles.serializePrescriptionFile(f, i)),
    prescription_status: prescriptionStatus,
    prescription_evidence: prescriptionEvidence,
    prescription_viewed_by: order.prescription_viewed_by ?? null,
    prescription_viewed_at: order.prescription_viewed_at || null,
    prescription_reviewed_by: order.prescription_reviewed_by ?? null,
    prescription_reviewed_at: order.prescription_reviewed_at || null,
    prescription_reject_reason: order.prescription_reject_reason || null,
    source_catalogue_version: order.source_catalogue_version || null,
    subtotal,
    estimated_total: Number(order.estimated_total),
    // Invoiced: the invoice's delivery fee (an edit may have changed
    // it); before that, the fee repriced from settings at import /
    // line confirmation.
    delivery_fee: invoiceDeliveryFee !== null
      ? invoiceDeliveryFee : (Number(order.delivery_fee) || 0),
    confirmed_subtotal: confSubtotal,
    // Deals (2026-12-18): bundle discount granted at import (capped at
    // the confirmed subtotal), what applied, and the payable goods
    // total. confirmed_total = payable_subtotal + delivery_fee.
    deal_discount: dealDiscount,
    applied_deals: parseAppliedDeals(order.applied_deals_json),
    coupon_code: order.coupon_code || null,
    coupon_discount: couponDiscount,
    // deal + coupon: the invoice prefill discount_amount.
    discount_total: r2(dealDiscount + couponDiscount),
    payable_subtotal: payableSubtotal,
    confirmed_total: confirmedTotal,
    // Live invoice snapshot fields (null until invoiced).
    invoice_no: invoice ? (invoice.invoice_no || invoice.posted_number || null) : null,
    invoice_total: invoiceTotal,
    discount_amount: invoiceDiscount,
    invoice_items: invoice && Array.isArray(invoice.invoice_items)
      ? invoice.invoice_items : [],
    // The one total the desk/app should show: invoice when invoiced.
    total: invoiceTotal !== null ? invoiceTotal : confirmedTotal,
    duplicate_flag: Number(order.duplicate_flag) === 1,
    flags,
    prescription_hold: prescriptionHold,
    prescription_hold_reason: prescriptionHoldReasonFor(order, items),
    confirm_call_at: order.confirm_call_at || null,
    confirm_call_by: order.confirm_call_by || null,
    confirm_call_note: order.confirm_call_note || null,
    refused_cod: Number(order.refused_cod) === 1,
    rejected_reason: order.rejected_reason || null,
    sale_invoice_id: order.sale_invoice_id || null,
    sale_invoice: invoice ? {
      id: invoice.id, posted_number: invoice.posted_number,
      invoice_no: invoice.invoice_no || invoice.posted_number || null,
      total: invoiceTotal,
      invoice_total: invoiceTotal,
      discount_amount: invoiceDiscount,
      item_discount: invoice.item_discount === null
        || invoice.item_discount === undefined
        ? null : r2(Number(invoice.item_discount) || 0),
      tax_amount: invoice.tax_amount === null
        || invoice.tax_amount === undefined
        ? null : r2(Number(invoice.tax_amount) || 0),
      delivery_fee: invoiceDeliveryFee,
      invoice_items: Array.isArray(invoice.invoice_items)
        ? invoice.invoice_items : [],
    } : null,
    lines,
    received_at: order.received_at || null,
    accepted_at: order.accepted_at || null,
    rejected_at: order.rejected_at || null,
    packing_at: order.packing_at || null,
    invoiced_at: order.invoiced_at || null,
    dispatched_at: order.dispatched_at || null,
    delivered_at: order.delivered_at || null,
    // Customer-confirmed receipt, drained from the status doc by the
    // watcher (null until the customer taps Mark as Received).
    customer_received_at: order.customer_received_at || null,
    cancelled_at: order.cancelled_at || null,
    created_at: order.created_at || null,
    updated_at: order.updated_at || null,
  };
}

// Recompute + persist confirmed_total after line confirmation changes.
// Delivery fee is re-evaluated against the confirmed subtotal (a
// reduction can drop the order below the free-delivery threshold; the
// desk/customer agree the new total on the confirm call).
async function recomputeConfirmedTotal(conn, order, items) {
  const settings = await loadSettings(conn);
  const confSubtotal = confirmedSubtotal(items);
  // Stored deal discount (capped) comes off before the free-delivery
  // threshold and the total — same after-discount rule as import.
  const dealDiscount = dealDiscountFor(order, confSubtotal);
  const couponDiscount = couponDiscountFor(order, confSubtotal, dealDiscount);
  const payableSubtotal = r2(Math.max(
    0, confSubtotal - dealDiscount - couponDiscount));
  let fee = 0;
  if (order.fulfilment === 'delivery') {
    fee = Number(settings.free_delivery_above) > 0
      && payableSubtotal >= Number(settings.free_delivery_above)
      ? 0 : r2(settings.delivery_fee);
  }
  const total = r2(payableSubtotal + fee);
  await conn.query(
    'UPDATE order_requests SET delivery_fee = ?, confirmed_total = ?, updated_at = NOW() WHERE id = ?',
    [fee, total, order.id]);
  return {
    delivery_fee: fee, confirmed_subtotal: confSubtotal,
    deal_discount: dealDiscount, coupon_discount: couponDiscount,
    coupon_code: order.coupon_code || null,
    discount_total: r2(dealDiscount + couponDiscount),
    payable_subtotal: payableSubtotal,
    confirmed_total: total,
  };
}

module.exports = {
  OrderError,
  MAX_LINES,
  MAX_QTY_PER_LINE,
  classifyProduct,
  isNarcotic,
  prescriptionHoldFor,
  prescriptionStatusFor,
  prescriptionEvidenceFor,
  prescriptionName,
  prescriptionNamesFromOrder,
  hasPrescriptionDetails,
  prescriptionHoldReasonFor,
  normalizePhone,
  customerOrderPayloadHash,
  nextCustomerReference,
  retailPrice,
  importCustomerOrder,
  loadCustomerOrder,
  loadInvoiceSnapshot,
  loadOrderItemsForOrders,
  loadInvoiceSnapshots,
  loadSaleInvoiceLinks,
  serializeCustomerOrder,
  confirmedSubtotal,
  dealDiscountFor,
  couponDiscountFor,
  parseAppliedDeals,
  recomputeConfirmedTotal,
  auditOrder,
  parseRefs,
  parseFlags,
  lineQty,
  lineSnapshotPrice,
  lineEffectiveQty,
  ORDER_STATUSES,
  STAGE_AT_COLUMN,
  availableStockForProducts,
  loadSaleInvoiceLink,
  r2,
  r4,
};
