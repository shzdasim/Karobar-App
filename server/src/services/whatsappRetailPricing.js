// WhatsApp RETAIL pricing adapter — deterministic only (Phase 2.1 Phase A).
// RETAIL ONLY. This module never reads, calls, or imports anything
// wholesale: no resolveBookerPrice(), no whole_sale_* columns, no
// customer_whole_sale_prices. A customer wholesale override in the DB is
// invisible to this module by construction (the batch query below selects
// only the retail columns).
//
// FEFO rule — VERIFIED against live code, not assumed:
// - routes/barcodes.js (/barcodes/scan, formatBatch + selectedBatch):
//   batches are ordered non-expired-first, earliest expiry first
//   (ORDER BY CASE WHEN expiry_date IS NOT NULL AND expiry_date >= today
//   THEN 0 ELSE 1 END, expiry_date ASC, id ASC); the FEFO batch is the
//   first batch with no expiry (or expiry >= today) AND quantity > 0.
//   Its unit_sale_price becomes the effective price when > 0, else the
//   product's unit_sale_price; its pack_sale_price likewise when > 0, else
//   the product's stored pack_sale_price. So the FEFO batch's pack price
//   DOES take precedence over the product's pack price when set and > 0 —
//   verified in formatBatch, not an assumption.
// - resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx (retail mode):
//   price defaults to unit_sale_price (line ~1288); the FEFO batch's
//   unit_sale_price wins when > 0 (lines ~829-830, ~1382-1383).
//
// Differences from the POS, deliberate and documented:
// - The POS form DERIVES a unit price from pack/pack_size when the unit
//   price is 0 (RetailForm ~731-733, ~1384-1385). This adapter does NOT:
//   the derivation is NOT path-deterministic — the form rounds to 2dp
//   (toFixed(2): 762.92/200 -> 3.81) while invoiceCalc.js:208 derives to
//   4dp (r4(packPrice/packSize): 762.92/200 -> 3.8146), and the
//   product-select path has no product-pack fallback at all — so a
//   derived unit price cannot be established reliably. A missing/invalid
//   unit price is returned as null (the engine answers "price on
//   request" for that unit) instead of quoting a derivation the till
//   might not charge.
// - barcodes.js falls back to batches[0] as the selected batch when there
//   is no FEFO batch and no unbatched stock. This adapter does NOT follow
//   that fallback for pricing: in that state the product has zero sellable
//   stock (every batch is expired or empty and quantity is fully batched),
//   and the expired/empty batch's price is stale. The product's own stored
//   prices are used instead (source 'product'), which keeps the source enum
//   exactly 'product' | 'fefo_batch' | 'none'.
//
// POS-EQUIVALENT RULE (final gate, Item 1 — replaces the Phase A stored-
// pack-price quote convention). Traced from the real retail POS path and
// proven with controlled sales — see
// ~/workspace/karobar-whatsapp-crm/whatsapp-automation/final-gate/POS-TRACE.md:
// - The retail form (SaleInvoiceRetailForm.jsx) submits ONE price per row:
//   the UNIT price. It has no pack_price input at all (the row fields are
//   quantity-in-units, price, pack_size, batch_number). A pack purchase is
//   submitted as quantity = packs x pack_size units at the unit price.
// - invoiceCalc.js:205-208,244: lineGross = r2(qty x price); pack_price is
//   stored on the line as raw.pack_price when supplied, else
//   r2(price x packSize) — it NEVER enters the total, even when a raw API
//   client supplies the stored pack price explicitly (proven: 5 packs with
//   pack_price=762.92 supplied still total Rs 3,810.00 on a DB whose unit
//   price is 3.81). The stored pack_sale_price is therefore NEVER a
//   charge in the retail POS; it is catalogue metadata (and the charge in
//   the ORDER BOOKER channel, bookerOrders.js resolveBookerPrice +
//   lineTotal = packQty x pack_price — a different channel that does NOT
//   govern retail WhatsApp quotes, which Malik scoped to RETAIL).
// - The audit's "pack price IS the stored pack_sale_price" claim is true
//   of the booker channel and of the stored field, not of the retail till.
//   394 products (karobar-real.sqlite) / 906 (karobar-real-num.sqlite)
//   have stored pack != pack_size x unit by > Rs 0.005, so the two rules
//   genuinely diverge — e.g. Panadol on the -num copy (unit 3.81, pack
//   762.92): POS charges Rs 762.00 per pack / Rs 3,810.00 for 5 packs,
//   NOT Rs 762.92 / Rs 3,814.60.
// - Consequence: a quantity total must ALWAYS come from
//   selectRetailPriceForQuantity (FEFO batch segments + the unbatched
//   segment, each at its unit price, per-segment r2, mirroring the POS
//   per-line math). getRetailPrice()'s pack_price is LOG-ONLY now —
//   recorded in whatsapp_automation_log.retail_pack_price for audit, never
//   quoted to a customer. Only stored pack_sale_price values are ever
//   returned by getRetailPrice (never unit x pack_size) — that function is
//   unchanged; it is the ENGINE that no longer uses its pack_price for
//   totals or display.
// - KNOWN DIVERGENCE, NOT hidden: invoiceCalc.js:344-345 integer-rounds
//   the WHOLE invoice total (Math.round(taxableBase + taxAmt)), and bill
//   discount/tax are bill-level too. The WhatsApp quote is the POS LINE
//   total (sum of r2 line sub-totals) before those bill-level steps — a
//   per-product quote cannot include them without double-counting when
//   the customer buys more than one item. When the exact line sum has
//   fractional rupees the till's invoice total differs by at most Rs 0.50
//   (e.g. real-copy Panadol: line total Rs 3,814.60, invoice total
//   Rs 3,815). The breakdown totals below are line totals, not rounded
//   invoice totals.
//
// A price is valid only when it is a finite number > 0. Null, 0, negative
// and non-numeric values are invalid and yield null for that field.
// `source` is 'none' only when NEITHER price is valid; the fields are
// independent, so a product with a valid pack price but no unit price
// returns { unit_price: null, pack_price: <stored>, source: 'product' }.
'use strict';

