import { taxedChipLabel } from "@/utils/purchaseTax.js";

/**
 * Sale-invoice marking for a taxed item, from the product tax profile
 * (e.g. "GST 18% · Further 4%"). Marking only — it never changes the
 * sale total; the price stays as entered.
 */
export default function TaxedItemChip({ product, className = "" }) {
  const label = taxedChipLabel(product);
  if (!label) return null;
  return (
    <span
      className={`mt-1 inline-block rounded px-1.5 py-0.5 text-[10px] font-bold bg-amber-100 text-amber-900 dark:bg-amber-900/60 dark:text-amber-200 ${className}`}
      title="Taxed item (product tax profile) — marking only, sale total unchanged"
    >
      {label}
    </span>
  );
}
