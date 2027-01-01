// POS pack-sale equivalence — tests (final gate, Item 1).
//
// Question under test: the WhatsApp engine used to quote the STORED pack
// price (e.g. Panadol Rs 762.92/pack, Rs 3,814.60 for 5 packs). The audit
// claimed that was correct ("pack price IS the stored pack_sale_price").
// This file proves, with the REAL POS functions, what a customer buying
// packs actually gets charged — and that the WhatsApp FEFO breakdown total
// EQUALS that charge.
//
// POS truth (traced, not assumed):
// - The retail form (SaleInvoiceRetailForm.jsx) submits ONE price per row:
//   the UNIT price. It has NO pack_price input (row fields: quantity in
//   units, price, pack_size, batch_number). A pack purchase is submitted
//   as quantity = packs x pack_size units at the unit price.
// - invoiceCalc.js:205-208,244: lineGross = r2(qty x price); the line's
//   pack_price is raw.pack_price when supplied, else r2(price x packSize)
//   — it NEVER enters the total, even when a raw API client supplies the
//   stored pack price explicitly (test 3 below).
// - So the stored pack_sale_price is NEVER a charge in the retail POS.
//   (It IS the charge in the ORDER BOOKER channel — bookerOrders.js
//   resolveBookerPrice + lineTotal = packQty x pack_price — a different
//   channel that does not govern retail WhatsApp quotes.)
//
// Two DB copies, two Panadol unit prices (both real):
// - karobar-real.sqlite (2026-11-25 copy): unit '3.8146', pack 762.92 —
//   200 x 3.8146 = 762.92 exactly, so the stored-pack total and the
//   POS line total COINCIDE for Panadol (Rs 3,814.60 for 5 packs).
// - karobar-real-num.sqlite (later copy, 2dp money): unit 3.81, pack
//   762.92 — the POS charges Rs 762.00/pack, Rs 3,810.00 for 5 packs.
//   The old stored-pack quote (Rs 3,814.60) overcharged by Rs 4.60.
// The engine now computes from the stored unit price, so it follows
// whichever value the live DB holds. The mismatch is real in general:
// 394 products (old copy) / 906 (new copy) have stored pack !=
// pack_size x unit by > Rs 0.005.
//
// Runs against a SCRATCH COPY of the test-DB file (same pattern as
// whatsapp-fefo-multibatch.test.mjs). TEST data only; every POS sale is
// rolled back; no real WhatsApp sends.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { prepareCatalogueDb } from './helpers/syntheticCatalogue.mjs';
const SOURCE_DB = path.join(os.homedir(), 'workspace', 'karobar-test-report', 'sqlite', 'karobar-real.sqlite');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pos-pack-'));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
// Real test-DB copy when present; synthetic catalogue otherwise
// (helpers/syntheticCatalogue.mjs) — never a load-time throw.
const { synthetic: SYNTHETIC_CATALOGUE } = prepareCatalogueDb(
  { sourceDb: SOURCE_DB, sqlitePath: SQLITE_PATH, scratchDir });

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;

let pool;
let calculateAndValidateSale;
let validateSaleAvailability;
let applySaleDeltas;
let getRetailPriceForQuantity;
let selectRetailPriceForQuantity;

const USER = { id: 1, roles: [], permissions: [] };

before(async () => {
  ({ pool } = (await import('../src/db.js')).default);
  ({ calculateAndValidateSale } = await import('../src/services/invoiceCalc.js'));
  ({ validateSaleAvailability, applySaleDeltas } = await import('../src/services/stock.js'));
  ({ getRetailPriceForQuantity, selectRetailPriceForQuantity } =
    await import('../src/services/whatsappRetailPricing.js'));
});

