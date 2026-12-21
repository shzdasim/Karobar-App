// Perf Batch 5 Lane 3 (backend): FTS5 product search, read-only
// report worker, PRAGMA optimize. Gates:
//  1. FTS on/off equivalence: /products/search and /products index
//     return byte-identical rows (ids, order, totals, quantity) for
//     multi-word, partial, Urdu, empty, wildcard and weird-char
//     queries on 5,000 seeded products. FTS only narrows candidates;
//     the LIKE predicate still decides.
//  2. Trigger sync: insert/rename/brand-rename/delete are reflected;
//     quantity-only update does not need (or break) the index.
//  3. Fallback: dropping the FTS table mid-process still answers
//     correctly via LIKE and re-ensures on the next search.
//  4. Worker: outstanding-aging via worker deep-equals inline;
//     kill switch and MySQL-mode selection stay inline; product
//     search stays fast while a heavy aging runs in the worker.
//  5. PRAGMA optimize runs bounded (analysis_limit) without error.
// Scratch SQLite only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3986;
const scratchDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `perf-batch5-backend-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
delete process.env.KAROBAR_DISABLE_PRODUCT_FTS;
delete process.env.KAROBAR_DISABLE_REPORT_WORKER;

let server; let token; let pool;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname) {
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { headers: { Authorization: `Bearer ${token}` } });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  ({ pool } = require('../src/db.js'));
  const mod = await import('../src/index.js');
  server = mod.server || mod.default?.server;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
      if (r.ok) break;
    } catch { /* retry */ }
    await sleep(200);
  }
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  token = (await login.json()).token;
  assert.ok(token, 'admin login');

  // ---- 5,000 representative products + special rows ----
  const raw = pool.__sqlite.raw();
  raw.exec('BEGIN');
  const insB = raw.prepare('INSERT OR IGNORE INTO brands (id, name) VALUES (?, ?)');
  const insC = raw.prepare('INSERT OR IGNORE INTO categories (id, name) VALUES (?, ?)');
  const insS = raw.prepare('INSERT OR IGNORE INTO suppliers (id, name) VALUES (?, ?)');
  for (let i = 1; i <= 60; i++) insB.run(1000 + i, `Brand${i} Pharma`);
  for (let i = 1; i <= 40; i++) insC.run(1000 + i, `Category ${i}`);
  for (let i = 1; i <= 80; i++) insS.run(1000 + i, `Supplier ${i} Distributors`);
  const bases = ['Panadol', 'Brufen', 'Augmentin', 'Flagyl', 'Omeprazole', 'Cetirizine',
    'Amoxicillin', 'Paracetamol', 'Ibuprofen', 'Metformin', 'Amlodipine', 'Losartan',
    'Atorvastatin', 'Salbutamol', 'Diclofenac', 'Ciprofloxacin', 'Azithromycin',
    'Esomeprazole', 'Domperidone', 'Loratadine'];
  const forms = ['Tablet', 'Capsule', 'Syrup', 'Injection', 'Cream', 'Drops', 'Suspension'];
  const gens = ['Paracetamol 500mg', 'Ibuprofen 400mg', 'Amoxicillin + Clavulanate 625mg',
    'Metronidazole 400mg', 'Omeprazole 20mg', 'Cetirizine 10mg', 'Co-Amoxiclav 375mg',
    'Vitamin D3 1000IU'];
  const insP = raw.prepare(`INSERT INTO products
    (product_code, name, formulation, pack_size, quantity, unit_sale_price, pack_sale_price,
     category_id, brand_id, supplier_id, rack, barcode, narcotic)
    VALUES (?, ?, ?, 10, ?, 5, 50, ?, ?, ?, ?, ?, 'no')`);
  for (let i = 1; i <= 5000; i++) {
    insP.run(`B5-${i}`, `${bases[i % 20]} ${forms[i % 7]} ${100 + (i % 900)}mg ${i}`,
      gens[i % 8], i % 500, 1001 + (i % 40), 1001 + (i % 60), 1001 + (i % 80),
      `R${i % 30}`, `B5BC${100000 + i}`);
  }
  insP.run('B5-X1', 'Extra Panadol Forte', 'Paracetamol 665mg', 7, 1001, 1001, 1001, 'A1', 'B5BC999001');
  insP.run('B5-X2', 'پیناڈول ٹیبلٹ', 'Paracetamol', 3, 1001, 1001, 1001, 'A1', 'B5BC999002');
  insP.run('B5-X3', "O'Brien Vit. D Drops", 'Cholecalciferol', 9, 1001, 1001, 1001, 'A1', 'B5BC999003');
  insP.run('B5-X4', 'Panadol_Underscore %Special', 'Paracetamol', 1, 1001, 1001, 1001, 'A1', 'B5BC999004');
  raw.exec('COMMIT');

  // ---- aging data: parties + heavy-ish ledger history ----
  raw.exec('BEGIN');
  const insCust = raw.prepare(
    "INSERT INTO customers (name, phone, credit_limit, credit_days, credit_status) VALUES (?, '0300', 100000, 30, 'active')");
  const insLed = raw.prepare(`INSERT INTO customer_ledgers
    (customer_id, entry_date, entry_type, is_manual, invoice_total, total_received,
     credited_amount, due_date, money_direction)
    VALUES (?, ?, ?, 0, ?, ?, ?, ?, 'received')`);
  for (let c = 0; c < 40; c++) {
    const cid = Number(insCust.run(`B5 CUST ${c}`).lastInsertRowid);
    for (let i = 0; i < 250; i++) {
      const month = String((i % 12) + 1).padStart(2, '0');
      if (i % 3 === 2) {
        insLed.run(cid, `2025-${month}-15`, 'payment', 0, 0, 100 + (i % 50), null);
      } else {
        insLed.run(cid, `2025-${month}-10`, 'invoice', 500 + (i % 97), i % 40, 0, `2025-${month}-25`);
      }
    }
  }
  raw.exec('COMMIT');
});

after(async () => {
  try { await require('../src/services/reportWorker.js').shutdownReportWorker(); } catch { /* noop */ }
  if (server) await new Promise((r) => server.close(r));
  try { await pool.end(); } catch { /* noop */ }
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

const QUERIES = ['pan', 'panadol', 'Panadol Tablet', 'para', 'metformin tab', 'xyzqq',
  'brand1', 'supplier 3', '500mg', 'پینا', 'پیناڈول ٹی', "o'brien", 'vit. d', 'co-amox',
  'pa', 'p', '', 'pan%', 'pan_dol', '%', '_', 'panadol extra', 'EXTRA', 'b5-',
  'category 1', 'r1', 'a+b', '"pan"', 'pan\\', '  pan  '];

test('FTS equivalence: /products/search identical with FTS on vs off', async () => {
  const fts = require('../src/services/productSearchFts.js');
  assert.equal(await fts.ensureProductFts(pool), true, 'FTS ensures on scratch DB');
  for (const q of QUERIES) {
    const pathQ = `/api/products/search?q=${encodeURIComponent(q)}&limit=30`;
    delete process.env.KAROBAR_DISABLE_PRODUCT_FTS;
    const on = await api(pathQ);
    process.env.KAROBAR_DISABLE_PRODUCT_FTS = '1';
    const off = await api(pathQ);
    delete process.env.KAROBAR_DISABLE_PRODUCT_FTS;
    assert.equal(on.status, 200, `search '${q}' status`);
    assert.deepEqual(on.json, off.json, `search '${q}' FTS vs LIKE`);
  }
});

test('FTS equivalence: /products index identical with FTS on vs off', async () => {
  for (const q of QUERIES) {
    const pathQ = `/api/products?q=${encodeURIComponent(q)}&per_page=25&page=1`;
    delete process.env.KAROBAR_DISABLE_PRODUCT_FTS;
    const on = await api(pathQ);
    process.env.KAROBAR_DISABLE_PRODUCT_FTS = '1';
    const off = await api(pathQ);
    delete process.env.KAROBAR_DISABLE_PRODUCT_FTS;
    assert.equal(on.status, 200, `index '${q}' status`);
    assert.deepEqual(on.json, off.json, `index '${q}' FTS vs LIKE`);
  }
  // Page 2 + combined filter stay identical too.
  const p2 = '/api/products?q=pan&per_page=25&page=2';
  const on = await api(p2);
  process.env.KAROBAR_DISABLE_PRODUCT_FTS = '1';
  const off = await api(p2);
  delete process.env.KAROBAR_DISABLE_PRODUCT_FTS;
  assert.deepEqual(on.json, off.json, 'index page 2');
});

test('FTS trigger sync: insert, rename, brand rename, delete, qty-only update', async () => {
  const raw = pool.__sqlite.raw();
  raw.prepare(`INSERT INTO products (product_code, name, formulation, pack_size, quantity,
    category_id, brand_id, supplier_id, barcode, narcotic)
    VALUES ('B5-SYNC', 'Zzsyncprod Tablet', 'Syncgen', 10, 5, 1001, 1001, 1001, 'B5BCSYNC', 'no')`).run();
  let r = await api('/api/products/search?q=zzsyncprod');
  assert.equal(r.json.length, 1, 'insert indexed');
  assert.equal(Number(r.json[0].quantity), 5);

  // Quantity-only update (the sale path): result + quantity exact.
  raw.prepare("UPDATE products SET quantity = 42 WHERE product_code = 'B5-SYNC'").run();
  r = await api('/api/products/search?q=zzsyncprod');
  assert.equal(Number(r.json[0].quantity), 42, 'quantity exact after qty-only update');

  raw.prepare("UPDATE products SET name = 'Zzrenamed Tablet' WHERE product_code = 'B5-SYNC'").run();
  r = await api('/api/products/search?q=zzrenamed');
  assert.equal(r.json.length, 1, 'rename indexed');
  r = await api('/api/products/search?q=zzsyncprod');
  assert.equal(r.json.length, 0, 'old name gone');

  // Brand rename flows into index search (brand leg).
  raw.prepare("UPDATE brands SET name = 'Zzbrandnew Pharma' WHERE id = 1001").run();
  r = await api('/api/products?q=zzbrandnew&per_page=5');
  assert.ok(r.json.total > 0, 'brand rename indexed');
  raw.prepare("UPDATE brands SET name = 'Brand1 Pharma' WHERE id = 1001").run();

  raw.prepare("DELETE FROM products WHERE product_code = 'B5-SYNC'").run();
  r = await api('/api/products/search?q=zzrenamed');
  assert.equal(r.json.length, 0, 'delete removed');
});

test('FTS fallback: table dropped mid-process -> LIKE answers, then re-ensures', async () => {
  const raw = pool.__sqlite.raw();
  raw.exec('DROP TABLE products_fts');
  const r = await api('/api/products/search?q=panadol&limit=5');
  assert.equal(r.status, 200);
  assert.ok(r.json.length > 0, 'LIKE fallback answered');
  // Next eligible search re-created the index (noteFtsError reset).
  const r2 = await api('/api/products?q=panadol&per_page=5');
  assert.equal(r2.status, 200);
  assert.ok(r2.json.total > 0);
  const [[row]] = await pool.query(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='products_fts'");
  assert.equal(Number(row.n), 1, 'FTS re-ensured after drop');
});

test('worker aging deep-equals inline; kill switch stays inline', async () => {
  const reportWorker = require('../src/services/reportWorker.js');
  await reportWorker._resetForTest();
  const args = { asOf: '2026-01-15', agingBy: 'due_date' };
  const inlineSvc = require('../src/services/outstandingAging.js')
    .createOutstandingAging((sql, p) => pool.query(sql, p));
  const inline = await inlineSvc.buildOutstandingAging(args);
  const viaWorker = await reportWorker.runOutstandingAging(args, inlineSvc.buildOutstandingAging);
  assert.deepEqual(viaWorker, inline, 'worker == inline (due_date)');
  assert.ok(reportWorker._stats().workerRuns >= 1, 'worker actually ran');
  assert.equal(reportWorker._stats().fallbacks, 0, 'no fallback on healthy worker');

  const args2 = { asOf: '2025-08-01', agingBy: 'invoice_date' };
  const inline2 = await inlineSvc.buildOutstandingAging(args2);
  const viaWorker2 = await reportWorker.runOutstandingAging(args2, inlineSvc.buildOutstandingAging);
  assert.deepEqual(viaWorker2, inline2, 'worker == inline (invoice_date)');

  process.env.KAROBAR_DISABLE_REPORT_WORKER = '1';
  const beforeRuns = reportWorker._stats().workerRuns;
  const viaKill = await reportWorker.runOutstandingAging(args, inlineSvc.buildOutstandingAging);
  delete process.env.KAROBAR_DISABLE_REPORT_WORKER;
  assert.deepEqual(viaKill, inline, 'kill switch == inline');
  assert.equal(reportWorker._stats().workerRuns, beforeRuns, 'kill switch did not use worker');

  // Endpoint (worker-backed) agrees with inline summary.
  const r = await api('/api/reports/outstanding-aging?as_of=2026-01-15&per_page=5');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.summary, inline.summary, 'endpoint summary == inline');
});

test('worker timeout falls back inline and marks worker broken', async () => {
  const reportWorker = require('../src/services/reportWorker.js');
  await reportWorker._resetForTest();
  process.env.KAROBAR_REPORT_WORKER_TIMEOUT_MS = '1';
  const inlineSvc = require('../src/services/outstandingAging.js')
    .createOutstandingAging((sql, p) => pool.query(sql, p));
  const args = { asOf: '2026-01-15', agingBy: 'due_date' };
  const data = await reportWorker.runOutstandingAging(args, inlineSvc.buildOutstandingAging);
  delete process.env.KAROBAR_REPORT_WORKER_TIMEOUT_MS;
  assert.ok(data.summary.customers.total > 0, 'fallback produced real data');
  assert.ok(reportWorker._stats().timeouts >= 1, 'timeout recorded');
  assert.equal(reportWorker._stats().broken, true, 'broken after timeout (no respawn loop)');
  await reportWorker._resetForTest();
});

test('counter search stays responsive while heavy aging runs in worker', async () => {
  const reportWorker = require('../src/services/reportWorker.js');
  await reportWorker._resetForTest();
  // Warm worker + FTS.
  await api('/api/reports/outstanding-aging?as_of=2026-01-15&per_page=1');
  await api('/api/products/search?q=panadol&limit=5');
  const agingPromise = api('/api/reports/outstanding-aging?as_of=2026-01-15&per_page=1');
  const t0 = performance.now();
  const search = await api('/api/products/search?q=panadol&limit=30');
  const searchMs = performance.now() - t0;
  const aging = await agingPromise;
  assert.equal(search.status, 200);
  assert.equal(aging.status, 200);
  assert.ok(searchMs < 250, `search beside worker aging took ${searchMs.toFixed(1)}ms`);
});

test('PRAGMA optimize: bounded, runs clean, maintenance timers arm/stop', async () => {
  const maint = require('../src/services/dbMaintenance.js');
  const [[lim]] = await pool.query('PRAGMA analysis_limit');
  assert.equal(Number(lim.analysis_limit), 1000, 'analysis_limit set on connection');
  const ms = await maint.runOptimize(pool, 'test');
  assert.ok(ms !== null && ms < 5000, `optimize ran in ${ms}ms`);
  assert.equal(maint._lastRun().reason, 'test');
  maint.startDbMaintenance(pool);
  assert.equal(maint._timersActive(), true);
  maint.stopDbMaintenance();
  assert.equal(maint._timersActive(), false);
  process.env.KAROBAR_DISABLE_DB_OPTIMIZE = '1';
  assert.equal(await maint.runOptimize(pool, 'test-off'), null, 'kill switch');
  delete process.env.KAROBAR_DISABLE_DB_OPTIMIZE;
});
