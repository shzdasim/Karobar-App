// City Pharmacy customer app — shared frontend helpers (Phase 1 Slice D).
// Pure functions only (no DOM/axios) so tests/Frontend can cover them.
// API shapes: server/src/services/customerAppSettings.js (settings +
// effective branding), server/src/routes/customerAppOrders.js +
// services/customerAppOrders.js serializeCustomerOrder (desk orders).

export const CUSTOMER_APP_GREEN = "#064E3B";
export const CUSTOMER_APP_GOLD = "#B45309";

// Malik policy 2026-12-16: all medicines list, only narcotics require a
// prescription — rx_listed / strict_rx_pickup_only /
// excluded_category_ids no longer exist as settings.
const BOOL_FIELDS = [
  "ordering_enabled", "pickup_enabled", "delivery_enabled",
  "accept_orders_24_7", "keep_shop_pc_on_24_7",
  "order_alert_whatsapp_enabled",
  "include_not_available", "hide_no_price", "show_license_number",
];
const NUMBER_FIELDS = [
  "delivery_fee", "free_delivery_above", "min_order",
  "high_value_confirm_threshold", "safety_buffer",
  "stale_pause_hours", "prescription_retention_days", "per_phone_daily_cap",
];
// Delivery charges have ONE home: Online Orders -> App Content tab
// (Delivery charges section). They are parsed from the settings API
// like everything else, but the Settings payload below deliberately
// EXCLUDES them (same no-duplicate-home rule as merchandising), so a
// stale Settings form can never overwrite charges edited on the desk.
export const DELIVERY_SETTING_FIELDS = [
  "delivery_fee", "free_delivery_above", "min_order",
];
const STRING_FIELDS = [
  "shop_open_time", "shop_close_time", "delivery_areas_note",
  "display_name", "tagline", "display_phone", "display_whatsapp",
  "display_address", "order_alert_whatsapp_phone",
];

// Home-screen merchandising (DVAGO Phase 1): mirrors
// MERCHANDISING_LIMITS / normalizeMerchandising in
// server/src/services/customerAppSettings.js. The server re-validates
// and strips HTML on save; these helpers only shape form state.
export const CUSTOMER_APP_MAX_BANNERS = 5;
export const CUSTOMER_APP_MAX_CATEGORY_ORDER = 50;

export function emptyMerchandisingBanner() {
  return { title: "", subtitle: "", percent_off: "", category: "", active: true };
}

export function emptyMerchandising() {
  return {
    banners: [], promise_text: "", category_order: [],
    google_review_url: "", pharmacist_hours: "",
  };
}

// API merchandising -> form state (percent_off/category become "" for
// empty inputs). Tolerant: missing/garbage data = safe empty defaults,
// unknown banner keys dropped.
export function parseMerchandising(data) {
  const d = data && typeof data === "object" && !Array.isArray(data) ? data : {};
  const banners = (Array.isArray(d.banners) ? d.banners : [])
    .filter((b) => b && typeof b === "object")
    .slice(0, CUSTOMER_APP_MAX_BANNERS)
    .map((b) => ({
      title: typeof b.title === "string" ? b.title : "",
      subtitle: typeof b.subtitle === "string" ? b.subtitle : "",
      percent_off: b.percent_off === null || b.percent_off === undefined
        || b.percent_off === "" || !Number.isFinite(Number(b.percent_off))
        ? "" : Number(b.percent_off),
      category: typeof b.category === "string" ? b.category : "",
      active: b.active === undefined ? true : Boolean(b.active),
    }));
  const seen = new Set();
  const categoryOrder = [];
  for (const entry of Array.isArray(d.category_order) ? d.category_order : []) {
    if (typeof entry !== "string") continue;
    const name = entry.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    categoryOrder.push(name);
    if (categoryOrder.length >= CUSTOMER_APP_MAX_CATEGORY_ORDER) break;
  }
  return {
    banners,
    promise_text: typeof d.promise_text === "string" ? d.promise_text : "",
    category_order: categoryOrder,
    google_review_url: typeof d.google_review_url === "string"
      ? d.google_review_url : "",
    pharmacist_hours: typeof d.pharmacist_hours === "string"
      ? d.pharmacist_hours : "",
  };
}

// Form merchandising -> PUT body shape (blank percent/category = null).
export function buildMerchandisingPayload(merchandising) {
  const m = parseMerchandising(merchandising);
  return {
    banners: m.banners.map((b) => ({
      title: b.title.trim(),
      subtitle: b.subtitle.trim(),
      percent_off: b.percent_off === "" ? null : Number(b.percent_off),
      category: b.category.trim() ? b.category.trim() : null,
      active: Boolean(b.active),
    })),
    promise_text: m.promise_text.trim(),
    category_order: [...m.category_order],
    google_review_url: m.google_review_url.trim(),
    pharmacist_hours: m.pharmacist_hours.trim(),
  };
}

