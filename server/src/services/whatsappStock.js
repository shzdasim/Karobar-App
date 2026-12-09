// WhatsApp sellable-stock adapter — deterministic only (Phase 2.1 Phase A).
// Thin wrapper over bookerOrders.availableStockForProducts, the
// authoritative stock formula (verified in server/src/services/bookerOrders.js:
// 113-141): available_units = MAX(0, products.quantity - expired-batch
// quantity); available_packs = FLOOR(available_units / pack_size).
// Unbatched stock has no expiry and stays sellable.
//
// NEVER use products.quantity directly as available stock — it counts
// expired batches. If this service throws/fails, the error PROPAGATES:
// there is no fallback to products.quantity and no assumed zero.
//
// Inherited behaviour, flagged (not hidden): availableStockForProducts
// clamps pack_size to >= 1 (Math.max(1, Number(pack_size) || 1)), so a
// NULL / 0 / negative pack_size in the DB is treated as 1 there. The
// pack_size returned here is that EFFECTIVE value. The strict validation
// (missing/invalid pack_size is an explicit error, never a silent default)
// lives in whatsappUnits.js, which the engine must use for any pack<->unit
// conversion it does itself.
'use strict';

const { availableStockForProducts } = require('./bookerOrders');

// getSellableStock(conn, productIds) -> Map productId -> {
//   available_units, available_packs, pack_size, expired_qty, quantity }
// `conn` is any object with a mysql2-style .query() (a pool, or a connection
// from pool.getConnection(), exactly as bookerOrders' callers obtain one —
// see routes/booker.js). Products with no row in the DB simply have no entry
// in the Map (same as availableStockForProducts); an empty id list returns
// an empty Map without querying.
async function getSellableStock(conn, productIds) {
  if (!conn || typeof conn.query !== 'function') {
    throw new TypeError('getSellableStock requires a conn with a .query() method');
  }
  return availableStockForProducts(conn, productIds);
}

module.exports = { getSellableStock };
