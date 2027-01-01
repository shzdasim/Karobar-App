// FEFO multi-batch pricing — tests (Phase A Corrective Pass 2, Item 2).
//
// Question under test: when a POS sale consumes stock from TWO batches with
// DIFFERENT retail prices, does the customer pay one price for the whole
// quantity, or different prices per batch?
//
// Answer (proven here against the real POS functions, not assumed): the POS
// charges DIFFERENT prices per batch. A sale line can only draw from ONE
// batch — validateSaleAvailability 422s a line whose quantity exceeds its
// batch, and the POS form caps a row at its batch's available units and
// forces a second row (different batch) for the rest. Each row is priced
// at ITS batch's unit price. So 150 units across batch A (100u @ Rs 10.00)
// + batch B (50u @ Rs 12.00) is charged Rs 1,600 as two lines — while the
// single-price WhatsApp quote (first FEFO batch price x quantity) gives
// Rs 1,500 and UNDERQUOTES by Rs 100.
//
// The fix under test: the additive getRetailPriceForQuantity /
// selectRetailPriceForQuantity in whatsappRetailPricing.js prices a
// requested quantity the way the POS charges it (FEFO segment breakdown),
// and its total EQUALS the POS total. getRetailPrice is unchanged.
//
// Runs against a SCRATCH COPY of the test-DB file (same pattern as
// whatsapp-stock.test.mjs). TEST data only; no real WhatsApp sends.
// Fixture per test (fresh product ids, so tests never interfere):
//   product pack_size 10, stored unit Rs 11.00 / pack Rs 110.00, qty 200
//   batch A: 100u @ Rs 10.00, expiry 2027-06-01 (FEFO first)
//   batch B: 100u @ Rs 12.00, expiry 2028-06-01
// The stored product price (Rs 11.00) differs from both batch prices so a
// batch-price vs product-price mix-up is visible in the numbers.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { prepareCatalogueDb } from './helpers/syntheticCatalogue.mjs';
const SOURCE_DB = path.join(os.homedir(), 'workspace', 'karobar-test-report', 'sqlite', 'karobar-real.sqlite');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-fefo-multi-'));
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
let getRetailPrice;
let getRetailPriceForQuantity;
let selectRetailPriceForQuantity;

const USER = { id: 1, roles: [], permissions: [] };

before(async () => {
  ({ pool } = (await import('../src/db.js')).default);
  ({ calculateAndValidateSale } = await import('../src/services/invoiceCalc.js'));
  ({ validateSaleAvailability, applySaleDeltas } = await import('../src/services/stock.js'));
  ({ getRetailPrice, getRetailPriceForQuantity, selectRetailPriceForQuantity } =
    await import('../src/services/whatsappRetailPricing.js'));
});

