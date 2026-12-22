// Per-item purchase tax (Design 4 — tax zone before Margin).
// One source of truth for the five tax kinds: the invoice-line snapshot
// fields, the product-profile fields they auto-fill from, and the plain
// labels shown to the operator. Rates are % of the line net (goods after
// item discount); amounts are round2(line_net x rate%), never compounded.

export const PURCHASE_TAX_DEFS = [
  { key: "gst", label: "GST", header: "GST%", rateField: "gst_rate", amountField: "gst_amount", profileField: "tax_gst_rate", width: 56 },
  { key: "further", label: "Further", header: "Fur%", rateField: "further_rate", amountField: "further_amount", profileField: "tax_further_rate", width: 54 },
  { key: "adv", label: "Adv Tax", header: "Adv%", rateField: "adv_tax_rate", amountField: "adv_tax_amount", profileField: "tax_adv_rate", width: 54 },
  { key: "fed", label: "FED", header: "FED%", rateField: "fed_rate", amountField: "fed_amount", profileField: "tax_fed_rate", width: 54 },
  { key: "wht", label: "WHT", header: "WHT%", rateField: "wht_rate", amountField: "wht_amount", profileField: "tax_wht_rate", width: 54 },
];

export const PURCHASE_TAX_RATE_FIELDS = PURCHASE_TAX_DEFS.map((d) => d.rateField);

const num = (v) => (v === "" || v === null || v === undefined ? 0 : Number(v) || 0);
export const taxNum = num;
export const round2 = (v) => (Number.isFinite(v) ? Number(v.toFixed(2)) : 0);
export const isClaimable = (v) => v === true || v === 1 || v === "1" || v === "true";

/** Blank tax snapshot for a new row (all zero, GST not claimable). */
export function blankItemTax() {
  return {
    gst_rate: 0, gst_amount: 0, gst_claimable: 0,
    further_rate: 0, further_amount: 0,
    adv_tax_rate: 0, adv_tax_amount: 0,
    fed_rate: 0, fed_amount: 0,
    wht_rate: 0, wht_amount: 0,
  };
}

/** True when the product payload actually carries a tax profile. */
export function productHasTaxProfile(product) {
  if (!product || typeof product !== "object") return false;
  return PURCHASE_TAX_DEFS.some((d) => product[d.profileField] !== undefined && product[d.profileField] !== null)
    || (product.tax_gst_claimable !== undefined && product.tax_gst_claimable !== null);
}

/** Product profile -> invoice-line rates (0 when the product has none). */
export function taxProfileFromProduct(product) {
  const profile = {};
  for (const def of PURCHASE_TAX_DEFS) profile[def.rateField] = num(product?.[def.profileField]);
  profile.gst_claimable = isClaimable(product?.tax_gst_claimable) ? 1 : 0;
  return profile;
}

/** The rates a row is compared against: its snapshot profile when set,
 *  else the product's current profile. */
export function rowTaxProfile(item, product) {
  if (item?._tax_profile) return item._tax_profile;
  return taxProfileFromProduct(product || item?.product);
}

const sameRate = (a, b) => Math.abs(num(a) - num(b)) < 0.0001;

/**
 * Differences between a row's taxes and its product profile.
 * Returns [{ field, label, from, to }] — empty when the row matches.
 */
export function taxProfileDiff(item, product) {
  if (!item?.product_id) return [];
  const profile = rowTaxProfile(item, product);
  const diffs = [];
  for (const def of PURCHASE_TAX_DEFS) {
    if (!sameRate(item[def.rateField], profile[def.rateField])) {
      diffs.push({
        field: def.rateField,
        profileField: def.profileField,
        label: `${def.label} %`,
        from: num(profile[def.rateField]),
        to: num(item[def.rateField]),
      });
    }
  }
  if (isClaimable(item.gst_claimable) !== isClaimable(profile.gst_claimable)) {
    diffs.push({
      field: "gst_claimable",
      profileField: "tax_gst_claimable",
      label: "GST claimable",
      from: isClaimable(profile.gst_claimable) ? "Yes" : "No",
      to: isClaimable(item.gst_claimable) ? "Yes" : "No",
    });
  }
  return diffs;
}

