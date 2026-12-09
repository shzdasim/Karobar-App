// WhatsApp pack <-> unit conversion — deterministic only (Phase 2.1 Phase A).
// Conversion rules verified against live code:
// - server/src/services/bookerOrders.js (availableStockForProducts):
//   available_packs = FLOOR(available_units / pack_size) — whole packs only.
// - server/src/services/invoiceCalc.js: units = ROUND(packQty * packSize);
//   packQty = r2(units / packSize) — pack quantities may be fractional, unit
//   quantities are whole.
// So: packs -> units multiplies (a fractional pack count is allowed, the
// resulting units are rounded to whole units); units -> packs is FLOOR
// (only whole packs count — 199 units of a 200-pack is 0 packs, never 1).
//
// packSize is validated strictly: it must be a finite INTEGER >= 1.
// Missing (null/undefined), 0, negative, non-numeric and non-integer pack
// sizes THROW — they are never silently defaulted to 1, because a wrong
// pack size changes availability (a pack of 200 reported as a pack of 1
// would claim 200x the stock). Quantities must likewise be finite and >= 0.
'use strict';

function validatePackSize(packSize) {
  const n = Number(packSize);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid pack_size: ${JSON.stringify(packSize)} (must be a positive integer)`);
  }
  return n;
}

function validateQty(qty, label) {
  const n = Number(qty);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(qty)} (must be a finite number >= 0)`);
  }
  return n;
}

// Whole units in `packs` packs of `packSize` (fractional packs allowed,
// e.g. 1.5 packs of 200 = 300 units).
function packsToUnits(packs, packSize) {
  const ps = validatePackSize(packSize);
  const p = validateQty(packs, 'packs');
  return Math.round(p * ps);
}

// Whole packs in `units` units of `packSize` (FLOOR — partial packs do not
// count: 199 units of a 200-pack is 0 packs).
function unitsToPacks(units, packSize) {
  const ps = validatePackSize(packSize);
  const u = validateQty(units, 'units');
  return Math.floor(u / ps);
}

module.exports = { validatePackSize, packsToUnits, unitsToPacks };