function todayStr() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  // UTC date, matching the stock side (availableStockForProducts uses
  // expiry_date < CURDATE(), and the shim maps CURDATE() to UTC
  // date('now')). Local date would disagree with the stock adapter about
  // whether a batch is expired around midnight PKT.
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// A price is valid iff it is a finite number > 0. DB prices arrive as
// strings on SQLite ("3.8146") and numbers on MySQL — Number() handles
// both; 'abc', '', null, 0 and negatives are all invalid.
function validPrice(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Pure selection over a product row + its batches (no I/O, so the engine and
// the tests can exercise the FEFO rule without a DB). `batches` may arrive
// in any order — they are re-sorted here by the barcodes.js FEFO order.
function selectRetailPrice(product, batches, today = todayStr()) {
  const list = [...(batches || [])].sort((a, b) => {
    const aLive = !a.expiry_date || String(a.expiry_date).slice(0, 10) >= today ? 0 : 1;
    const bLive = !b.expiry_date || String(b.expiry_date).slice(0, 10) >= today ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    const ae = a.expiry_date ? String(a.expiry_date).slice(0, 10) : '';
    const be = b.expiry_date ? String(b.expiry_date).slice(0, 10) : '';
    if (ae !== be) return ae < be ? -1 : 1;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  const defUnit = validPrice(product?.unit_sale_price);
  const defPack = validPrice(product?.pack_sale_price);

  const fefo = list.find((b) =>
    (!b.expiry_date || String(b.expiry_date).slice(0, 10) >= today)
    && Number(b.quantity || 0) > 0);

  if (!fefo) {
    // No FEFO batch: the product's own stored prices (see the module header
    // for why the barcodes.js batches[0] fallback is not followed here).
    return {
      unit_price: defUnit, pack_price: defPack,
      source: (defUnit === null && defPack === null) ? 'none' : 'product',
      batch_id: null, batch_expiry: null,
    };
  }

  const batchUnit = validPrice(fefo.unit_sale_price);
  const batchPack = validPrice(fefo.pack_sale_price);
  const unitPrice = batchUnit !== null ? batchUnit : defUnit;
  const packPrice = batchPack !== null ? batchPack : defPack;
  const fromBatch = batchUnit !== null || batchPack !== null;
  return {
    unit_price: unitPrice,
    pack_price: packPrice,
    source: (unitPrice === null && packPrice === null)
      ? 'none'
      : (fromBatch ? 'fefo_batch' : 'product'),
    batch_id: Number(fefo.id),
    batch_expiry: fefo.expiry_date ? String(fefo.expiry_date).slice(0, 10) : null,
  };
}

// Same FEFO ordering as routes/barcodes.js /barcodes/scan. Only the retail
// price columns are selected — wholesale columns are never read.
const BATCH_SQL = `SELECT b.id, b.product_id, b.batch_number, b.expiry_date,
  b.quantity, b.unit_sale_price, b.pack_sale_price FROM batches b
  WHERE b.product_id = ?
  ORDER BY CASE WHEN b.expiry_date IS NOT NULL AND b.expiry_date >= ? THEN 0 ELSE 1 END,
           b.expiry_date ASC, b.id ASC`;

async function getRetailPrice(conn, product) {
  if (!conn || typeof conn.query !== 'function') {
    throw new TypeError('getRetailPrice requires a conn with a .query() method');
  }
  if (!product || product.id === null || product.id === undefined) {
    throw new TypeError('getRetailPrice requires a product with an id');
  }
  const [rows] = await conn.query(BATCH_SQL, [Number(product.id), todayStr()]);
  return selectRetailPrice(product, rows);
}

// Bulk variant: ONE batch query for all products (used by the matcher for
// its in-stock + priced preference). Returns Map productId -> result.
async function getRetailPrices(conn, products) {
  if (!conn || typeof conn.query !== 'function') {
    throw new TypeError('getRetailPrices requires a conn with a .query() method');
  }
  const list = [...(products || [])].filter((p) => p && p.id !== null && p.id !== undefined);
  const out = new Map();
  if (!list.length) return out;
  const ids = [...new Set(list.map((p) => Number(p.id)))];
  const [rows] = await conn.query(
    `SELECT b.id, b.product_id, b.batch_number, b.expiry_date,
       b.quantity, b.unit_sale_price, b.pack_sale_price FROM batches b
     WHERE b.product_id IN (${ids.map(() => '?').join(',')})
     ORDER BY CASE WHEN b.expiry_date IS NOT NULL AND b.expiry_date >= ? THEN 0 ELSE 1 END,
              b.expiry_date ASC, b.id ASC`,
    [...ids, todayStr()]
  );
  const byProduct = new Map(ids.map((id) => [id, []]));
  for (const r of rows) {
    const arr = byProduct.get(Number(r.product_id));
    if (arr) arr.push(r);
  }
  for (const p of list) {
    out.set(Number(p.id), selectRetailPrice(p, byProduct.get(Number(p.id)) || []));
  }
  return out;
}

// ---------------------------------------------------------------------------
// FEFO MULTI-BATCH PRICING (Phase A Corrective Pass 2, Item 2).
//
// Why this exists: the POS charges ONE price per invoice LINE, and a line
// can only draw from ONE batch — validateSaleAvailability (stock.js)
// 422s a line whose quantity exceeds its batch, and the POS form caps a
// row's quantity at its batch's available units and forces a second row
// (different batch) for the rest (SaleInvoiceRetailForm.jsx ~1639-1643,
// ~1652-1669). Each row is priced at ITS batch's unit price (form
// ~1382-1395, barcodes.js /barcodes/scan effectiveUnitSale). So a sale
// spanning two batches with different retail prices is charged as TWO
// lines at TWO prices: e.g. 100u @ Rs 10.00 + 50u @ Rs 12.00 = Rs 1,600
// — NOT 150u @ Rs 10.00 = Rs 1,500, which is what the single-price
// getRetailPrice() quote would give. Verified live on a scratch DB, see
// server/tests/whatsapp-fefo-multibatch.test.mjs and
// karobar-whatsapp-crm/whatsapp-automation/pass2/FEFO.md.
//
// This function prices a requested quantity the way the POS charges it:
// walk the live batches FEFO, take what each batch can supply, price each
// segment at that batch's retail unit price (product price as fallback,
// same rule as selectRetailPrice), and total the segments. It does NOT
// change getRetailPrice/selectRetailPrice or any POS behaviour — it is a
// new, additive function for the engine to use when a quote spans batches.
// Pack requests: the POS charges units x unit price (invoiceCalc.js
// lineGross = r2(qty * price)); convert packs to units first and price
// the units here. The stored pack price is a quote convention for
// single-batch pack requests, not a POS charge — see FEFO.md.
//
// Return shape:
//   { requested_units, allocated_units, uncovered_units, fully_covered,
//     total, breakdown: [{ batch_id, batch_number, batch_expiry, units,
//       unit_price, line_total, source }] }
// `total` is null when any allocated segment has no valid unit price
// (the engine must then answer "price on request", as it does for a null
// unit price today). `fully_covered` is false when live stock is short of
// the request — the breakdown then covers only what is available and
// `uncovered_units` says how much is missing; the caller (which already
// handles partial availability) decides what to quote.
//
// UNBATCHED STOCK (final gate, Item 1): batches are not the only stock.
// A product with no batches at all (Panadol 3116: quantity 6,773, zero
// batch rows) is entirely unbatched, and the POS sells it on an unbatched
// row priced at the PRODUCT's unit_sale_price (RetailForm ~1288, ~1390:
// an unbatched row keeps `price`, the product unit price; barcodes.js
// selectedBatch for unbatched stock carries defUnitSale). The breakdown
// therefore appends one UNBATCHED segment after the live batches:
//   unbatchedQty = MAX(0, products.quantity - SUM(all batch quantities))
// (the barcodes.js formula: totalBatchedQty sums EVERY batch row,
// expired included). It is priced at the product unit price only — no
// batch price applies to it — with source 'unbatched', batch_id null.
// Without this segment the breakdown priced NOTHING for unbatched
// products (allocated 0, total r2(0) = 0) even though the POS charges
// units x product unit price for them. If the product unit price is
// missing/invalid the unbatched segment reports unit_price null and the
// total is null (fail closed — no derived price, see the header).
// `product.quantity` must be present for the unbatched segment (the
// matcher carries it on the candidate; getRetailPriceForQuantity fetches
// it from the DB when the caller passes a product without it). When it
// is absent the segment is 0 and the breakdown may report uncovered
// units the stock service says are available — the engine then fails
// closed to "price on request" rather than quoting a partial total.
//
// Return shape (additive vs Pass 2): the new `unbatched_units` field
// reports the computed unbatched quantity; every other field is unchanged.
// ---------------------------------------------------------------------------

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Pure FEFO breakdown for a requested quantity (no I/O). `batches` may
// arrive in any order — re-sorted here by the barcodes.js FEFO order,
// same comparator as selectRetailPrice.
function selectRetailPriceForQuantity(product, batches, units, today = todayStr()) {
  const requested = Number(units);
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error('selectRetailPriceForQuantity requires a positive requested quantity');
  }
  const list = [...(batches || [])].sort((a, b) => {
    const aLive = !a.expiry_date || String(a.expiry_date).slice(0, 10) >= today ? 0 : 1;
    const bLive = !b.expiry_date || String(b.expiry_date).slice(0, 10) >= today ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    const ae = a.expiry_date ? String(a.expiry_date).slice(0, 10) : '';
    const be = b.expiry_date ? String(b.expiry_date).slice(0, 10) : '';
    if (ae !== be) return ae < be ? -1 : 1;
    return Number(a.id || 0) - Number(b.id || 0);
  });

  const defUnit = validPrice(product?.unit_sale_price);
  const breakdown = [];
  let remaining = requested;

  for (const b of list) {
    if (remaining <= 0) break;
    // Expired batches can never be sold without a supervisor override, so
    // they contribute nothing to a quote (same as the FEFO pull in
    // applySaleDeltas, which takes non-expired batches first).
    if (b.expiry_date && String(b.expiry_date).slice(0, 10) < today) continue;
    const qty = Number(b.quantity || 0);
    if (!(qty > 0)) continue;
    const take = Math.min(qty, remaining);
    const batchUnit = validPrice(b.unit_sale_price);
    const unitPrice = batchUnit !== null ? batchUnit : defUnit;
    breakdown.push({
      batch_id: Number(b.id),
      batch_number: b.batch_number ?? null,
      batch_expiry: b.expiry_date ? String(b.expiry_date).slice(0, 10) : null,
      units: take,
      unit_price: unitPrice,
      line_total: unitPrice !== null ? r2(take * unitPrice) : null,
      source: unitPrice === null ? 'none' : (batchUnit !== null ? 'fefo_batch' : 'product'),
    });
    remaining -= take;
  }

  // Unbatched stock (final gate, Item 1 — see the header comment above):
  // whatever the live batches could not supply may still be sellable as
  // unbatched stock, priced at the product unit price. totalBatchedQty
  // sums EVERY batch row (expired included), exactly like barcodes.js.
  const totalBatchedQty = list.reduce((s, b) => s + Math.max(0, Number(b.quantity || 0)), 0);
  const unbatchedQty = Math.max(0, Number(product?.quantity || 0) - totalBatchedQty);
  if (remaining > 0 && unbatchedQty > 0) {
    const take = Math.min(unbatchedQty, remaining);
    breakdown.push({
      batch_id: null,
      batch_number: null,
      batch_expiry: null,
      units: take,
      unit_price: defUnit,
      line_total: defUnit !== null ? r2(take * defUnit) : null,
      source: defUnit !== null ? 'unbatched' : 'none',
    });
    remaining -= take;
  }

  const allocated = requested - remaining;
  const total = breakdown.every((s) => s.line_total !== null)
    ? r2(breakdown.reduce((s, seg) => s + seg.line_total, 0))
    : null;
  return {
    requested_units: requested,
    allocated_units: allocated,
    uncovered_units: remaining,
    fully_covered: remaining === 0,
    total,
    unbatched_units: unbatchedQty,
    breakdown,
  };
}

// Same FEFO ordering as routes/barcodes.js /barcodes/scan. Only the retail
// price columns are selected — wholesale columns are never read.
// The unbatched segment needs products.quantity: the matcher carries it on
// the candidate, but a caller passing a bare { id } product still gets a
// correct breakdown — the quantity is fetched here when it is missing.
async function getRetailPriceForQuantity(conn, product, units) {
  if (!conn || typeof conn.query !== 'function') {
    throw new TypeError('getRetailPriceForQuantity requires a conn with a .query() method');
  }
  if (!product || product.id === null || product.id === undefined) {
    throw new TypeError('getRetailPriceForQuantity requires a product with an id');
  }
  const [rows] = await conn.query(BATCH_SQL, [Number(product.id), todayStr()]);
  let effectiveProduct = product;
  if (product.quantity === null || product.quantity === undefined) {
    const [[qtyRow]] = await conn.query('SELECT quantity FROM products WHERE id = ? LIMIT 1', [Number(product.id)]);
    effectiveProduct = { ...product, quantity: qtyRow?.quantity ?? 0 };
  }
  return selectRetailPriceForQuantity(effectiveProduct, rows, units);
}

module.exports = {
  getRetailPrice,
  getRetailPrices,
  getRetailPriceForQuantity,
  selectRetailPrice,
  selectRetailPriceForQuantity,
  validPrice,
};
