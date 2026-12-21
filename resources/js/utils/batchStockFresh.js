// batchStockFresh — live available-quantity helpers for sale invoice forms.
//
// Bug (Malik, 2026-12-19): a product with 5 units on an open sale invoice
// still showed Avail 5 after a purchase invoice added 10 more — even after
// re-selecting the product. Root cause: fetchBatches returned the form's
// cached batch list forever, so the fresh product quantity fetched on
// select was overwritten by the stale batch's available_units.
//
// The forms now always refetch batches on select / batch-select / window
// focus return (in-flight deduped). These pure helpers keep that safe:
//  - applyOriginalAddBack: in edit mode the units sold on THIS invoice are
//    restored on top of warehouse stock; a fresh fetch must re-apply that
//    add-back or editing would suddenly show less than the invoice holds.
//  - availableForRow / refreshRowsCurrentQuantity: point each open row's
//    Avail field at the freshly fetched batch/unbatched stock.

function isMatch(batch, row) {
  if (!batch || !row) return false;
  if (row.is_unbatched || !String(row.batch_number ?? "").trim()) {
    return Boolean(batch.is_unbatched);
  }
  return (
    !batch.is_unbatched &&
    String(batch.batch_number ?? "").trim() === String(row.batch_number).trim()
  );
}

/**
 * Re-apply edit-mode restored units onto a freshly fetched batch list.
 * `originals` is one entry per original invoice row for this product:
 * { quantity, batch_number, is_unbatched, expiry }.
 * `previousList` supplies batch metadata when the batch has sold out of
 * the warehouse list entirely (it only exists via this invoice's units).
 */
export function applyOriginalAddBack(list, originals, previousList = []) {
  const rows = (Array.isArray(originals) ? originals : []).filter(
    (o) => Number(o?.quantity || 0) > 0
  );
  let result = Array.isArray(list) ? list.slice() : [];
  for (const original of rows) {
    const qty = Number(original.quantity || 0);
    const idx = result.findIndex((b) => isMatch(b, original));
    if (idx >= 0) {
      result[idx] = {
        ...result[idx],
        available_units: Number(result[idx].available_units || 0) + qty,
      };
    } else {
      const prev = (Array.isArray(previousList) ? previousList : []).find((b) =>
        isMatch(b, original)
      );
      result.push({
        id: prev?.id ?? null,
        batch_number: original.is_unbatched ? "" : String(original.batch_number ?? ""),
        expiry: prev?.expiry ?? original.expiry ?? "",
        expiry_date: prev?.expiry_date ?? original.expiry ?? "",
        available_units: qty,
        pack_size: Number(prev?.pack_size || 0),
        unit_sale_price: prev?.unit_sale_price ?? null,
        pack_sale_price: prev?.pack_sale_price ?? null,
        is_expired: Boolean(prev?.is_expired),
        is_fefo_recommended: false,
        is_unbatched: Boolean(original.is_unbatched || !String(original.batch_number ?? "").trim()),
      });
    }
  }
  return result;
}

/**
 * Available units for one invoice row from a batch list.
 * Returns null when there is no list to judge from (leave the row alone);
 * 0 when the row's batch/unbatched stock is genuinely gone.
 */
export function availableForRow(list, row) {
  if (!Array.isArray(list) || !row?.product_id) return null;
  const match = list.find((b) => isMatch(b, row));
  return match ? Number(match.available_units || 0) : 0;
}

/**
 * Update every row's current_quantity from fresh batch lists keyed by
 * product id. Returns the SAME items array when nothing changed so React
 * can bail out; only current_quantity is touched (excluded from the
 * dirty-form baseline, so a stock refresh never marks the form unsaved).
 */
export function refreshRowsCurrentQuantity(items, batchMap) {
  const rows = Array.isArray(items) ? items : [];
  let changed = false;
  const next = rows.map((row) => {
    if (!row?.product_id) return row;
    const list = batchMap?.[String(row.product_id)];
    const available = availableForRow(list, row);
    if (available == null) return row;
    if (String(row.current_quantity ?? "") === String(available)) return row;
    changed = true;
    return { ...row, current_quantity: String(available) };
  });
  return changed ? next : rows;
}

/**
 * Perf Batch 3 (audit Q8): a batch list fetched moments ago — during
 * product select, which now fetches product + batches in parallel —
 * may be reused for the immediately following batch pick instead of a
 * third serial round-trip. Anything older is NOT fresh: batch select
 * must refetch live, exactly as before, so Avail never goes stale
 * while a form sits open.
 */
export const BATCH_REUSE_MAX_AGE_MS = 2000;

export function isBatchListFresh(fetchedAt, now = Date.now(), maxAgeMs = BATCH_REUSE_MAX_AGE_MS) {
  const at = Number(fetchedAt || 0);
  if (!at) return false;
  const age = Number(now) - at;
  return age >= 0 && age <= maxAgeMs;
}