export const isCustomTaxRow = (item, product) => taxProfileDiff(item, product).length > 0;

/** Any per-item tax on the row (rate or amount)? */
export function rowHasItemTax(item) {
  return PURCHASE_TAX_DEFS.some(
    (d) => num(item?.[d.rateField]) > 0 || num(item?.[d.amountField]) > 0,
  );
}

/**
 * Price display: max 2 decimals (24.690476... -> "24.69",
 * 395.0000000006 -> "395.00"). Display only — the stored exact value
 * is untouched until the operator actually edits the field.
 * blankZero keeps pack prices blank at 0 like before.
 */
export function formatPriceDisplay(v, { blankZero = false } = {}) {
  if (v === "" || v === null || v === undefined) return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return "";
  if (blankZero && n === 0) return "";
  return n.toFixed(2);
}

/** Tax % display: trimmed, max 4 decimals (0.5, 18, 1.2857).
 *  Display only — an amount-derived rate keeps full precision inside. */
export function formatTaxRateDisplay(v) {
  if (v === "" || v === null || v === undefined) return "";
  const n = Number(v);
  if (!Number.isFinite(n)) return "";
  return String(Math.round(n * 10000) / 10000);
}

/**
 * Rs amount -> % rate on the row tax base (goods after item + bill
 * discount). Full precision, so round2(base x rate%) reproduces the
 * entered amount to the paisa. Base 0 cannot derive a rate.
 */
export function taxRateFromAmount(amount, base) {
  const a = Number(amount) || 0;
  const b = Number(base) || 0;
  if (!(b > 0)) return 0;
  return (a / b) * 100;
}

export const formatRate = (v) => {
  const n = num(v);
  return Number.isInteger(n) ? String(n) : String(round2(n));
};

/**
 * Sale-invoice taxed chip text from a product profile (or a row carrying
 * profile fields). GST / Further / FED only — Adv and WHT are purchase-side
 * money, not a sale marking. Returns "" when nothing is taxed.
 */
export function taxedChipLabel(source) {
  if (!source || typeof source !== "object") return "";
  const parts = [];
  const gst = num(source.tax_gst_rate ?? source.gst_rate);
  const further = num(source.tax_further_rate ?? source.further_rate);
  const fed = num(source.tax_fed_rate ?? source.fed_rate);
  if (gst > 0) parts.push(`GST ${formatRate(gst)}%`);
  if (further > 0) parts.push(`Further ${formatRate(further)}%`);
  if (fed > 0) parts.push(`FED ${formatRate(fed)}%`);
  return parts.join(" · ");
}

/**
 * Bottom "Adv % all": one invoice-level advance-tax rate applied to
 * every product row at once (e.g. 236H 0.5% on the whole supplier
 * bill). Only adv_tax_rate changes — each row amount is recomputed by
 * recalcFooter and the footer Adv Tax 236H box stays the row sum,
 * added once, never a second charge. Blank rows are untouched.
 * Exception rows stay editable afterwards via the tax zone (F6).
 */
