// Shared FBR Digital Invoicing item defaults (ProductForm + FBR Settings).
// Column contract (backend): products.hs_code / fbr_sale_type / fbr_rate /
// fbr_uom (blank = inherit shop default); settings.fbr_default_hs_code /
// fbr_default_sale_type / fbr_default_rate / fbr_default_uom.
// Values are the FBR DI item strings (saleType / rate / uoM), stored
// verbatim so the payload builder can send them unchanged.
export const FBR_DEFAULT_SALE_TYPE = "Goods at standard rate (default)";
export const FBR_DEFAULT_RATE = "18%";
export const FBR_DEFAULT_UOM = "Numbers, pieces, units";
export const FBR_DEFAULT_HS_CODE = "3004.9099";

export const FBR_SALE_TYPE_OPTIONS = [
  "Goods at standard rate (default)",
  "Goods at Reduced Rate",
  "Exempt goods",
  "Zero rated goods",
  "Goods at standard rate (default) - End Consumer",
  "Services at standard rate (default)",
  "Services at Reduced Rate",
  "Exempt Services",
  "Zero rated Services",
  "3rd Schedule Goods",
  "Retail",
].map((value) => ({ value, label: value }));

export const FBR_RATE_OPTIONS = ["18%", "15%", "12%", "10%", "5%", "3%", "1%", "0%"].map(
  (value) => ({ value, label: value })
);

// Suggestions only — UoM stays free text so an FBR list value we do not
// ship here can still be typed exactly as FBR spells it.
export const FBR_UOM_SUGGESTIONS = [
  "Numbers, pieces, units",
  "Kilogram",
  "Gram",
  "Litre",
  "Millilitre",
  "Metre",
  "Square Metre",
  "Cubic Metre",
  "Dozen",
  "Pair",
  "Set",
  "Bag",
  "Box",
  "Carton",
  "Pack",
];

// Select options that always include the current stored value, even if
// it is not one of the shipped choices (never silently rewrite it).
export function fbrOptionsWithCurrent(options, current) {
  const value = String(current || "").trim();
  if (!value || options.some((o) => o.value === value)) return options;
  return [{ value, label: value }, ...options];
}
