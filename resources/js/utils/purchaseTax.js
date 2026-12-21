// Per-item purchase tax (Design 4 — tax zone before Margin).
// One source of truth for the five tax kinds: the invoice-line snapshot
// fields, the product-profile fields they auto-fill from, and the plain
// labels shown to the operator. Rates are % of the line net (goods after
// item discount); amounts are round2(line_net x rate%), never compounded.

export const PURCHASE_TAX_DEFS = [
  { key: "gst", label: "GST", header: "GST%", rateField: "gst_rate", amountField: "gst_amount", profileField: "tax_gst_rate", width: 54 },
  { key: "further", label: "Further", header: "Further", rateField: "further_rate", amountField: "further_amount", profileField: "tax_further_rate", width: 46 },
  { key: "adv", label: "Adv Tax", header: "Adv%", rateField: "adv_tax_rate", amountField: "adv_tax_amount", profileField: "tax_adv_rate", width: 36 },
  { key: "fed", label: "FED", header: "FED%", rateField: "fed_rate", amountField: "fed_amount", profileField: "tax_fed_rate", width: 34 },
  { key: "wht", label: "WHT", header: "WHT%", rateField: "wht_rate", amountField: "wht_amount", profileField: "tax_wht_rate", width: 36 },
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
