// WhatsApp stock + units — tests (Phase 2.1 Phase A, Worker B).
// Runs against a SCRATCH COPY of the test-DB file (see the match test file
// for the copy rules). TEST data only; no real WhatsApp sends.
// Real rows used: PANADOL TABLET 500MG (3116: qty 6773, pack 200),
// SERADEP TABLET 5MG (17217: qty 18, expired batch qty 8, pack 14),
// FUDIC CREAM H 15GM (10259: qty 1, expired batch qty 1, pack 1),
// BRUFEN 400MG TAB (6787: qty 0).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { prepareCatalogueDb } from './helpers/syntheticCatalogue.mjs';
const SOURCE_DB = path.join(os.homedir(), 'workspace', 'karobar-test-report', 'sqlite', 'karobar-real.sqlite');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-stock-'));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
// Real test-DB copy when present; synthetic catalogue otherwise
// (helpers/syntheticCatalogue.mjs) — never a load-time throw.
const { synthetic: SYNTHETIC_CATALOGUE } = prepareCatalogueDb(
  { sourceDb: SOURCE_DB, sqlitePath: SQLITE_PATH, scratchDir });

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;

let pool;
let getSellableStock;
let packsToUnits;
let unitsToPacks;
let validatePackSize;

before(async () => {
  ({ pool } = (await import('../src/db.js')).default);
  ({ getSellableStock } = (await import('../src/services/whatsappStock.js')).default);
  ({ packsToUnits, unitsToPacks, validatePackSize } = (await import('../src/services/whatsappUnits.js')).default);

  // Controlled stock fixture: qty 50, pack 10; expired batch 20, live batch 10.
  // Available must be 50 - 20 = 30 (the live batch qty is irrelevant — the
  // formula is products.quantity minus EXPIRED batch quantity only).
  await pool.query(
    `INSERT INTO products (id, name, product_code, barcode, category_id, brand_id, pack_size,
       unit_sale_price, pack_sale_price, quantity)
     VALUES (900011, 'WATEST STOCK 10MG TAB', 'WATEST-900011', 'WATEST900011', 1, 279, 10, 5.00, 50.00, 50)`);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (900011, 900011, 'EXP', '2020-01-01', 20, 5.00, 50.00)`);
  await pool.query(
    `INSERT INTO batches (id, product_id, batch_number, expiry_date, quantity, unit_sale_price, pack_sale_price)
     VALUES (900012, 900011, 'LIVE', '2030-01-01', 10, 5.00, 50.00)`);
});

after(async () => {
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// --- getSellableStock -------------------------------------------------------
test('stock: normal available stock (PANADOL 500MG: 6773 units, pack 200)', async () => {
  const m = await getSellableStock(pool, [3116]);
  assert.deepEqual(m.get(3116), {
    quantity: 6773, expired_qty: 0, available_units: 6773,
    available_packs: 33, pack_size: 200,
  });
});

test('stock: expired batches are excluded (SERADEP: 18 on hand, 8 expired)', async () => {
  const m = await getSellableStock(pool, [17217]);
  assert.deepEqual(m.get(17217), {
    quantity: 18, expired_qty: 8, available_units: 10,
    available_packs: 0, pack_size: 14,
  });
});

test('stock: fully expired stock is zero (FUDIC: 1 on hand, 1 expired)', async () => {
  const m = await getSellableStock(pool, [10259]);
  assert.deepEqual(m.get(10259), {
    quantity: 1, expired_qty: 1, available_units: 0,
    available_packs: 0, pack_size: 1,
  });
});

test('stock: zero stock (BRUFEN 400MG)', async () => {
  const m = await getSellableStock(pool, [6787]);
  assert.deepEqual(m.get(6787), {
    quantity: 0, expired_qty: 0, available_units: 0,
    available_packs: 0, pack_size: 250,
  });
});

test('stock: controlled fixture — only expired batches subtract', async () => {
  const m = await getSellableStock(pool, [900011]);
  assert.deepEqual(m.get(900011), {
    quantity: 50, expired_qty: 20, available_units: 30,
    available_packs: 3, pack_size: 10,
  });
});

test('stock: bulk lookup returns one entry per found product; unknown ids absent', async () => {
  const m = await getSellableStock(pool, [3116, 6787, 999999]);
  assert.equal(m.size, 2);
  assert.equal(m.has(999999), false);
  assert.deepEqual([...(await getSellableStock(pool, [])).keys()], []);
});

test('stock: service failure propagates — no fallback to products.quantity, no assumed zero', async () => {
  const failing = { query: async () => { throw new Error('boom-test-db-down'); } };
  await assert.rejects(() => getSellableStock(failing, [3116]), /boom-test-db-down/);
  await assert.rejects(() => getSellableStock(null, [3116]), /conn.*\.query/);
});

// --- pack <-> unit conversion ----------------------------------------------
test('units: packs to units (incl. fractional packs)', () => {
  assert.equal(packsToUnits(3, 200), 600);
  assert.equal(packsToUnits(1.5, 200), 300);
  assert.equal(packsToUnits(0, 200), 0);
  assert.equal(packsToUnits(2, 1), 2);
});

test('units: units to whole packs only (FLOOR — partial packs do not count)', () => {
  assert.equal(unitsToPacks(6773, 200), 33);
  assert.equal(unitsToPacks(400, 200), 2);
  assert.equal(unitsToPacks(250, 200), 1);
  assert.equal(unitsToPacks(199, 200), 0);
  assert.equal(unitsToPacks(0, 200), 0);
});

test('units: missing/invalid pack size throws — never silently defaults', () => {
  for (const bad of [0, -5, null, undefined, 'abc', NaN, 2.5, Infinity]) {
    assert.throws(() => packsToUnits(2, bad), /Invalid pack_size/, `packsToUnits(2, ${bad})`);
    assert.throws(() => unitsToPacks(100, bad), /Invalid pack_size/, `unitsToPacks(100, ${bad})`);
    assert.throws(() => validatePackSize(bad), /Invalid pack_size/);
  }
  assert.equal(validatePackSize('200'), 200, 'numeric strings are accepted');
  assert.equal(validatePackSize(200), 200);
});

test('units: negative / non-numeric quantities throw', () => {
  assert.throws(() => packsToUnits(-1, 200), /Invalid packs/);
  assert.throws(() => packsToUnits('abc', 200), /Invalid packs/);
  assert.throws(() => unitsToPacks(-5, 200), /Invalid units/);
  assert.throws(() => unitsToPacks(NaN, 200), /Invalid units/);
});
