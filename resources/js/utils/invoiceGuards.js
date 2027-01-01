// Shared frontend guards (2027-01-01 bug sweep): below-cost is a
// warning, never a block; pure-credit sales carry the "credit"
// method label (no money moved, so not "cash"); Walk-In identity and
// the last distribution customer/town/salesman are remembered on
// this computer; a closed drawer warns, it never blocks the counter.
// Pure helpers — storage is injectable for tests.

const num = (v) => (v === "" || v === null || v === undefined ? 0 : Number(v) || 0);

export const isWalkInName = (name) => /walk[\s\-_]*in/i.test(String(name || "").trim());

// Rows priced below cost. `costOf(item, index)` returns the unit
// cost (avg price) or 0 when unknown — unknown cost never warns.
// Effective price honours the row discount %.
export function belowCostRows(items, costOf) {
  const out = [];
  (items || []).forEach((it, i) => {
    if (!it?.product_id) return;
    const cost = num(typeof costOf === "function" ? costOf(it, i) : it.avg_price);
    if (!(cost > 0)) return;
    const price = num(it.price ?? it.unit_sale_price);
    if (!(price > 0)) return;
    const eff = price * (1 - num(it.item_discount_percentage) / 100);
    if (eff < cost - 0.004) {
      out.push({
        index: i,
        name: it.product_name || it.product?.name || `Row ${i + 1}`,
        price: Math.round(eff * 100) / 100,
        cost: Math.round(cost * 100) / 100,
      });
    }
  });
  return out;
}

export function belowCostWarningText(rows) {
  if (!rows?.length) return "";
  const lines = rows.map(
    (r) => `Row ${r.index + 1}: "${r.name}" at Rs. ${r.price.toFixed(2)} is below cost Rs. ${r.cost.toFixed(2)}.`
  );
  return `Warning — selling below cost:\n${lines.join("\n")}\n\nSave anyway?`;
}

// Purchase margin <= 0 rows (sale price at/below landed cost).
export function nonPositiveMarginRows(items) {
  const out = [];
  (items || []).forEach((it, i) => {
    if (!it?.product_id) return;
    const m = Number(it.margin);
    if (!Number.isFinite(m) || m <= 0) {
      out.push({ index: i, name: it.product_name || it.product?.name || `Row ${i + 1}`, margin: m });
    }
  });
  return out;
}

export const PAYMENT_METHOD_LABELS = {
  cash: "Cash",
  bank_transfer: "Bank Transfer",
  card: "Card / POS",
  mobile_wallet: "Mobile Wallet",
  cheque: "Cheque",
  credit: "Credit (Udhar)",
  other: "Other",
};
export const paymentMethodLabel = (method) =>
  PAYMENT_METHOD_LABELS[String(method || "").toLowerCase()] || method || "Cash";

// Pure credit (nothing received): method is "credit", never the
// stale "cash" default. Money received keeps its real method.
export function effectivePaymentMethod({ invoiceType, totalReceive, method } = {}) {
  if (invoiceType === "credit" && num(totalReceive) <= 0.004) return "credit";
  const m = String(method || "cash").toLowerCase();
  return m === "credit" ? "cash" : m;
}

