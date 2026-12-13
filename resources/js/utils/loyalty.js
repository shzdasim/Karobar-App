// resources/js/utils/loyalty.js
// Loyalty points: pure helpers shared by Settings, the sale forms / POS,
// the customer page and the loyalty report. No React, no fetching — the
// maths lives here so it can be unit-tested (tests/Frontend/loyalty.test.mjs)
// and every screen clamps redemption the same way the server contract says:
//
//   Settings (GET/POST /api/settings, mirrored on GET /api/sale-system):
//     loyalty_enabled, loyalty_earn_rs_per_point, loyalty_point_value,
//     loyalty_expiry_months, loyalty_min_redeem_points,
//     loyalty_max_redeem_percent, loyalty_exclude_controlled,
//     loyalty_excluded_category_ids (JSON array), loyalty_whatsapp_template
//   Sale payload: loyalty_redeem_points (integer points).
//     total_receive stays MONEY actually received — the redeem value is
//     never counted as cash; it only reduces the amount still due.
//   Sale response: loyalty { earned, redeemed, redeem_amount, balance }

export const DEFAULT_LOYALTY_WHATSAPP_TEMPLATE =
  "Assalam-o-Alaikum {name}, you have {balance} loyalty points (worth Rs. {value}) at {shop}. Visit us to redeem them on your next purchase!";

export const LOYALTY_DEFAULTS = {
  enabled: false,
  earnRsPerPoint: 100,
  pointValue: 1,
  expiryMonths: 12,
  minRedeemPoints: 100,
  maxRedeemPercent: 50,
  excludeControlled: true,
  excludedCategoryIds: [],
  whatsappTemplate: DEFAULT_LOYALTY_WHATSAPP_TEMPLATE,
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

export function parseExcludedCategoryIds(raw) {
  let list = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      list = raw.split(",");
    }
  }
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0))];
}

/**
 * Normalize loyalty settings from any API shape: the flat loyalty_* fields
 * (settings / sale-system responses), a nested `loyalty` object with either
 * loyalty_* or camelCase keys, or an already-normalized object.
 */
export function parseLoyaltySettings(source) {
  const s = source && typeof source === "object" ? source : {};
  const nested =
    s.loyalty && typeof s.loyalty === "object" && !Array.isArray(s.loyalty)
      ? s.loyalty
      : {};
  const pick = (...keys) => {
    for (const k of keys) {
      if (s[k] !== undefined && s[k] !== null) return s[k];
      if (nested[k] !== undefined && nested[k] !== null) return nested[k];
    }
    return undefined;
  };
  const d = LOYALTY_DEFAULTS;
  return {
    enabled: toBool(pick("loyalty_enabled", "enabled"), d.enabled),
    earnRsPerPoint: Math.max(0, toNum(pick("loyalty_earn_rs_per_point", "earnRsPerPoint", "earn_rs_per_point"), d.earnRsPerPoint)),
    pointValue: Math.max(0, toNum(pick("loyalty_point_value", "pointValue", "point_value"), d.pointValue)),
    expiryMonths: Math.max(0, Math.floor(toNum(pick("loyalty_expiry_months", "expiryMonths", "expiry_months"), d.expiryMonths))),
    minRedeemPoints: Math.max(0, Math.floor(toNum(pick("loyalty_min_redeem_points", "minRedeemPoints", "min_redeem_points"), d.minRedeemPoints))),
    maxRedeemPercent: Math.min(100, Math.max(0, toNum(pick("loyalty_max_redeem_percent", "maxRedeemPercent", "max_redeem_percent"), d.maxRedeemPercent))),
    excludeControlled: toBool(pick("loyalty_exclude_controlled", "excludeControlled", "exclude_controlled"), d.excludeControlled),
    excludedCategoryIds: parseExcludedCategoryIds(
      pick("loyalty_excluded_category_ids", "excludedCategoryIds", "excluded_category_ids")
    ),
    whatsappTemplate:
      pick("loyalty_whatsapp_template", "whatsappTemplate", "whatsapp_template") ??
      d.whatsappTemplate,
  };
}

/** Rupees a given number of points is worth (2dp, never negative). */
export function loyaltyRedeemValue(points, settings) {
  const cfg = settings?.pointValue !== undefined ? settings : parseLoyaltySettings(settings);
  const pts = Math.max(0, Math.floor(Number(points) || 0));
  return Math.round(pts * cfg.pointValue * 100) / 100;
}