export function applyAdvRateToRows(items, rate, { preserveExceptions = false } = {}) {
  const r = Math.max(0, num(rate));
  return (items || []).map((item) => {
    if (!item?.product_id) return item;
    // Settings/supplier auto-sync preserves deliberate exception rows;
    // an explicit bottom "Adv % all" apply clears them (apply to ALL).
    if (preserveExceptions && item._adv_exception) return item;
    // Invoice rate becomes the row baseline: applying it is not a
    // per-product Custom edit (no remember-profile prompt for every
    // row); an exception edited afterwards differs and shows Custom.
    // Identity-preserving when nothing changes (memoized grid rows).
    if (item.adv_tax_rate === r && !item._adv_exception
      && !item._tax_amount_edited?.adv
      && (r > 0 || !Number(item.adv_tax_amount || 0))
      && (!item._tax_profile || item._tax_profile.adv_tax_rate === r)) return item;
    // Rate is authoritative: clear any amount-edited/stale Adv amount
    // (recalcFooter recomputes it; at 0 it must stay exactly 0).
    const amountEdited = { ...(item._tax_amount_edited || {}) };
    delete amountEdited.adv;
    const next = { ...item, adv_tax_rate: r, adv_tax_amount: 0,
      _adv_exception: false, _tax_amount_edited: amountEdited };
    if (item._tax_profile) {
      next._tax_profile = { ...item._tax_profile, adv_tax_rate: r };
    }
    return next;
  });
}

/**
 * Settings auto advance withholding tax (236H) rate for purchases.
 * The row Adv% and the bottom "Adv % all" are the SAME invoice rate:
 * Settings populates both, editing either syncs the other, and only a
 * deliberately edited row stays an exception. Returns null when the
 * Settings option is off (no auto rate), 0 for an exempt supplier.
 */
export function settingsPurchaseAdvRate(settings, supplier) {
  if (!settings?.enabled || settings.purchaseRecord === false) return null;
  if (String(supplier?.atl_status || "").toLowerCase() === "exempt") return 0;
  return Math.max(0, num(settings.shopAtl ? settings.atlRate : settings.nonAtlRate));
}

/** Mark rows whose Adv% differs from the invoice baseline as exceptions. */
export function markAdvExceptions(items, baselineRate) {
  if (baselineRate === null || baselineRate === undefined) return items || [];
  const baseline = Math.max(0, num(baselineRate));
  return (items || []).map((item) => {
    if (!item?.product_id) return item;
    const exception = !sameRate(item.adv_tax_rate, baseline);
    if (Boolean(item._adv_exception) === exception
      && (!item._tax_profile || item._tax_profile.adv_tax_rate === baseline)) return item;
    const next = { ...item, _adv_exception: exception };
    if (item._tax_profile) {
      next._tax_profile = { ...item._tax_profile, adv_tax_rate: baseline };
    }
    return next;
  });
}

/**
 * Row Adv% edited: keep row and bottom interchangeable.
 * - The only product row, or an edit that makes every row share one
 *   rate: that rate becomes the invoice baseline (bottom syncs).
 * - Otherwise the edited row is an exception and the bottom keeps the
 *   baseline the other rows share (inferred when not yet known).
 */
export function syncAdvAfterRowEdit(items, editedIndex, baselineRate) {
  const rows = (items || []).filter((item) => item?.product_id);
  const edited = items?.[editedIndex];
  if (!edited?.product_id) return { items, baselineRate: baselineRate ?? null };
  const editedRate = Math.max(0, num(edited.adv_tax_rate));
  const allSame = rows.length <= 1
    || rows.every((item) => sameRate(item.adv_tax_rate, editedRate));
  if (allSame) {
    return {
      items: applyAdvRateToRows(items, editedRate),
      baselineRate: editedRate,
    };
  }
  let baseline = baselineRate === null || baselineRate === undefined
    ? null : Math.max(0, num(baselineRate));
  if (baseline === null) {
    const others = rows.filter((item) => item !== edited);
    if (others.length && others.every((item) => sameRate(item.adv_tax_rate, others[0].adv_tax_rate))) {
      baseline = Math.max(0, num(others[0].adv_tax_rate));
    }
  }
  return { items: markAdvExceptions(items, baseline), baselineRate: baseline };
}

/** The single Adv% shared by every product row, or null when rows
 *  differ (exceptions present) or there are no product rows. */
export function commonAdvRate(items) {
  const rows = (items || []).filter((item) => item?.product_id);
  if (!rows.length) return null;
  const first = num(rows[0].adv_tax_rate);
  return rows.every((item) => sameRate(item.adv_tax_rate, first)) ? first : null;
}
