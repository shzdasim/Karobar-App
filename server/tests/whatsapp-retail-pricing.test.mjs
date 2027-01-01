// WhatsApp retail pricing — tests (Phase 2.1 Phase A, Worker B).
// Runs against a SCRATCH COPY of the test-DB file (see the match test file
// for the copy rules). TEST data only; no real WhatsApp sends.
// Fixture rows use WATEST-* names and ids >= 900001 so they can never
// collide with real catalogue rows. Real rows used: PANADOL TABLET 500MG
// (id 3116, pack 200, unit 3.8146, pack 762.92) and BRUFEN 400MG TAB
// (id 6787, price 0, qty 0).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { prepareCatalogueDb } from './helpers/syntheticCatalogue.mjs';
const SOURCE_DB = path.join(os.homedir(), 'workspace', 'karobar-test-report', 'sqlite', 'karobar-real.sqlite');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-pricing-'));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
// Real test-DB copy when present; synthetic catalogue otherwise
// (helpers/syntheticCatalogue.mjs) — never a load-time throw.
const { synthetic: SYNTHETIC_CATALOGUE } = prepareCatalogueDb(
  { sourceDb: SOURCE_DB, sqlitePath: SQLITE_PATH, scratchDir });

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;

let pool;
let getRetailPrice;
let getRetailPrices;
let selectRetailPrice;

async function productRow(id) {
  const [rows] = await pool.query('SELECT * FROM products WHERE id = ?', [id]);
  return rows[0];
}

