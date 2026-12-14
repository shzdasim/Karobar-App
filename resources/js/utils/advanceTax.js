// resources/js/utils/advanceTax.js
// Advance income tax u/s 236H (2026-12-14): pure helpers shared by
// Settings, the wholesale sale form, the purchase form, customer /
// supplier ATL fields and the advance-tax report. Maths mirrors
// server/src/services/advanceTax.js exactly (goods base after
// discounts, excluding GST; unknown ATL = non-ATL rate).

export const ATL_STATUSES = [
  { value: "unknown", label: "Unknown (charged at non-ATL rate)" },
  { value: "atl", label: "On ATL (filer)" },
  { value: "non_atl", label: "Not on ATL (non-filer)" },
  { value: "exempt", label: "Exempt (certificate / government)" },
];

export const ATL_LABELS = {
  atl: "ATL",
  non_atl: "Non-ATL",
  unknown: "ATL unknown",
  exempt: "Exempt",
};

export const ADVANCE_TAX_DEFAULTS = {
  enabled: false,
  shopAtl: false,
  atlRate: 0.5,
  nonAtlRate: 2.5,
  wholesaleMode: "charge",
  purchaseRecord: true,
};

const toBool = (v, fallback = false) => {
  if (v === undefined || v === null || v === "") return fallback;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return ["1", "true", "yes", "on"].includes(String(v).trim().toLowerCase());
};

const toNum = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export function parseAdvanceTaxSettings(source) {
  const s = source && typeof source === "object" ? source : {};
  return {
    enabled: toBool(s.advance_tax_enabled ?? s.enabled, false),
    shopAtl: toBool(s.advance_tax_shop_atl ?? s.shopAtl, false),
    atlRate: toNum(s.advance_tax_atl_rate ?? s.atlRate, 0.5),
    nonAtlRate: toNum(s.advance_tax_non_atl_rate ?? s.nonAtlRate, 2.5),
    wholesaleMode: ["charge", "absorb"].includes(
      String(s.advance_tax_wholesale_mode ?? s.wholesaleMode ?? "charge").toLowerCase()
    )
      ? String(s.advance_tax_wholesale_mode ?? s.wholesaleMode ?? "charge").toLowerCase()
      : "charge",
    purchaseRecord: toBool(s.advance_tax_purchase_record ?? s.purchaseRecord, true),
  };
}

export function normalizeAtlStatus(v) {
  const s = String(v || "unknown").trim().toLowerCase();
  return ["atl", "non_atl", "unknown", "exempt"].includes(s) ? s : "unknown";
}

export function rateForAtl(settings, atlStatus) {
  const status = normalizeAtlStatus(atlStatus);
  if (status === "exempt") return 0;
  return status === "atl" ? settings.atlRate : settings.nonAtlRate;
}

export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Wholesale preview: returns { rate, amount, mode, atlStatus, unknownAtl }
// or null when no advance tax applies (disabled / exempt / none).
export function previewSaleAdvanceTax({ settings, customer, baseAmount, requestedMode }) {
  if (!settings?.enabled) return null;
  const mode = ["charge", "absorb", "none"].includes(
    String(requestedMode || settings.wholesaleMode || "charge").toLowerCase()
  )
    ? String(requestedMode || settings.wholesaleMode).toLowerCase()
    : "charge";
  if (mode === "none") return { rate: 0, amount: 0, mode, atlStatus: normalizeAtlStatus(customer?.atl_status), unknownAtl: false };
  const atlStatus = normalizeAtlStatus(customer?.atl_status);
  const rate = rateForAtl(settings, atlStatus);
  const amount = r2(Math.max(0, Number(baseAmount) || 0) * rate / 100);
  if (!(amount > 0)) return null;
  return { rate, amount, mode, atlStatus, unknownAtl: atlStatus === "unknown" };
}

// Purchase preview: explicit supplier amount wins; otherwise shop ATL rate.
export function previewPurchaseAdvanceTax({ settings, supplier, baseAmount, clientAmount }) {
  if (!settings?.enabled || !settings.purchaseRecord) return null;
  if (clientAmount !== undefined && clientAmount !== null && clientAmount !== "") {
    const amount = r2(Number(clientAmount));
    if (!(amount > 0)) return null;
    const base = Math.max(0, Number(baseAmount) || 0);
    return { rate: base > 0 ? r2(amount / base * 100) : 0, amount, explicit: true };
  }
  if (normalizeAtlStatus(supplier?.atl_status) === "exempt") return null;
  const rate = settings.shopAtl ? settings.atlRate : settings.nonAtlRate;
  const amount = r2(Math.max(0, Number(baseAmount) || 0) * rate / 100);
  if (!(amount > 0)) return null;
  return { rate, amount, explicit: false };
}