after(async () => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

let seq = 0;
// Seed one TEST product with two live batches at different retail prices.
// `overrides` may change batch prices/expiries/qtys per test.
async function seedTwoBatchProduct(overrides = {}) {
  seq += 1;
  const pid = 900030 + seq;
  const a = { qty: 100, unit: 10.00, pack: 100.00, expiry: '2027-06-01', ...overrides.a };
  const b = { qty: 100, unit: 12.00, pack: 120.00, expiry: '2028-06-01', ...overrides.b };
  const product = {
    unit: 11.00, pack: 110.00, qty: a.qty + b.qty, packSize: 10,
    ...overrides.product,
  };
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, pack_size,
       unit_sale_price, pack_sale_price, quantity)
     VALUES (?, 'WATEST FEFO MULTI 10MG TAB', ?, ?, 1, 279, ?, ?, ?, ?)`,
    [pid, `WATEST-${pid}`, `WATEST${pid}`, product.packSize, product.unit, product.pack, product.qty]);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (?, ?, 'FEFO-A', ?, ?, ?, ?)`,
    [pid * 10 + 1, pid, a.expiry, a.qty, a.unit, a.pack]);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (?, ?, 'FEFO-B', ?, ?, ?, ?)`,
    [pid * 10 + 2, pid, b.expiry, b.qty, b.unit, b.pack]);
  const [[row]] = await pool.query('SELECT * FROM products WHERE id = ?', [pid]);
  return { pid, product: row, a, b };
}

async function batchQtys(pid) {
  const [rows] = await pool.query(
    'SELECT batch_number, quantity FROM batches WHERE product_id = ? ORDER BY id', [pid]);
  return Object.fromEntries(rows.map((r) => [r.batch_number, Number(r.quantity)]));
}

// The real POS sale for 150 units, as the POS form builds it: one row per
// batch (a row may not exceed its batch), each row priced at its batch's
// unit price (barcodes.js /barcodes/scan effectiveUnitSale + RetailForm
// FEFO auto-allocation ~1382-1395). Runs the actual sale functions the
// POST /sale-invoices route runs (saleInvoices.js:787 + 897 + 960).
async function runPosSale(pid, lines) {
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
    const qtys = await batchQtys(pid);
    const [[prod]] = await conn.query('SELECT quantity FROM products WHERE id = ?', [pid]);
    await conn.rollback();
    return { calc, qtys, productQty: Number(prod.quantity) };
  } finally {
    conn.release();
  }
}

// --- the POS truth ----------------------------------------------------------

test('POS: one line spanning two batches is REJECTED (422) — a line draws from one batch only', async () => {
  const { pid } = await seedTwoBatchProduct();
  const singleLine = [{
    product_id: pid, batch_number: 'FEFO-A', expiry: '2027-06-01',
    quantity: 150, price: 10.00, pack_price: 100.00, pack_size: 10, sale_type: 'retail',
  }];
  const calc = await calculateAndValidateSale({ items: singleLine, sale_type: 'retail' }, USER);
  assert.equal(calc.total, 1500, 'calc alone would charge 150 x 10.00 — but validation blocks it');
  const conn = await pool.getConnection();
  try {
    await assert.rejects(
      () => validateSaleAvailability(conn, calc.items, null,
        { user: USER, expiredOverride: false, canOverrideExpired: () => false }),
      (e) => {
        assert.equal(e.status, 422);
        const errs = JSON.stringify(e.body?.errors || {});
        assert.match(errs, /Insufficient stock in batch FEFO-A/);
        assert.match(errs, /Available: 100 units; requested: 150 units/);
        return true;
      });
  } finally { conn.release(); }
});

test('POS: 150 units across two batches is charged as TWO lines at TWO prices — total Rs 1,600', async () => {
  const { pid } = await seedTwoBatchProduct();
  const { calc, qtys, productQty } = await runPosSale(pid, [
    { product_id: pid, batch_number: 'FEFO-A', expiry: '2027-06-01', quantity: 100, price: 10.00, pack_price: 100.00, pack_size: 10, sale_type: 'retail' },
    { product_id: pid, batch_number: 'FEFO-B', expiry: '2028-06-01', quantity: 50, price: 12.00, pack_price: 120.00, pack_size: 10, sale_type: 'retail' },
  ]);
  assert.equal(calc.items.length, 2);
  assert.equal(calc.items[0].sub_total, 1000.00, 'batch A line: 100 x 10.00');
  assert.equal(calc.items[1].sub_total, 600.00, 'batch B line: 50 x 12.00');
  assert.equal(calc.total, 1600.00);
  assert.deepEqual(qtys, { 'FEFO-A': 0, 'FEFO-B': 50 }, 'stock pulled 100 from A + 50 from B');
  assert.equal(productQty, 50, '200 - 150 sold');
});

// --- the WhatsApp single-price quote vs the POS -----------------------------

test('WhatsApp single-price quote UNDERQUOTES the multi-batch sale (Rs 1,500 vs POS Rs 1,600)', async () => {
  const { pid, product } = await seedTwoBatchProduct();
  const quote = await getRetailPrice(pool, product);
  assert.deepEqual(
    { unit_price: quote.unit_price, pack_price: quote.pack_price, source: quote.source },
    { unit_price: 10.00, pack_price: 100.00, source: 'fefo_batch' },
    'quote uses the FIRST FEFO batch price only');
  // Engine total math (whatsappAutomation.js availableQty): unit request ->
  // unitPrice x requestedUnits.
  const waTotal = Math.round(150 * quote.unit_price * 100) / 100;
  assert.equal(waTotal, 1500.00);
  const { calc } = await runPosSale(pid, [
    { product_id: pid, batch_number: 'FEFO-A', expiry: '2027-06-01', quantity: 100, price: 10.00, pack_price: 100.00, pack_size: 10, sale_type: 'retail' },
    { product_id: pid, batch_number: 'FEFO-B', expiry: '2028-06-01', quantity: 50, price: 12.00, pack_price: 120.00, pack_size: 10, sale_type: 'retail' },
  ]);
  assert.equal(calc.total, 1600.00);
  assert.notEqual(waTotal, calc.total, 'single-price quote does NOT match the POS charge');
  assert.equal(calc.total - waTotal, 100.00, 'shortfall is exactly the 50 units x Rs 2.00 batch-B premium');
});

// --- the FEFO breakdown: WhatsApp total == POS total ------------------------

test('breakdown: 150 units across two batches totals Rs 1,600 — EQUAL to the POS charge', async () => {
  const { pid, product } = await seedTwoBatchProduct();
  const res = await getRetailPriceForQuantity(pool, product, 150);
  assert.equal(res.requested_units, 150);
  assert.equal(res.allocated_units, 150);
  assert.equal(res.uncovered_units, 0);
  assert.equal(res.fully_covered, true);
  assert.deepEqual(res.breakdown, [
    { batch_id: pid * 10 + 1, batch_number: 'FEFO-A', batch_expiry: '2027-06-01', units: 100, unit_price: 10.00, line_total: 1000.00, source: 'fefo_batch' },
    { batch_id: pid * 10 + 2, batch_number: 'FEFO-B', batch_expiry: '2028-06-01', units: 50, unit_price: 12.00, line_total: 600.00, source: 'fefo_batch' },
  ]);
  assert.equal(res.total, 1600.00);
  const { calc } = await runPosSale(pid, [
    { product_id: pid, batch_number: 'FEFO-A', expiry: '2027-06-01', quantity: 100, price: 10.00, pack_price: 100.00, pack_size: 10, sale_type: 'retail' },
    { product_id: pid, batch_number: 'FEFO-B', expiry: '2028-06-01', quantity: 50, price: 12.00, pack_price: 120.00, pack_size: 10, sale_type: 'retail' },
  ]);
  assert.equal(res.total, calc.total, 'breakdown total EQUALS the POS total');
});

test('breakdown: 15 packs (150 units, pack_size 10) priced via units also totals Rs 1,600', async () => {
  const { product } = await seedTwoBatchProduct();
  // Pack requests convert to units first (15 packs x 10 = 150 units); the
  // POS charges units x unit price, so the unit breakdown is the POS truth.
  const res = await getRetailPriceForQuantity(pool, product, 15 * 10);
  assert.equal(res.total, 1600.00);
  assert.equal(res.breakdown.length, 2);
});

// --- edge cases -------------------------------------------------------------

test('breakdown: single batch — one segment at the batch price (== single-price quote)', async () => {
  const { pid, product } = await seedTwoBatchProduct();
  const res = await getRetailPriceForQuantity(pool, product, 60);
  assert.deepEqual(res.breakdown, [
    { batch_id: pid * 10 + 1, batch_number: 'FEFO-A', batch_expiry: '2027-06-01', units: 60, unit_price: 10.00, line_total: 600.00, source: 'fefo_batch' },
  ]);
  assert.equal(res.total, 600.00);
  assert.equal(res.fully_covered, true);
  const quote = await getRetailPrice(pool, product);
  assert.equal(res.total, 60 * quote.unit_price, 'single-batch breakdown matches the existing quote');
});

test('breakdown: expired first batch is skipped — FEFO starts at the live batch', async () => {
  const { pid, product } = await seedTwoBatchProduct({ a: { expiry: '2020-01-01' } });
  const res = await getRetailPriceForQuantity(pool, product, 150);
  assert.deepEqual(res.breakdown, [
    { batch_id: pid * 10 + 2, batch_number: 'FEFO-B', batch_expiry: '2028-06-01', units: 100, unit_price: 12.00, line_total: 1200.00, source: 'fefo_batch' },
  ]);
  assert.equal(res.allocated_units, 100);
  assert.equal(res.uncovered_units, 50);
  assert.equal(res.fully_covered, false);
  assert.equal(res.total, 1200.00, 'total covers only the sellable 100 units');
  // The POS agrees: an expired batch cannot be sold without override, so
  // the sale can only draw the 100 live units.
  const { calc, qtys } = await runPosSale(pid, [
    { product_id: pid, batch_number: 'FEFO-B', expiry: '2028-06-01', quantity: 100, price: 12.00, pack_price: 120.00, pack_size: 10, sale_type: 'retail' },
  ]);
  assert.equal(calc.total, 1200.00);
  assert.deepEqual(qtys, { 'FEFO-A': 100, 'FEFO-B': 0 }, 'expired batch untouched');
  assert.equal(res.total, calc.total);
});

test('breakdown: batch price missing falls back to the product price (Rs 11.00)', async () => {
  const { pid, product } = await seedTwoBatchProduct({ a: { unit: null }, b: { unit: null } });
  const res = await getRetailPriceForQuantity(pool, product, 150);
  assert.deepEqual(
    res.breakdown.map((s) => ({ units: s.units, unit_price: s.unit_price, source: s.source })),
    [
      { units: 100, unit_price: 11.00, source: 'product' },
      { units: 50, unit_price: 11.00, source: 'product' },
    ]);
  assert.equal(res.total, 1650.00, '150 x stored product price 11.00');
  // POS with the same fallback: the scan endpoint falls back to the product
  // price when a batch price is missing (barcodes.js formatBatch).
  const { calc } = await runPosSale(pid, [
    { product_id: pid, batch_number: 'FEFO-A', expiry: '2027-06-01', quantity: 100, price: 11.00, pack_price: 110.00, pack_size: 10, sale_type: 'retail' },
    { product_id: pid, batch_number: 'FEFO-B', expiry: '2028-06-01', quantity: 50, price: 11.00, pack_price: 110.00, pack_size: 10, sale_type: 'retail' },
  ]);
  assert.equal(res.total, calc.total);
});

test('breakdown: no price anywhere — total null, segments report source none', async () => {
  const { product } = await seedTwoBatchProduct({
    a: { unit: null }, b: { unit: null }, product: { unit: null, pack: null },
  });
  const res = await getRetailPriceForQuantity(pool, product, 150);
  assert.equal(res.total, null);
  assert.ok(res.breakdown.every((s) => s.unit_price === null && s.line_total === null && s.source === 'none'));
  assert.equal(res.fully_covered, true, 'stock covers the request; only the price is missing');
});

test('breakdown: request exceeds live stock — partial allocation + uncovered units', async () => {
  const { product } = await seedTwoBatchProduct();
  const res = await getRetailPriceForQuantity(pool, product, 250);
  assert.equal(res.allocated_units, 200);
  assert.equal(res.uncovered_units, 50);
  assert.equal(res.fully_covered, false);
  assert.equal(res.total, 2200.00, '100 x 10.00 + 100 x 12.00 for the available 200 units');
});

test('breakdown: pure selector matches the DB-backed function (no I/O path)', () => {
  const product = { unit_sale_price: 11.00, pack_sale_price: 110.00 };
  const batches = [
    { id: 2, batch_number: 'FEFO-B', expiry_date: '2028-06-01', quantity: 100, unit_sale_price: 12.00 },
    { id: 1, batch_number: 'FEFO-A', expiry_date: '2027-06-01', quantity: 100, unit_sale_price: 10.00 },
  ];
  const res = selectRetailPriceForQuantity(product, batches, 150, '2026-12-09');
  assert.equal(res.total, 1600.00);
  assert.deepEqual(res.breakdown.map((s) => s.batch_number), ['FEFO-A', 'FEFO-B']);
});

test('breakdown: invalid quantity throws; bad conn/product throw TypeError', async () => {
  const { product } = await seedTwoBatchProduct();
  assert.throws(() => selectRetailPriceForQuantity(product, [], 0), /positive requested quantity/);
  assert.throws(() => selectRetailPriceForQuantity(product, [], -5), /positive requested quantity/);
  assert.throws(() => selectRetailPriceForQuantity(product, [], 'abc'), /positive requested quantity/);
  await assert.rejects(() => getRetailPriceForQuantity(null, product, 10), /conn.*\.query/);
  await assert.rejects(() => getRetailPriceForQuantity(pool, null, 10), /product with an id/);
});