/**
 * Most points redeemable on a bill: capped by the customer's balance
 * (when known), by loyalty_max_redeem_percent of the bill, and by the
 * bill itself. Returns 0 when that cap is below the minimum redeem —
 * redeeming less than the minimum is not allowed at all.
 */
export function loyaltyMaxRedeemPoints({ balance, billTotal, settings } = {}) {
  const cfg = settings?.pointValue !== undefined ? settings : parseLoyaltySettings(settings);
  if (!cfg.enabled || cfg.pointValue <= 0) return 0;
  const bill = Math.max(0, Number(billTotal) || 0);
  if (bill <= 0) return 0;
  const percentCapRs = (bill * cfg.maxRedeemPercent) / 100;
  let cap = Math.floor(Math.min(bill, percentCapRs) / cfg.pointValue);
  if (balance !== undefined && balance !== null && Number.isFinite(Number(balance))) {
    cap = Math.min(cap, Math.max(0, Math.floor(Number(balance))));
  }
  if (cap < cfg.minRedeemPoints) return 0;
  return cap;
}

/**
 * The points that will actually be sent: whole points, 0 when disabled /
 * below the minimum / no bill, otherwise clamped to the redeemable max.
 */
export function effectiveLoyaltyRedeemPoints(points, { balance, billTotal, settings } = {}) {
  const cfg = settings?.pointValue !== undefined ? settings : parseLoyaltySettings(settings);
  const pts = Math.max(0, Math.floor(Number(points) || 0));
  if (!cfg.enabled || pts <= 0 || pts < cfg.minRedeemPoints) return 0;
  return Math.min(pts, loyaltyMaxRedeemPoints({ balance, billTotal, settings: cfg }));
}

/** Estimated points a bill earns (exclusions are the server's call). */
export function estimatedLoyaltyEarn(billTotal, settings) {
  const cfg = settings?.earnRsPerPoint !== undefined ? settings : parseLoyaltySettings(settings);
  if (!cfg.enabled || cfg.earnRsPerPoint <= 0) return 0;
  return Math.floor(Math.max(0, Number(billTotal) || 0) / cfg.earnRsPerPoint);
}

export function isWalkInCustomerName(name) {
  return /walk[\s\-_]*in/i.test(String(name || ""));
}

/** Fill {name} {balance} {points} {value} {earned} {redeemed} {shop}. */
export function fillLoyaltyTemplate(template, vars = {}) {
  const text = String(template || "").trim() || DEFAULT_LOYALTY_WHATSAPP_TEMPLATE;
  const fmt = (v) =>
    v === undefined || v === null
      ? ""
      : Number.isFinite(Number(v)) && String(v).trim() !== ""
        ? Number(v).toLocaleString(undefined, { maximumFractionDigits: 2 })
        : String(v);
  const map = {
    name: vars.name ?? "",
    customer: vars.name ?? "",
    customer_name: vars.name ?? "",
    balance: fmt(vars.balance),
    points_balance: fmt(vars.balance),
    points: fmt(vars.balance ?? vars.points),
    value: fmt(vars.value),
    earned: fmt(vars.earned),
    points_earned: fmt(vars.earned),
    redeemed: fmt(vars.redeemed),
    shop: vars.shop ?? "",
    store: vars.shop ?? "",
    store_name: vars.shop ?? "",
  };
  return text.replace(/\{(\w+)\}/g, (m, key) =>
    Object.prototype.hasOwnProperty.call(map, key) ? map[key] : m
  );
}

/** Normalize a phone for wa.me (mirrors ShareDocumentModal's helper). */
export function normalizeWhatsAppPhone(rawPhone, defaultCountryCode = "92") {
  if (!rawPhone) return "";
  let digits = String(rawPhone).replace(/\D+/g, "");
  if (!digits) return "";
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("03")) {
    return defaultCountryCode + digits.slice(1);
  }
  if (digits.length === 10 && digits.startsWith("3")) {
    return defaultCountryCode + digits;
  }
  if (digits.startsWith("0") && digits.length >= 10 && digits.length <= 11) {
    return defaultCountryCode + digits.slice(1);
  }
  return digits;
}

/** Staff-send WhatsApp link (opens WhatsApp with the message prefilled). */
export function loyaltyWhatsAppLink(phone, message) {
  const digits = normalizeWhatsAppPhone(phone);
  if (!digits) return null;
  return `https://wa.me/${digits}?text=${encodeURIComponent(String(message || "").trim())}`;
}