// Move one list item up (-1) / down (+1); out-of-range = unchanged copy.
export function moveListItem(list, index, direction) {
  const out = Array.isArray(list) ? [...list] : [];
  const target = index + direction;
  if (index < 0 || index >= out.length || target < 0 || target >= out.length) {
    return out;
  }
  [out[index], out[target]] = [out[target], out[index]];
  return out;
}

export const CUSTOMER_APP_DEFAULTS = {
  ordering_enabled: false,
  // No hardcoded delivery fee / free-delivery threshold / minimum
  // order defaults: those values come only from the settings API
  // (edited in Online Orders -> App Content). Until the API answers
  // they stay undefined and the fields show blank rather than
  // inventing a charge the shop never set.
  pickup_enabled: true,
  delivery_enabled: true,
  shop_open_time: "08:00",
  shop_close_time: "23:00",
  accept_orders_24_7: true,
  keep_shop_pc_on_24_7: true,
  order_alert_whatsapp_enabled: true,
  order_alert_whatsapp_phone: "",
  safety_buffer: 0,
  include_not_available: true,
  hide_no_price: true,
  stale_pause_hours: 12,
  prescription_retention_days: 365,
  per_phone_daily_cap: 5,
  high_value_confirm_threshold: 10000,
  delivery_areas_note: "",
  display_name: "",
  tagline: "",
  display_phone: "",
  display_whatsapp: "",
  display_address: "",
  show_license_number: true,
  merchandising: emptyMerchandising(),
};

// API settings (bools 0/1, nullable strings) -> form state.
export function parseCustomerAppSettings(data) {
  const d = data && typeof data === "object" ? data : {};
  const out = { ...CUSTOMER_APP_DEFAULTS };
  for (const f of BOOL_FIELDS) {
    if (d[f] !== undefined && d[f] !== null) out[f] = Boolean(Number(d[f]));
  }
  for (const f of NUMBER_FIELDS) {
    if (d[f] !== undefined && d[f] !== null && Number.isFinite(Number(d[f]))) {
      out[f] = Number(d[f]);
    }
  }
  for (const f of STRING_FIELDS) {
    if (d[f] !== undefined && d[f] !== null) out[f] = String(d[f]);
  }
  out.merchandising = parseMerchandising(d.merchandising);
  out.effective = d.effective && typeof d.effective === "object" ? d.effective : {};
  out.last_published_at = d.last_published_at || null;
  out.last_published_version = d.last_published_version || null;
  out.last_published_count = Number(d.last_published_count) || 0;
  return out;
}

// Form state -> PUT /api/customer-app/settings body for the Settings tab
// (true settings only). Numbers stay numbers (empty string passes
// through so the API 422 is shown plainly instead of silently coercing
// to 0); blank branding strings become null = fall back to the Business
// Profile values. Merchandising and the delivery charges are
// deliberately EXCLUDED: both live on the Online Orders page (App
// Content tab) and save alone (server partial-patch), so a stale
// Settings form can never overwrite banners/promise/category order or
// delivery charges edited there.
export function buildCustomerAppSettingsPayload(form) {
  const f = form || {};
  const out = {};
  for (const field of BOOL_FIELDS) out[field] = f[field] ? 1 : 0;
  for (const field of NUMBER_FIELDS) {
    if (DELIVERY_SETTING_FIELDS.includes(field)) continue;
    out[field] = f[field] === "" || f[field] === null || f[field] === undefined
      ? ""
      : Number(f[field]);
  }
  for (const field of STRING_FIELDS) {
    const v = typeof f[field] === "string" ? f[field].trim() : f[field];
    if (field === "shop_open_time" || field === "shop_close_time") {
      out[field] = v || "";
    } else {
      out[field] = v ? v : null;
    }
  }
  return out;
}

// Flatten an axios error into plain messages: 422 field errors first,
// then the API message. Never returns an empty list.
export function apiErrorMessages(err, fallback = "Something went wrong. Please try again.") {
  const data = err?.response?.data;
  const messages = [];
  if (data?.errors && typeof data.errors === "object") {
    for (const list of Object.values(data.errors)) {
      if (Array.isArray(list)) messages.push(...list.map(String));
      else if (list) messages.push(String(list));
    }
  }
  if (!messages.length && data?.message) messages.push(String(data.message));
  if (!messages.length) messages.push(fallback);
  return messages;
}

