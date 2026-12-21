// invoiceRowCore — pure helpers for the memoised retail invoice row
// (Perf Batch 5, audit M1). Kept JSX-free so the equivalence with the
// old inline row expressions is unit-testable.

const EMPTY_BATCHES = [];
const mappedBatchesCache = new WeakMap();

/**
 * Batch dropdown list for a product: in-stock batches only, batch
 * number normalised. Cached by source-array identity (WeakMap) so a
 * row's `batches` prop only changes identity when that product's
 * batch list was actually refetched — the old inline filter/map made
 * a new array on every render of every row.
 */
export function mappedRowBatches(source) {
  if (!Array.isArray(source) || !source.length) return EMPTY_BATCHES;
  let mapped = mappedBatchesCache.get(source);
  if (!mapped) {
    mapped = source
      .filter((b) => (b.available_units ?? 0) > 0)
      .map((b) => ({ ...b, batch_number: b.batch_number || b.batch }));
    mappedBatchesCache.set(source, mapped);
  }
  return mapped;
}

/**
 * usedBatches for every row in one O(n) pass (was an O(n) filter/map
 * per row per render = O(n^2) per keystroke). Semantics identical to
 * the old inline expression, including empty-product rows grouping
 * together and unbatched rows keying as "__unbatched__".
 */
export function computeUsedBatchesByRow(items) {
  const byProduct = new Map();
  (items || []).forEach((row, idx) => {
    const key = row.batch_number ? String(row.batch_number).trim() : (row.is_unbatched ? "__unbatched__" : "");
    if (!key) return;
    const pid = String(row.product_id ?? "");
    if (!byProduct.has(pid)) byProduct.set(pid, []);
    byProduct.get(pid).push({ idx, key });
  });
  return (items || []).map((row, i) =>
    (byProduct.get(String(row.product_id ?? "")) || [])
      .filter((entry) => entry.idx !== i)
      .map((entry) => entry.key)
  );
}

export function sameStringArray(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((v, idx) => v === b[idx]);
}

export function sameProductValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  return String(a.id ?? "") === String(b.id ?? "") && String(a.name ?? "") === String(b.name ?? "");
}

/**
 * Memo comparator for the retail invoice row. Item identity is the
 * main gate (untouched rows keep their object; only the edited row
 * is replaced). Recreated-but-equal small arrays (rowMessages,
 * usedBatches) and the {id,name} product fallback count as unchanged.
 * `products` identity is compared strictly: a changed picker list
 * must still reach every row's ProductSearchInput.
 */
export function retailRowPropsEqual(prev, next) {
  return (
    prev.it === next.it &&
    prev.i === next.i &&
    prev.isDark === next.isDark &&
    prev.rowId === next.rowId &&
    prev.products === next.products &&
    prev.batches === next.batches &&
    prev.productRefs === next.productRefs &&
    prev.batchRefs === next.batchRefs &&
    prev.qtyRefs === next.qtyRefs &&
    prev.priceRefs === next.priceRefs &&
    prev.discRefs === next.discRefs &&
    prev.onRemoveRow === next.onRemoveRow &&
    prev.onProductSelect === next.onProductSelect &&
    prev.onBatchSelect === next.onBatchSelect &&
    prev.onItemChange === next.onItemChange &&
    prev.onAddRow === next.onAddRow &&
    prev.onRefreshProducts === next.onRefreshProducts &&
    prev.onKeyNav === next.onKeyNav &&
    prev.onFocusRow === next.onFocusRow &&
    prev.onSubstitute === next.onSubstitute &&
    sameStringArray(prev.rowMessages, next.rowMessages) &&
    sameStringArray(prev.usedBatches, next.usedBatches) &&
    sameProductValue(prev.productValue, next.productValue)
  );
}