before(async () => {
  ({ pool } = (await import('../src/db.js')).default);
  ({ getRetailPrice, getRetailPrices, selectRetailPrice } = (await import('../src/services/whatsappRetailPricing.js')).default);

  // WATEST FEFO product: product prices 5.00 / 50.00, wholesale 1.00 / 100.00
  // (deliberately different from retail). Three batches: one expired with
  // absurd prices (must be ignored), the FEFO batch, one later batch.
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, formulation, pack_size,
       unit_sale_price, pack_sale_price, whole_sale_unit_price, whole_sale_pack_price, quantity)
     VALUES (900001, 'WATEST FEFO 100MG TAB', 'WATEST-900001', 'WATEST900001', 1, 279, 'Test Formulation',
       10, 5.00, 50.00, 1.00, 100.00, 200)`);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (900001, 900001, 'EXP', '2020-01-01', 100, 99.00, 990.00)`);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (900002, 900001, 'FEFO', '2030-01-01', 50, 7.50, 80.00)`);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (900003, 900001, 'LATER', '2031-01-01', 50, 8.00, 90.00)`);

  // WATEST PACKFALLBACK: FEFO batch sets a unit price but no pack price —
  // the pack price must fall back to the PRODUCT's stored pack price.
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, formulation, pack_size,
       unit_sale_price, pack_sale_price, quantity)
     VALUES (900002, 'WATEST PACKFALLBACK 50MG TAB', 'WATEST-900002', 'WATEST900002', 1, 279, 'Test Formulation',
       10, 5.00, 60.00, 100)`);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (900004, 900002, 'FEFO', '2030-06-01', 20, 6.00, 0)`);

  // WATEST invalid prices: negative unit / zero pack; non-numeric unit.
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, pack_size,
       unit_sale_price, pack_sale_price, quantity)
     VALUES (900003, 'WATEST NEGPRICE 10MG TAB', 'WATEST-900003', 'WATEST900003', 1, 279, 10, -5, 0, 10)`);
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, pack_size,
       unit_sale_price, pack_sale_price, quantity)
     VALUES (900004, 'WATEST BADPRICE 10MG TAB', 'WATEST-900004', 'WATEST900004', 1, 279, 10, 'abc', NULL, 10)`);

  // WATEST UNBATCHED: no batches at all, and one with only an expired batch
  // but unbatched quantity (quantity 100, expired batch qty 10).
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, pack_size,
       unit_sale_price, pack_sale_price, quantity)
     VALUES (900005, 'WATEST UNBATCHED 10MG TAB', 'WATEST-900005', 'WATEST900005', 1, 279, 10, 4.00, 40.00, 100)`);
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, pack_size,
       unit_sale_price, pack_sale_price, quantity)
     VALUES (900006, 'WATEST UNBATCHED2 10MG TAB', 'WATEST-900006', 'WATEST900006', 1, 279, 10, 4.00, 40.00, 100)`);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (900006, 900006, 'EXP', '2020-01-01', 10, 99.00, 990.00)`);

  // A customer wholesale override that WhatsApp must IGNORE: customer 20
  // (ABDUL WAHID) gets Panadol at a Rs 1.00 pack price on the Booker path.
  await pool.query(
    `INSERT INTO customer_whole_sale_prices (id, customer_id, product_id, pack_price)
     VALUES (900001, 20, 3116, 1.00)`);
});

after(async () => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('pricing: retail unit price from the product row (no batches)', async () => {
  const r = await getRetailPrice(pool, await productRow(3116));
  assert.equal(r.unit_price, 3.8146);
  assert.equal(r.source, 'product');
  assert.equal(r.batch_id, null);
  assert.equal(r.batch_expiry, null);
});

test('pricing: stored retail pack price — NEVER unit x pack_size', async () => {
  const r = await getRetailPrice(pool, await productRow(3116));
  assert.equal(r.pack_price, 762.92);
  assert.notEqual(r.pack_price, 762.00, '3.81 x 200 would be 762.00 — the stored pack price is 762.92');
  // The trap is the ROUNDED unit price: 3.8146 rounds to 3.81, and
  // 3.81 x 200 = 762.00, not the stored 762.92.
  assert.notEqual(r.pack_price, Math.round(r.unit_price * 100) / 100 * 200);
});

test('pricing: FEFO batch retail price wins (expired + later batches ignored)', async () => {
  const r = await getRetailPrice(pool, await productRow(900001));
  assert.equal(r.unit_price, 7.5);
  assert.equal(r.pack_price, 80.00);
  assert.notEqual(r.pack_price, 75.00, '7.50 x 10 would be 75.00 — the stored batch pack price is 80.00');
  assert.equal(r.source, 'fefo_batch');
  assert.equal(r.batch_id, 900002);
  assert.equal(r.batch_expiry, '2030-01-01');
});

test('pricing: FEFO batch pack price falls back to the product pack price', async () => {
  const r = await getRetailPrice(pool, await productRow(900002));
  assert.equal(r.unit_price, 6.00);
  assert.equal(r.pack_price, 60.00);
  assert.equal(r.source, 'fefo_batch');
  assert.equal(r.batch_id, 900004);
});

test('pricing: missing retail price (BRUFEN 400MG, price 0) is null + source none', async () => {
  const r = await getRetailPrice(pool, await productRow(6787));
  assert.equal(r.unit_price, null);
  assert.equal(r.pack_price, null);
  assert.equal(r.source, 'none');
});

test('pricing: invalid retail prices (negative, non-numeric) are null + source none', async () => {
  const neg = await getRetailPrice(pool, await productRow(900003));
  assert.equal(neg.unit_price, null);
  assert.equal(neg.pack_price, null);
  assert.equal(neg.source, 'none');
  const bad = await getRetailPrice(pool, await productRow(900004));
  assert.equal(bad.unit_price, null);
  assert.equal(bad.pack_price, null);
  assert.equal(bad.source, 'none');
});

test('pricing: unbatched stock uses product prices (source product)', async () => {
  const r = await getRetailPrice(pool, await productRow(900005));
  assert.deepEqual(r, { unit_price: 4, pack_price: 40, source: 'product', batch_id: null, batch_expiry: null });
  const r2 = await getRetailPrice(pool, await productRow(900006));
  assert.equal(r2.unit_price, 4);
  assert.equal(r2.pack_price, 40);
  assert.equal(r2.source, 'product');
  assert.equal(r2.batch_id, null);
});

test('pricing: wholesale prices differ from retail — retail is returned', async () => {
  // WATEST FEFO product: wholesale unit 1.00 / pack 100.00, retail 5.00 / 50.00.
  const r = await getRetailPrice(pool, await productRow(900001));
  assert.equal(r.unit_price, 7.5, 'FEFO retail unit, not wholesale 1.00');
  assert.equal(r.pack_price, 80.00, 'FEFO retail pack, not wholesale 100.00');
});

test('pricing: a customer wholesale override in customer_whole_sale_prices is IGNORED', async () => {
  const [rows] = await pool.query(
    'SELECT pack_price FROM customer_whole_sale_prices WHERE customer_id = 20 AND product_id = 3116');
  assert.equal(rows.length, 1, 'the override row must exist for this test to mean anything');
  assert.equal(Number(rows[0].pack_price), 1.00);
  const r = await getRetailPrice(pool, await productRow(3116));
  assert.equal(r.pack_price, 762.92);
  assert.equal(r.unit_price, 3.8146);
});

test('pricing: the module never touches wholesale code (static check)', () => {
  const src = fs.readFileSync(new URL('../src/services/whatsappRetailPricing.js', import.meta.url), 'utf8');
  // Strip // comments: the header documents the ban by name, the CODE must
  // not contain it.
  const code = src.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(!code.includes('resolveBookerPrice'), 'must never call resolveBookerPrice');
  assert.ok(!code.includes('whole_sale'), 'must never read a wholesale column');
  assert.ok(!code.includes('customer_whole_sale_prices'), 'must never read customer overrides');
});

test('pricing: bulk getRetailPrices answers in one batch query', async () => {
  const m = await getRetailPrices(pool, [await productRow(3116), await productRow(6787)]);
  assert.equal(m.size, 2);
  assert.equal(m.get(3116).pack_price, 762.92);
  assert.equal(m.get(6787).source, 'none');
  assert.deepEqual([...(await getRetailPrices(pool, [])).keys()], []);
});

test('pricing: pure selectRetailPrice sorts batches FEFO regardless of input order', () => {
  const product = { unit_sale_price: 5, pack_sale_price: 50, quantity: 100 };
  const batches = [
    { id: 3, expiry_date: '2031-01-01', quantity: 10, unit_sale_price: 8, pack_sale_price: 90 },
    { id: 1, expiry_date: '2020-01-01', quantity: 10, unit_sale_price: 99, pack_sale_price: 990 },
    { id: 2, expiry_date: '2030-01-01', quantity: 10, unit_sale_price: 7.5, pack_sale_price: 80 },
  ];
  const r = selectRetailPrice(product, batches, '2026-12-09');
  assert.equal(r.batch_id, 2);
  assert.equal(r.unit_price, 7.5);
  assert.equal(r.pack_price, 80);
});

test('pricing: a conn without .query() and a product without id both throw', async () => {
  await assert.rejects(() => getRetailPrice(null, { id: 3116 }), /conn.*\.query/);
  await assert.rejects(() => getRetailPrice(pool, {}), /product.*id/);
});
