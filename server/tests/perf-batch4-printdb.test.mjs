// Perf Batch 4 lane D (audit Q13 print, M4 statement cache, M13
// duplicate indexes): pooled print window + settings cache, prepared-
// statement cache in db-sqlite, strict prefix-duplicate index drops.
// Behaviour/output must be identical — only reuse/caching/index count
// change. Scratch SQLite only; no real printer (print pool is unit-
// tested with a fake window factory).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `perf-batch4-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;

let pool;
before(() => {
  ({ pool } = require('../src/db-sqlite.js'));
});
after(async () => {
  await pool.end().catch(() => {});
  fs.rmSync(scratchDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// M4: prepared-statement cache
// ---------------------------------------------------------------------------

test('stmt cache: repeat queries hit, params still bind per call', async () => {
  await pool.query('CREATE TABLE t_items (id INTEGER PRIMARY KEY, name TEXT, qty REAL)');
  await pool.query('INSERT INTO t_items (name, qty) VALUES (?, ?)', ['a', 1]);
  await pool.query('INSERT INTO t_items (name, qty) VALUES (?, ?)', ['b', 2]);
  const beforeStats = pool.__sqlite.stmtCacheStats();
  const [r1] = await pool.query('SELECT * FROM t_items WHERE id = ?', [1]);
  const [r2] = await pool.query('SELECT * FROM t_items WHERE id = ?', [2]);
  const [r3] = await pool.query('SELECT * FROM t_items WHERE id = ?', [1]);
  assert.equal(r1[0].name, 'a');
  assert.equal(r2[0].name, 'b');
  assert.deepEqual(r3, r1);
  const afterStats = pool.__sqlite.stmtCacheStats();
  assert.ok(afterStats.hits > beforeStats.hits, 'cache hits recorded');
});

test('stmt cache: MySQL-dialect SQL translates once, results identical', async () => {
  const sql = 'SELECT * FROM t_items WHERE id = ? FOR UPDATE';
  const [a] = await pool.query(sql, [1]);
  const [b] = await pool.query(sql, [2]);
  assert.equal(a[0].name, 'a');
  assert.equal(b[0].name, 'b');
  const [now] = await pool.query('SELECT NOW() AS n');
  const [now2] = await pool.query('SELECT NOW() AS n');
  assert.ok(now[0].n && now2[0].n);
});

test('stmt cache: DDL invalidates cached plans and translations', async () => {
  await pool.query('SELECT id, name FROM t_items');
  await pool.query('ALTER TABLE t_items ADD COLUMN extra TEXT');
  // New column must be visible immediately (no stale plan/translation).
  await pool.query("UPDATE t_items SET extra = 'x' WHERE id = 1");
  const [rows] = await pool.query('SELECT extra FROM t_items WHERE id = 1');
  assert.equal(rows[0].extra, 'x');
  const stats = pool.__sqlite.stmtCacheStats();
  assert.ok(stats.size >= 1);
});

test('stmt cache: upsert insertId parity preserved through cache', async () => {
  await pool.query('CREATE TABLE t_roles (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
  const [ins] = await pool.query(
    'INSERT INTO t_roles (name) VALUES (?) ON DUPLICATE KEY UPDATE name = VALUES(name)', ['admin']);
  assert.ok(ins.insertId > 0);
  const [upd] = await pool.query(
    'INSERT INTO t_roles (name) VALUES (?) ON DUPLICATE KEY UPDATE name = VALUES(name)', ['admin']);
  assert.equal(upd.insertId, 0, 'update path reports insertId 0 (MySQL parity)');
});

test('stmt cache: execution error evicts, next call re-prepares cleanly', async () => {
  await assert.rejects(
    async () => { await pool.query('INSERT INTO t_roles (name) VALUES (?)', ['admin']); },
    (e) => e.code === 'ER_DUP_ENTRY');
  const [ok] = await pool.query('INSERT INTO t_roles (name) VALUES (?)', ['cashier']);
  assert.ok(ok.insertId > 0);
  // Missing table: prepare error must not poison the cache.
  await assert.rejects(
    async () => { await pool.query('SELECT * FROM t_missing_table'); },
    (e) => e.code === 'ER_NO_SUCH_TABLE');
  await pool.query('CREATE TABLE t_missing_table (id INTEGER)');
  const [rows] = await pool.query('SELECT * FROM t_missing_table');
  assert.deepEqual(rows, []);
});

test('stmt cache: transactions and nested savepoints with cached statements', async () => {
  const conn = await pool.getConnection();
  await conn.beginTransaction();
  await pool.query('INSERT INTO t_items (name, qty) VALUES (?, ?)', ['tx1', 1]);
  const inner = await pool.getConnection();
  await inner.beginTransaction(); // savepoint
  await pool.query('INSERT INTO t_items (name, qty) VALUES (?, ?)', ['tx2', 2]);
  await inner.rollback(); // rollback to savepoint
  await conn.commit();
  const [rows] = await pool.query(
    "SELECT name FROM t_items WHERE name IN ('tx1', 'tx2') ORDER BY name");
  assert.deepEqual(rows.map((r) => r.name), ['tx1']);
  // Full rollback discards cached-statement writes too.
  await conn.beginTransaction();
  await pool.query('INSERT INTO t_items (name, qty) VALUES (?, ?)', ['tx3', 3]);
  await conn.rollback();
  const [gone] = await pool.query("SELECT COUNT(*) AS n FROM t_items WHERE name = 'tx3'");
  assert.equal(gone[0].n, 0);
});

test('stmt cache: bounded LRU under dynamic SQL churn', async () => {
  for (let i = 0; i < 700; i++) {
    await pool.query(`SELECT ${i} AS v${i}`);
  }
  const stats = pool.__sqlite.stmtCacheStats();
  assert.ok(stats.size <= stats.max, `size ${stats.size} <= max ${stats.max}`);
  // Hot query still correct after churn.
  const [rows] = await pool.query('SELECT * FROM t_items WHERE id = ?', [1]);
  assert.equal(rows[0].name, 'a');
});

test('stmt cache: pool.end clears cache, reopen (restore swap) works', async () => {
  await pool.end();
  assert.equal(pool.__sqlite.stmtCacheStats().size, 0);
  const [rows] = await pool.query('SELECT * FROM t_items WHERE id = ?', [1]);
  assert.equal(rows[0].name, 'a');
});

// ---------------------------------------------------------------------------
// Q13: print window pool + settings cache + ready signal (fake windows;
// real-printer output is unproven here — templates/options untouched)
// ---------------------------------------------------------------------------

const {
  createPrintWindowPool, waitForPrintReady,
  sqliteFileFingerprint, createPrinterSettingsCache,
} = require('../../electron/printPool.cjs');

function fakeWindowFactory() {
  const created = [];
  const createWindow = (partitionKey, widthHint) => {
    const listeners = {};
    const win = {
      partitionKey,
      size: [widthHint, 1100],
      destroyed: false,
      closed: false,
      loads: [],
      webContents: {
        destroyed: false,
        isDestroyed() { return this.destroyed; },
        once(ev, fn) { (listeners[ev] ||= []).push(fn); },
        emit(ev) { (listeners[ev] || []).forEach((fn) => fn()); },
      },
      isDestroyed() { return this.destroyed; },
      getSize() { return this.size; },
      setSize(w, h) { this.size = [w, h]; },
      loadURL(url) { this.loads.push(url); return Promise.resolve(); },
      once(ev, fn) { (listeners[ev] ||= []).push(fn); },
      close() { this.closed = true; this.destroyed = true; },
    };
    created.push(win);
    return win;
  };
  return { created, createWindow };
}

test('print pool: sequential prints reuse one window, blanked between jobs', async () => {
  const { created, createWindow } = fakeWindowFactory();
  const poolW = createPrintWindowPool({ createWindow, maxIdle: 1 });
  const w1 = await poolW.acquire('standalone', 900);
  await w1.loadURL('http://127.0.0.1/print/sale/1');
  assert.equal(poolW.release('standalone', w1), 'parked');
  assert.equal(w1.loads.at(-1), 'about:blank', 'document dropped on release');
  const w2 = await poolW.acquire('standalone', 380);
  assert.equal(w2, w1, 'same window reused');
  assert.deepEqual(w2.size, [380, 1100], 'resized to thermal width before load');
  assert.equal(created.length, 1);
  poolW.release('standalone', w2);
});

test('print pool: partitions never share a window', async () => {
  const { created, createWindow } = fakeWindowFactory();
  const poolW = createPrintWindowPool({ createWindow, maxIdle: 1 });
  const a = await poolW.acquire('standalone', 900);
  poolW.release('standalone', a);
  const b = await poolW.acquire('terminal', 900);
  assert.notEqual(b, a);
  assert.equal(created.length, 2);
  poolW.release('terminal', b);
  assert.equal(poolW.idleCount('standalone'), 1);
  assert.equal(poolW.idleCount('terminal'), 1);
});

test('print pool: concurrent prints overflow, extra window destroyed on release', async () => {
  const { created, createWindow } = fakeWindowFactory();
  const poolW = createPrintWindowPool({ createWindow, maxIdle: 1 });
  const a = await poolW.acquire('standalone', 900);
  const b = await poolW.acquire('standalone', 900); // concurrent
  assert.notEqual(a, b);
  assert.equal(poolW.release('standalone', a), 'parked');
  assert.equal(poolW.release('standalone', b), 'destroyed');
  assert.equal(b.closed, true);
  assert.equal(created.length, 2);
});

test('print pool: crashed or destroyed parked window is never reused', async () => {
  const { created, createWindow } = fakeWindowFactory();
  const poolW = createPrintWindowPool({ createWindow, maxIdle: 1 });
  const a = await poolW.acquire('standalone', 900);
  poolW.release('standalone', a);
  a.webContents.emit('render-process-gone');
  const b = await poolW.acquire('standalone', 900);
  assert.notEqual(b, a, 'crashed window discarded');
  poolW.release('standalone', b);
  b.destroyed = true; // died while parked
  const c = await poolW.acquire('standalone', 900);
  assert.notEqual(c, b);
  assert.equal(created.length, 3);
  poolW.release('standalone', c);
  poolW.destroyAll();
  assert.equal(c.closed, true);
  assert.equal(poolW.idleCount('standalone'), 0);
});

test('print ready: resolves on document signal, caps on hang/failure', async () => {
  const okWc = { isDestroyed: () => false, executeJavaScript: async () => true };
  assert.equal(await waitForPrintReady(okWc), true);
  const hangWc = { isDestroyed: () => false, executeJavaScript: () => new Promise(() => {}) };
  const t0 = Date.now();
  assert.equal(await waitForPrintReady(hangWc, { timeoutMs: 60 }), false);
  assert.ok(Date.now() - t0 < 1000, 'cap prevents counter wedge');
  const deadWc = { isDestroyed: () => true, executeJavaScript: async () => true };
  assert.equal(await waitForPrintReady(deadWc), false);
  const throwWc = {
    isDestroyed: () => false,
    executeJavaScript: async () => { throw new Error('navigated'); },
  };
  assert.equal(await waitForPrintReady(throwWc), false);
});

test('print settings cache: fingerprint change reloads, same fingerprint reuses', () => {
  let fp = 'a|b';
  let loads = 0;
  const cache = createPrinterSettingsCache({
    fingerprint: () => fp,
    load: () => ({ printer_type: loads++ === 0 ? 'a4' : 'thermal' }),
  });
  assert.equal(cache.get('/db.sqlite').printer_type, 'a4');
  assert.equal(cache.get('/db.sqlite').printer_type, 'a4');
  assert.equal(loads, 1, 'one DB read for repeated prints');
  fp = 'a|CHANGED'; // settings saved -> WAL fingerprint moves
  assert.equal(cache.get('/db.sqlite').printer_type, 'thermal');
  assert.equal(loads, 2);
  cache.invalidate();
  cache.get('/db.sqlite');
  assert.equal(loads, 3);
});

test('print settings fingerprint: tracks DB and WAL, missing files distinct', () => {
  const dbPath = path.join(scratchDir, 'settings.sqlite');
  const missing = sqliteFileFingerprint(fs, dbPath);
  fs.writeFileSync(dbPath, 'x');
  const withDb = sqliteFileFingerprint(fs, dbPath);
  assert.notEqual(withDb, missing);
  fs.writeFileSync(`${dbPath}-wal`, 'yy');
  const withWal = sqliteFileFingerprint(fs, dbPath);
  assert.notEqual(withWal, withDb);
  fs.appendFileSync(`${dbPath}-wal`, 'z');
  assert.notEqual(sqliteFileFingerprint(fs, dbPath), withWal);
  assert.equal(sqliteFileFingerprint(fs, null), 'no-path');
});

// ---------------------------------------------------------------------------
// M13: strict prefix-duplicate index drops (fresh migrate on scratch)
// ---------------------------------------------------------------------------

const DROPPED_INDEXES = [
  'idx_cash_drawer_txns_session_id', 'idx_customer_allergies_customer',
  'expenses_date_index', 'operator_pins_owner_index',
  'payment_allocations_invoice_type_index', 'idx_payments_party',
  'payments_party_type_index', 'idx_products_quantity',
  'idx_pur_inv_supplier_id', 'purchase_invoices_status_index',
  'idx_refill_plans_customer', 'idx_sii_sale_invoice_id', 'idx_rx_invoice',
  'idx_sale_inv_date', 'idx_sale_inv_customer_id',
  'sale_invoices_salesman_id_index', 'sale_invoices_status_index',
  'idx_stocktake_items_product_id', 'idx_stocktake_items_session_id',
  'user_demands_product_id_index', 'whatsapp_accounts_shop_idx',
  'whatsapp_contacts_shop_idx',
];
const COVERING_INDEXES = [
  'idx_cash_drawer_txns_session_type', 'customer_allergies_unique',
  'expenses_date_category_index', 'operator_pins_owner_module_unique',
  'idx_pa_invoice', 'idx_payments_party_date', 'idx_products_stock_value',
  'idx_purchase_invoices_supplier_date', 'idx_purchase_invoices_status_date',
  'refill_plans_customer_product_unique', 'idx_sii_cogs', 'idx_rx_staged',
  'idx_si_date_cover', 'idx_sale_invoices_customer_date',
  'idx_sale_invoices_salesman_date', 'idx_sale_invoices_status_date',
  'idx_stocktake_items_product_batch', 'idx_stocktake_items_session_status',
  'idx_ud_product_status', 'whatsapp_accounts_shop_phone_unique',
  'whatsapp_contacts_shop_phone_unique',
];

test('indexes: fresh migrate has no prefix duplicates, covering indexes present', () => {
  const dbPath = path.join(scratchDir, 'fresh-indexes.sqlite');
  execFileSync('node', ['server/src/migrate.js'], {
    cwd: REPO_ROOT,
    env: { ...process.env, DB_DRIVER: 'sqlite', SQLITE_PATH: dbPath },
    stdio: 'pipe',
  });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const names = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name));
  for (const n of DROPPED_INDEXES) assert.ok(!names.has(n), `${n} dropped`);
  for (const n of COVERING_INDEXES) assert.ok(names.has(n), `${n} covering present`);
  // Exact duplicates of unique indexes are outside strict-prefix scope: kept.
  assert.ok(names.has('idx_customers_name'), 'exact dup kept (follow-up)');
  // Representative EXPLAINs use the covering index after the drop.
  const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' ');
  assert.match(plan('SELECT * FROM sale_invoices WHERE customer_id = 1'),
    /idx_sale_invoices_customer_date/);
  assert.match(plan('SELECT * FROM payments WHERE party_type = \'customer\''),
    /idx_payments_party_date/);
  assert.match(plan('SELECT * FROM sale_invoice_items WHERE sale_invoice_id = 1'),
    /idx_sii_cogs/);
  db.close();
});