after(async () => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

let seq = 0;
// The real POS sale, as the retail form builds it: one row per batch (a row
// may not exceed its batch), each row priced at its batch's unit price — or
// an unbatched row priced at the product unit price. Runs the actual sale
// functions the POST /sale-invoices route runs (saleInvoices.js:787 +
// 897 + 960). Rolled back: no stock ever moves.
async function runPosSale(lines) {
  const calc = await calculateAndValidateSale(
    { items: lines, sale_type: 'retail' }, USER);
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    await validateSaleAvailability(conn, calc.items, null,
      { user: USER, expiredOverride: false, canOverrideExpired: () => false });
    await applySaleDeltas(conn, calc.items.map((it) => ({
      product_id: it.product_id,
      batch_number: it.batch_number ?? it.batch ?? null,
      expiry: it.expiry ?? it.expiry_date ?? null,
      delta: -((Number(it.quantity) || 0) + Math.max(0, Number(it.bonus) || 0)),
    })));
    await conn.rollback();
    return calc;
  } finally { conn.release(); }
}

async function seedProduct({ name, packSize, qty, unit, pack }) {
  seq += 1;
  const pid = 910100 + seq;
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, pack_size,
       unit_sale_price, pack_sale_price, quantity)
     VALUES (?, ?, ?, ?, 1, 279, ?, ?, ?, ?)`,
    [pid, name, `WATEST-${pid}`, `WATEST${pid}`, packSize, unit, pack, qty]);
  const [[row]] = await pool.query('SELECT * FROM products WHERE id = ?', [pid]);
  return { pid, product: row };
}

let batchSeq = 0;
async function seedBatch(pid, batchNumber, expiry, qty, unit, pack) {
  batchSeq += 1;
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [pid * 10 + batchSeq, pid, batchNumber, expiry, qty, unit, pack]);
  return pid * 10 + batchSeq;
}

// --- the POS truth: stored pack price is never charged ----------------------

test('POS: 1 pack of a mismatch product is charged units x unit price (Rs 762.00), NOT the stored pack price (Rs 762.92)', async () => {
  const { pid } = await seedProduct({
    name: 'WATEST PACK MISMATCH TAB', packSize: 200, qty: 6773, unit: 3.81, pack: 762.92,
  });
  // Exactly as the retail form submits it: quantity in UNITS, price = unit
  // price, NO pack_price field (the form has no pack_price input).
  const calc = await runPosSale([
    { product_id: pid, quantity: 200, price: 3.81, pack_size: 200, sale_type: 'retail' },
  ]);
  assert.equal(calc.items[0].sub_total, 762.00, '200 units x Rs 3.81');
  assert.equal(calc.items[0].pack_price, 762.00, 'line pack_price is DERIVED from the unit price (r2(price x packSize)), not the stored 762.92');
  assert.equal(calc.total, 762.00);
});

test('POS: 5 packs of a mismatch product total Rs 3,810.00, NOT 5 x stored pack (Rs 3,814.60)', async () => {
  const { pid } = await seedProduct({
    name: 'WATEST PACK MISMATCH TAB', packSize: 200, qty: 6773, unit: 3.81, pack: 762.92,
  });
  const calc = await runPosSale([
    { product_id: pid, quantity: 1000, price: 3.81, pack_size: 200, sale_type: 'retail' },
  ]);
  assert.equal(calc.items[0].sub_total, 3810.00, '1000 units x Rs 3.81');
  assert.equal(calc.total, 3810.00);
});

test('POS: supplying pack_price = 762.92 explicitly still does NOT change the total (Rs 3,810.00)', async () => {
  const { pid } = await seedProduct({
    name: 'WATEST PACK MISMATCH TAB', packSize: 200, qty: 6773, unit: 3.81, pack: 762.92,
  });
  const calc = await runPosSale([
    { product_id: pid, quantity: 1000, price: 3.81, pack_price: 762.92, pack_size: 200, sale_type: 'retail' },
  ]);
  assert.equal(calc.items[0].sub_total, 3810.00, 'pack_price never enters lineGross = r2(qty x price)');
  assert.equal(calc.items[0].pack_price, 762.92, 'the supplied pack_price is stored on the line — and ignored by the total');
  assert.equal(calc.total, 3810.00);
});

test('POS: real Panadol 3116 on THIS copy (unit 3.8146) — 5 packs line total Rs 3,814.60, invoice total Rs 3,815 (bill-level rounding)', async () => {
  const [[prod]] = await pool.query('SELECT * FROM products WHERE id = 3116');
  assert.equal(String(prod.unit_sale_price), '3.8146', 'this copy stores the 4dp unit price');
  assert.equal(Number(prod.pack_sale_price), 762.92);
  const [batches] = await pool.query('SELECT * FROM batches WHERE product_id = 3116');
  assert.equal(batches.length, 0, 'Panadol has no batches — all stock is unbatched');
  const calc = await runPosSale([
    { product_id: 3116, quantity: 1000, price: 3.8146, pack_size: 200, sale_type: 'retail' },
  ]);
  assert.equal(calc.items[0].sub_total, 3814.60, '1000 x 3.8146 — here the stored-pack total and the POS line total coincide (200 x 3.8146 = 762.92)');
  // invoiceCalc.js:344-345 integer-rounds the WHOLE invoice total. The
  // WhatsApp quote is the POS LINE total (see the pricing header); the
  // rounded invoice total is a bill-level step, recorded here, not hidden.
  assert.equal(calc.total, 3815, 'Math.round(3814.60) — the till invoice total, Rs 0.40 above the line total');
});

// --- the WhatsApp breakdown EQUALS the POS charge ---------------------------

test('breakdown: unbatched mismatch product, 5 packs (1000u) = Rs 3,810.00 — EQUAL to the POS charge', async () => {
  const { product } = await seedProduct({
    name: 'WATEST PACK MISMATCH TAB', packSize: 200, qty: 6773, unit: 3.81, pack: 762.92,
  });
  const res = await getRetailPriceForQuantity(pool, product, 1000);
  assert.equal(res.fully_covered, true);
  assert.equal(res.unbatched_units, 6773);
  assert.deepEqual(res.breakdown, [
    { batch_id: null, batch_number: null, batch_expiry: null, units: 1000, unit_price: 3.81, line_total: 3810.00, source: 'unbatched' },
  ]);
  assert.equal(res.total, 3810.00);
  const { total } = await runPosSale([
    { product_id: product.id, quantity: 1000, price: 3.81, pack_size: 200, sale_type: 'retail' },
  ]);
  assert.equal(res.total, total, 'breakdown total EQUALS the POS total');
});

test('breakdown: 1 pack of the mismatch product = Rs 762.00 (not Rs 762.92)', async () => {
  const { product } = await seedProduct({
    name: 'WATEST PACK MISMATCH TAB', packSize: 200, qty: 6773, unit: 3.81, pack: 762.92,
  });
  const res = await getRetailPriceForQuantity(pool, product, 200);
  assert.equal(res.total, 762.00);
  assert.equal(res.breakdown.length, 1);
  assert.equal(res.breakdown[0].source, 'unbatched');
});

test('breakdown: real Panadol 3116, 5 packs = Rs 3,814.60 — EQUAL to the POS line total', async () => {
  const [[prod]] = await pool.query('SELECT * FROM products WHERE id = 3116');
  const res = await getRetailPriceForQuantity(pool, prod, 1000);
  assert.equal(res.fully_covered, true);
  assert.equal(res.total, 3814.60);
  assert.deepEqual(res.breakdown, [
    { batch_id: null, batch_number: null, batch_expiry: null, units: 1000, unit_price: 3.8146, line_total: 3814.60, source: 'unbatched' },
  ]);
  const calc = await runPosSale([
    { product_id: 3116, quantity: 1000, price: 3.8146, pack_size: 200, sale_type: 'retail' },
  ]);
  assert.equal(res.total, calc.items[0].sub_total, 'breakdown total EQUALS the POS line total (the invoice total is 3815 after bill-level rounding — see the test above)');
});

test('breakdown: single batch with a mismatched stored pack price — 1 pack (10u @ Rs 10.00) = Rs 100.00, not Rs 105.00', async () => {
  const { pid, product } = await seedProduct({
    name: 'WATEST BATCH PACK TAB', packSize: 10, qty: 100, unit: 11.00, pack: 110.00,
  });
  await seedBatch(pid, 'BP-A', '2027-06-01', 100, 10.00, 105.00);
  const res = await getRetailPriceForQuantity(pool, product, 10);
  assert.equal(res.total, 100.00);
  assert.equal(res.breakdown[0].unit_price, 10.00);
  assert.equal(res.breakdown[0].source, 'fefo_batch');
  const calc = await runPosSale([
    { product_id: pid, batch_number: 'BP-A', expiry: '2027-06-01', quantity: 10, price: 10.00, pack_size: 10, sale_type: 'retail' },
  ]);
  assert.equal(res.total, calc.items[0].sub_total);
});

test('breakdown: multiple batches, pack purchase (15 packs = 150u) = Rs 1,600 — EQUAL to the POS two-line total', async () => {
  const { pid, product } = await seedProduct({
    name: 'WATEST PACK MULTI TAB', packSize: 10, qty: 200, unit: 11.00, pack: 110.00,
  });
  await seedBatch(pid, 'PM-A', '2027-06-01', 100, 10.00, 100.00);
  await seedBatch(pid, 'PM-B', '2028-06-01', 100, 12.00, 120.00);
  const res = await getRetailPriceForQuantity(pool, product, 15 * 10);
  assert.equal(res.total, 1600.00);
  assert.equal(res.breakdown.length, 2);
  const calc = await runPosSale([
    { product_id: pid, batch_number: 'PM-A', expiry: '2027-06-01', quantity: 100, price: 10.00, pack_size: 10, sale_type: 'retail' },
    { product_id: pid, batch_number: 'PM-B', expiry: '2028-06-01', quantity: 50, price: 12.00, pack_size: 10, sale_type: 'retail' },
  ]);
  assert.equal(res.total, calc.total);
});

test('breakdown: mixed batch + unbatched stock (100u @ Rs 10.00 + 50u @ Rs 11.00) = Rs 1,550 — EQUAL to the POS two-line total', async () => {
  const { pid, product } = await seedProduct({
    name: 'WATEST MIXED TAB', packSize: 10, qty: 150, unit: 11.00, pack: 110.00,
  });
  const mixBatchId = await seedBatch(pid, 'MIX-A', '2027-06-01', 100, 10.00, 100.00);
  const res = await getRetailPriceForQuantity(pool, product, 150);
  assert.equal(res.fully_covered, true);
  assert.equal(res.unbatched_units, 50);
  assert.deepEqual(res.breakdown, [
    { batch_id: mixBatchId, batch_number: 'MIX-A', batch_expiry: '2027-06-01', units: 100, unit_price: 10.00, line_total: 1000.00, source: 'fefo_batch' },
    { batch_id: null, batch_number: null, batch_expiry: null, units: 50, unit_price: 11.00, line_total: 550.00, source: 'unbatched' },
  ]);
  assert.equal(res.total, 1550.00);
  const calc = await runPosSale([
    { product_id: pid, batch_number: 'MIX-A', expiry: '2027-06-01', quantity: 100, price: 10.00, pack_size: 10, sale_type: 'retail' },
    { product_id: pid, quantity: 50, price: 11.00, pack_size: 10, sale_type: 'retail' },
  ]);
  assert.equal(res.total, calc.total);
});

test('breakdown: product-level fallback — no batches, unit Rs 11.00, stored pack Rs 999.00: 3 packs (30u) = Rs 330.00, not 3 x 999', async () => {
  const { product } = await seedProduct({
    name: 'WATEST FALLBACK TAB', packSize: 10, qty: 500, unit: 11.00, pack: 999.00,
  });
  const res = await getRetailPriceForQuantity(pool, product, 30);
  assert.equal(res.total, 330.00);
  assert.equal(res.breakdown[0].source, 'unbatched');
});

test('breakdown: bare product without quantity still prices unbatched stock (quantity fetched from the DB)', async () => {
  const { product } = await seedProduct({
    name: 'WATEST BARE TAB', packSize: 200, qty: 6773, unit: 3.81, pack: 762.92,
  });
  const bare = { id: product.id, unit_sale_price: 3.81, pack_sale_price: 762.92 };
  const res = await getRetailPriceForQuantity(pool, bare, 1000);
  assert.equal(res.fully_covered, true);
  assert.equal(res.total, 3810.00);
  assert.equal(res.unbatched_units, 6773);
});

// --- missing / invalid prices fail closed -----------------------------------

test('breakdown: no unit price anywhere (pack price present) — total null, never a derived price', async () => {
  const { product } = await seedProduct({
    name: 'WATEST PACKONLY TAB', packSize: 200, qty: 6773, unit: null, pack: 762.92,
  });
  const res = await getRetailPriceForQuantity(pool, product, 1000);
  assert.equal(res.fully_covered, true, 'stock covers the request; only the price is missing');
  assert.equal(res.total, null, 'no unit price exists, so no POS-equivalent total exists — the engine must answer "price on request", never pack/pack_size (3.81) as a derived rate');
  assert.equal(res.breakdown[0].unit_price, null);
  assert.equal(res.breakdown[0].source, 'none');
});

test('breakdown: batch unit missing AND product unit missing — total null', async () => {
  const { pid, product } = await seedProduct({
    name: 'WATEST NOPRICE TAB', packSize: 10, qty: 200, unit: null, pack: null,
  });
  await seedBatch(pid, 'NP-A', '2027-06-01', 100, null, null);
  await seedBatch(pid, 'NP-B', '2028-06-01', 100, null, null);
  const res = await getRetailPriceForQuantity(pool, product, 150);
  assert.equal(res.total, null);
  assert.ok(res.breakdown.every((s) => s.unit_price === null && s.source === 'none'));
});

test('breakdown: invalid unit prices (0 / negative) are treated as missing — total null', async () => {
  const { product: zero } = await seedProduct({
    name: 'WATEST ZERO TAB', packSize: 10, qty: 100, unit: 0, pack: 100.00,
  });
  assert.equal((await getRetailPriceForQuantity(pool, zero, 10)).total, null);
  const { product: neg } = await seedProduct({
    name: 'WATEST NEG TAB', packSize: 10, qty: 100, unit: -5, pack: 100.00,
  });
  assert.equal((await getRetailPriceForQuantity(pool, neg, 10)).total, null);
});

test('breakdown: pure selector prices unbatched stock from product.quantity (no I/O path)', () => {
  const product = { unit_sale_price: 3.81, pack_sale_price: 762.92, quantity: 6773 };
  const res = selectRetailPriceForQuantity(product, [], 1000, '2026-12-09');
  assert.equal(res.total, 3810.00);
  assert.equal(res.fully_covered, true);
  assert.equal(res.unbatched_units, 6773);
  assert.deepEqual(res.breakdown, [
    { batch_id: null, batch_number: null, batch_expiry: null, units: 1000, unit_price: 3.81, line_total: 3810.00, source: 'unbatched' },
  ]);
  // Without a quantity the pure selector cannot know unbatched stock exists.
  const noQty = selectRetailPriceForQuantity({ unit_sale_price: 3.81 }, [], 1000, '2026-12-09');
  assert.equal(noQty.fully_covered, false);
  assert.equal(noQty.total, 0, 'nothing allocated — the DB-backed function fetches the quantity instead; the engine fails closed on an uncovered breakdown');
});