// ---- remembered identity (localStorage, fail-soft) ----
const store = (storage) => {
  if (storage) return storage;
  try { return typeof localStorage !== "undefined" ? localStorage : null; } catch { return null; }
};
function readJson(key, storage) {
  try {
    const raw = store(storage)?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}
function writeJson(key, value, storage) {
  try { store(storage)?.setItem(key, JSON.stringify(value)); } catch { /* quota */ }
}

export const WALK_IN_KEY = "karobar_walk_in_customer";
export function rememberWalkIn(customer, storage) {
  if (customer?.id && isWalkInName(customer.name)) {
    writeJson(WALK_IN_KEY, { id: customer.id, name: customer.name }, storage);
  }
}
export function rememberedWalkIn(storage) {
  const w = readJson(WALK_IN_KEY, storage);
  return w?.id && isWalkInName(w.name) ? w : null;
}
// Sticky: the Walk-In row stays in the customer list even when a
// search page (first 50) does not include it.
export function withStickyWalkIn(list, storage) {
  const rows = Array.isArray(list) ? list : [];
  const found = rows.find((c) => isWalkInName(c?.name));
  if (found) { rememberWalkIn(found, storage); return rows; }
  const remembered = rememberedWalkIn(storage);
  return remembered ? [remembered, ...rows] : rows;
}

export const DISTRIBUTION_MEMORY_KEY = "karobar_distribution_last";
export function rememberDistributionSelection(sel, storage) {
  if (!sel?.customer_id) return;
  writeJson(DISTRIBUTION_MEMORY_KEY, {
    customer_id: sel.customer_id,
    customer_name: sel.customer_name || "",
    distribution_town_id: sel.distribution_town_id || "",
    distribution_area_id: sel.distribution_area_id || "",
    distribution_salesman_id: sel.distribution_salesman_id || "",
  }, storage);
}
export function rememberedDistributionSelection(storage) {
  const s = readJson(DISTRIBUTION_MEMORY_KEY, storage);
  return s?.customer_id ? s : null;
}

// ---- API list shapes (cheque/samples dropdowns) ----
// Endpoints answer as a bare array, {data:[…]} (paginator), or a
// named key ({accounts:[…]}, {customers:[…]}, …). Accept all.
export function asListFromApi(data, keys = []) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  if (Array.isArray(data.data)) return data.data;
  for (const k of keys) if (Array.isArray(data[k])) return data[k];
  for (const v of Object.values(data)) if (Array.isArray(v)) return v;
  if (data.data && typeof data.data === "object") return asListFromApi(data.data, keys);
  return [];
}

export const dedupeStrings = (list) => [...new Set((list || []).map(String))];

// Excel/Urdu columns: drop duplicate keys and duplicate headings
// (e.g. repeated "Unknown" columns) keeping the first.
export function dedupeColumns(columns) {
  const seenKey = new Set();
  const seenHeading = new Set();
  return (columns || []).filter((c) => {
    const key = String(c?.key ?? "");
    const heading = String(c?.heading ?? c?.label ?? c?.urdu ?? "").trim().toLowerCase();
    if (key && seenKey.has(key)) return false;
    if (heading && seenHeading.has(heading)) return false;
    if (key) seenKey.add(key);
    if (heading) seenHeading.add(heading);
    return true;
  });
}

// Qty display: no float tails (3.3333333333 -> "3.333"), raw text
// the operator is typing ("1.", "1.50") stays untouched.
export function formatQtyDisplay(v) {
  if (v === "" || v === null || v === undefined || v === 0 || v === "0") return "";
  if (typeof v === "string" && /^-?\d*\.?\d{0,3}$/.test(v)) return v;
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return String(Math.round(n * 1000) / 1000);
}

// Closed drawer: warn only when cash actually moves; policy is
// warn-not-block so the counter is never stopped.
export function shouldWarnDrawerClosed({ isOpen, method, amount } = {}) {
  return isOpen === false && String(method || "cash").toLowerCase() === "cash" && num(amount) > 0.004;
}
export const DRAWER_CLOSED_WARNING =
  "Cash drawer is closed. This cash will still be recorded in Cash in Hand.\n\nSave anyway?";

// Sale-price changes on a purchase row vs the product's current
// prices — these are what would overwrite the product on save.
export function salePriceChanges(items, productOf) {
  const out = [];
  (items || []).forEach((it, i) => {
    if (!it?.product_id) return;
    const p = typeof productOf === "function" ? productOf(it, i) : it.product;
    if (!p) return;
    const pairs = [
      ["pack_sale_price", "Sale pack"],
      ["unit_sale_price", "Sale unit"],
      ["whole_sale_pack_price", "Wholesale pack"],
      ["whole_sale_unit_price", "Wholesale unit"],
    ];
    for (const [field, label] of pairs) {
      const next = num(it[field]);
      const prev = num(p[field]);
      if (next > 0 && Math.abs(next - prev) > 0.004) {
        out.push({
          index: i, field, label,
          name: p.name || it.product_name || `Row ${i + 1}`,
          from: prev, to: next,
        });
      }
    }
  });
  return out;
}