export const CHANNEL_META = {
  customer_app: {
    label: "Customer App",
    kind: "Retail",
    badgeClass: "border-[#064E3B]/40 bg-[#064E3B]/10 text-[#064E3B] dark:text-emerald-300",
  },
  booker: {
    label: "Booker",
    kind: "Wholesale",
    badgeClass: "border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300",
  },
};

export function channelMeta(channel) {
  return CHANNEL_META[channel] || CHANNEL_META.booker;
}

export const FLAG_LABELS = {
  first_order: "First order",
  high_value: "High value",
  rx: "Prescription-photo order",
  narcotic_prescription_hold: "HELD — narcotic, prescription not accepted",
  narcotic_prescription_attached: "Narcotic — prescription attached",
  prescription_pending_review: "Prescription awaiting review",
  prescription_rejected: "Prescription rejected",
  prescription_reference_only: "Prescription reference only (no file)",
  confirm_call_required: "Confirm call required",
  possible_duplicate: "Possible duplicate",
  refused_cod_history: "Refused COD before",
  deal_applied: "Deal applied",
  coupon_applied: "Coupon applied",
};

// A held order (narcotic without a prescription) can be reviewed,
// rejected or cancelled — never accepted, packed or delivered.
export function isPrescriptionHold(order) {
  return Boolean(order?.prescription_hold)
    || (order?.flags || []).includes("narcotic_prescription_hold");
}

export function flagLabel(flag) {
  return FLAG_LABELS[flag] || String(flag || "").replace(/_/g, " ");
}

// Desk lifecycle mirrors server TRANSITIONS in
// routes/customerAppOrders.js. `ready` for pickup is the invoiced stage
// (convert-to-invoice), then delivered at collection — no dispatch.
export const CUSTOMER_ORDER_ACTIONS = {
  received: ["under_review", "accepted", "rejected", "cancelled"],
  under_review: ["accepted", "rejected", "cancelled"],
  accepted: ["packing", "cancelled"],
  packing: ["cancelled"],
  invoiced: ["dispatched", "delivered"],
  dispatched: ["delivered"],
  delivered: [],
  rejected: [],
  cancelled: [],
};

export function allowedOrderActions(status, fulfilment, prescriptionHold = false) {
  const actions = CUSTOMER_ORDER_ACTIONS[status] || [];
  return actions.filter((a) => {
    if (fulfilment === "pickup" && a === "dispatched") return false;
    if (prescriptionHold
      && ["accepted", "packing", "dispatched", "delivered"].includes(a)) return false;
    return true;
  });
}

export const ACTION_LABELS = {
  under_review: "Mark Under Review",
  accepted: "Accept Order",
  rejected: "Reject",
  packing: "Mark Packing",
  dispatched: "Mark Dispatched",
  delivered: "Mark Delivered",
  cancelled: "Cancel Order",
};

