// resources/js/utils/zakat.js
// Zakat snapshot (2026-12-14): pure helpers shared by Settings and the
// zakat report. Maths mirrors server/src/services/zakat.js exactly
// (silver nisab 52.5 tola, gold 7.5 tola, 2.5% lunar / 2.577% solar,
// below nisab = 0, exact boundary is due). The server is authoritative;
// these previews only label the settings screen.

export const VALUATION_BASES = [
  { value: "retail", label: "Retail selling price (mainstream)" },
  { value: "wholesale", label: "Wholesale / bulk value" },
  { value: "cost", label: "Cost / book value" },
];
export const NISAB_BASES = [
  { value: "silver", label: "Silver — 52.5 tola (cash & trade goods)" },
  { value: "gold", label: "Gold — 7.5 tola" },
];
export const LIABILITIES_MODES = [
  { value: "due_12m", label: "Deduct debts due within 12 months" },
  { value: "due_now", label: "Deduct only debts due now" },
  { value: "none", label: "Deduct no liabilities" },
];
export const ANNIVERSARY_TYPES = [
  { value: "hijri", label: "Hijri anniversary (2.5%)" },
  { value: "ramadan", label: "1 Ramadan (2.5%)" },
  { value: "gregorian", label: "Gregorian / solar year (2.577%)" },
];
export const SILVER_NISAB_TOLA = 52.5;
export const GOLD_NISAB_TOLA = 7.5;

export const ZAKAT_DEFAULTS = {
  enabled: false,
  valuationBasis: "retail",
  nisabBasis: "silver",
  silverPricePerTola: 0,
  goldPricePerTola: 0,
  metalPriceDate: "",
  metalPriceSource: "",
  doubtfulPercent: 0,
  liabilitiesMode: "due_12m",
  includeAdvanceTax: false,
  anniversaryType: "hijri",
  anniversaryDate: "",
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
const pick = (v, allowed, dflt) => {
  const s = String(v ?? "").trim().toLowerCase();
  return allowed.includes(s) ? s : dflt;
};

export function parseZakatSettings(source) {
  const s = source && typeof source === "object" ? source : {};
  return {
    enabled: toBool(s.zakat_enabled ?? s.enabled, false),
    valuationBasis: pick(s.zakat_valuation_basis ?? s.valuationBasis,
      VALUATION_BASES.map((o) => o.value), "retail"),
    nisabBasis: pick(s.zakat_nisab_basis ?? s.nisabBasis,
      NISAB_BASES.map((o) => o.value), "silver"),
    silverPricePerTola: Math.max(0, toNum(s.zakat_silver_price_per_tola ?? s.silverPricePerTola, 0)),
    goldPricePerTola: Math.max(0, toNum(s.zakat_gold_price_per_tola ?? s.goldPricePerTola, 0)),
    metalPriceDate: s.zakat_metal_price_date ?? s.metalPriceDate ?? "",
    metalPriceSource: s.zakat_metal_price_source ?? s.metalPriceSource ?? "",
    doubtfulPercent: Math.min(100, Math.max(0,
      toNum(s.zakat_doubtful_percent ?? s.doubtfulPercent, 0))),
    liabilitiesMode: pick(s.zakat_liabilities_mode ?? s.liabilitiesMode,
      LIABILITIES_MODES.map((o) => o.value), "due_12m"),
    includeAdvanceTax: toBool(s.zakat_include_advance_tax ?? s.includeAdvanceTax, false),
    anniversaryType: pick(s.zakat_anniversary_type ?? s.anniversaryType,
      ANNIVERSARY_TYPES.map((o) => o.value), "hijri"),
    anniversaryDate: s.zakat_anniversary_date ?? s.anniversaryDate ?? "",
  };
}

export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function nisabAmount(settings) {
  return settings.nisabBasis === "gold"
    ? r2(GOLD_NISAB_TOLA * (Number(settings.goldPricePerTola) || 0))
    : r2(SILVER_NISAB_TOLA * (Number(settings.silverPricePerTola) || 0));
}

export function rateForAnniversary(type) {
  return type === "gregorian" ? 2.577 : 2.5;
}

// Preview of the final maths for a given base (server stays authoritative).
export function previewZakatDue({ base, settings }) {
  const nisab = nisabAmount(settings);
  const rate = rateForAnniversary(settings.anniversaryType);
  const met = nisab > 0 && r2(base) >= nisab;
  return { nisab, rate, nisabMet: met, due: met ? r2(r2(base) * rate / 100) : 0 };
}