// Malik 2026-12-18 stage names, same words on desk and phone:
// Received -> Invoice generated / Packed -> Dispatched -> Delivered.
export const STATUS_LABELS = {
  received: "Received",
  under_review: "Under Review",
  accepted: "Accepted",
  packing: "Packing",
  invoiced: "Invoice Generated / Packed",
  dispatched: "Dispatched",
  delivered: "Delivered",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

export function statusLabel(status) {
  return STATUS_LABELS[status]
    || String(status || "").replace(/_/g, " ");
}

export const PRE_INVOICE_STATUSES = ["received", "under_review", "accepted", "packing"];

// Timeline steps for the order page (and mirrored on mobile).
// Pickup orders skip Dispatched: packed -> collected (Delivered).
export function orderTimeline(order) {
  const pickup = order?.fulfilment === "pickup";
  const steps = [
    { id: "received", label: "Received", at: order?.received_at || order?.created_at || null },
    {
      id: "invoiced",
      label: pickup ? "Invoice Generated / Ready for Pickup" : "Invoice Generated / Packed",
      at: order?.invoiced_at || null,
    },
    ...(pickup ? [] : [{
      id: "dispatched", label: "Dispatched", at: order?.dispatched_at || null,
    }]),
    {
      id: "delivered",
      label: pickup ? "Collected" : "Delivered",
      at: order?.delivered_at || order?.customer_received_at || null,
    },
  ];
  const status = order?.status || "received";
  const terminalBad = ["rejected", "cancelled"].includes(status);
  // accepted/packing sit between Received and Invoiced.
  const stageIndex = {
    received: 0, under_review: 0, accepted: 0, packing: 0,
    invoiced: 1,
    dispatched: pickup ? 1 : 2,
    delivered: steps.length - 1,
  }[status] ?? 0;
  return steps.map((step, i) => ({
    ...step,
    state: terminalBad
      ? (i === 0 ? "done" : "upcoming")
      : i < stageIndex ? "done" : i === stageIndex ? "current" : "upcoming",
  }));
}

// Line quantity/price in UNITS, sale-invoice clarity: a pack line of
// 5 packs x 30 shows 150 units at the per-unit price.
export function lineUnits(line) {
  const packSize = Math.max(1, Number(line?.pack_size) || 1);
  const effectiveQty = line?.line_state === "unavailable"
    ? 0
    : line?.line_state === "reduced" && line?.confirmed_qty !== null
      && line?.confirmed_qty !== undefined
      ? Number(line.confirmed_qty)
      : Number(line?.qty) || 0;
  const units = line?.sell_kind === "pack" ? effectiveQty * packSize : effectiveQty;
  const unitPrice = line?.sell_kind === "pack"
    ? (Number(line?.price) || 0) / packSize
    : Number(line?.price) || 0;
  return {
    units,
    unitPrice,
    subtotal: Math.round(units * unitPrice * 100) / 100,
    packNote: line?.sell_kind === "pack"
      ? `${effectiveQty} pack${effectiveQty === 1 ? "" : "s"} × ${packSize}`
      : null,
  };
}

// Endpoint suffix per transition (routes/customerAppOrders.js).
export const ACTION_ENDPOINTS = {
  under_review: "under-review",
  accepted: "accept",
  rejected: "reject",
  packing: "packing",
  dispatched: "dispatched",
  delivered: "delivered",
  cancelled: "cancel",
};

export function fulfilmentLabel(order) {
  if (!order) return "—";
  return order.fulfilment === "pickup" ? "Pickup" : "Delivery";
}

export function paymentLabel(order) {
  if (!order) return "—";
  if (order.payment_method === "cod") return "Cash on delivery";
  if (order.payment_method === "pay_at_pickup") return "Pay at pickup";
  return order.payment_method || "—";
}

// A line needs desk attention when the price the customer saw differs
// from the price that will be charged, or the current retail price has
// moved since the order was placed.
export function linePriceWarning(line) {
  if (!line || line.is_free) return null;
  const seenDiff = line.price_seen_diff === null || line.price_seen_diff === undefined
    ? 0 : Number(line.price_seen_diff);
  const currentDiff = line.price_diff === null || line.price_diff === undefined
    ? 0 : Number(line.price_diff);
  if (Math.abs(seenDiff) > 0.005) return "seen";
  if (Math.abs(currentDiff) > 0.005) return "current";
  return null;
}

// Delivery charges -> PUT /api/customer-app/settings body (App Content
// tab, Delivery charges section). Only the three delivery fields are
// sent (server partial-patch), so saving charges can never overwrite
// merchandising or true settings. Blank stays blank so the API 422 is
// shown plainly instead of silently coercing a charge to 0.
export function buildDeliverySettingsPayload(form) {
  const f = form || {};
  const out = {};
  for (const field of DELIVERY_SETTING_FIELDS) {
    out[field] = f[field] === "" || f[field] === null || f[field] === undefined
      ? ""
      : Number(f[field]);
  }
  return out;
}

// Settings API row -> Delivery charges form state (blank when the API
// has no value yet — never a hardcoded charge).
export function parseDeliverySettings(data) {
  const d = data && typeof data === "object" ? data : {};
  const out = {};
  for (const field of DELIVERY_SETTING_FIELDS) {
    out[field] = d[field] === null || d[field] === undefined
      || !Number.isFinite(Number(d[field]))
      ? "" : Number(d[field]);
  }
  return out;
}

// Order money for the desk: once invoiced, the invoice is the truth —
// invoice_total (after any invoice discount_amount) is what the
// customer pays, not the pre-invoice confirmed_total estimate. Before
// invoicing (or if the API sends no invoice_total) fall back to
// confirmed_total and show no invoice discount.
export function orderTotals(order) {
  const invoiceTotal = order?.invoice_total;
  const invoiced = invoiceTotal !== null && invoiceTotal !== undefined
    && invoiceTotal !== "" && Number.isFinite(Number(invoiceTotal));
  const discount = Number(order?.discount_amount);
  return {
    invoiced,
    invoiceTotal: invoiced ? Number(invoiceTotal) : null,
    discountAmount: invoiced && Number.isFinite(discount) && discount > 0
      ? discount : 0,
    displayTotal: invoiced ? Number(invoiceTotal) : order?.confirmed_total,
  };
}
