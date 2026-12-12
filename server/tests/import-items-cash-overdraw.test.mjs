// Malik 2026-12-12: (1) importing old data lost purchase invoice items
// (old invoices opened with 0 rows); (2) a purchase invoice would not save
// when Cash in Hand was below the paid amount — it must save and the drawer
// goes negative. Pins both fixes plus the sibling guards that must NOT
// change (bank-account purchase still blocked on insufficient balance).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3413;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `import-cash-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let bearer;
let unlockToken;

async function api(pathname, { method = 'GET', token = null, body = null, form = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  let payload;
  if (form) payload = form;
  else if (body !== null) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
function makeOldDb(file, { legacyItems, posted }) {
  const itemsTable = legacyItems
    ? `CREATE TABLE purchase_invoice_items (id INTEGER PRIMARY KEY, invoice_id INTEGER, product_id INTEGER, batch TEXT, expiry TEXT, pack_qty INTEGER, pack_size INTEGER, pack_purchase_price NUMERIC, pack_sale_price NUMERIC, subtotal NUMERIC);
       INSERT INTO purchase_invoice_items VALUES (1,1,1,'B1','2027-01-01',2,10,100,150,200);
       INSERT INTO purchase_invoice_items VALUES (2,1,2,'B2','2027-02-01',1,20,200,300,200);`
    : `CREATE TABLE purchase_invoice_items (id INTEGER PRIMARY KEY, purchase_invoice_id INTEGER, product_id INTEGER, batch TEXT, expiry TEXT, pack_quantity INTEGER, pack_size INTEGER, unit_quantity INTEGER, pack_purchase_price NUMERIC, unit_purchase_price NUMERIC, pack_sale_price NUMERIC, unit_sale_price NUMERIC, margin NUMERIC, sub_total NUMERIC, avg_price NUMERIC, quantity INTEGER);
       INSERT INTO purchase_invoice_items VALUES (1,1,1,'B1','2027-01-01',2,10,20,100,10,150,15,50,200,10,20);
       INSERT INTO purchase_invoice_items VALUES (2,1,2,'B2','2027-02-01',1,20,20,200,10,300,15,50,200,10,20);`;
  execFileSync('sqlite3', [file], {
    input: `
CREATE TABLE categories (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE brands (id INTEGER PRIMARY KEY, name TEXT);
CREATE TABLE suppliers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT);
CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, phone TEXT);
CREATE TABLE products (id INTEGER PRIMARY KEY, product_code TEXT, name TEXT, pack_size INTEGER, quantity INTEGER, pack_purchase_price NUMERIC, pack_sale_price NUMERIC, unit_purchase_price NUMERIC, unit_sale_price NUMERIC, category_id INTEGER, brand_id INTEGER, barcode TEXT);
CREATE TABLE purchase_invoices (id INTEGER PRIMARY KEY, supplier_id INTEGER, posted_number TEXT, posted_date TEXT, invoice_number TEXT, invoice_amount NUMERIC, total_amount NUMERIC, total_paid NUMERIC, status TEXT, payment_method TEXT, account_id INTEGER);
CREATE TABLE sale_invoices (id INTEGER PRIMARY KEY, user_id INTEGER, customer_id INTEGER, posted_number TEXT, date TEXT, gross_amount NUMERIC, total NUMERIC, total_receive NUMERIC);
CREATE TABLE sale_invoice_items (id INTEGER PRIMARY KEY, sale_invoice_id INTEGER, product_id INTEGER, pack_size INTEGER, quantity INTEGER, price NUMERIC, sub_total NUMERIC);
INSERT INTO categories VALUES (1,'OLD CAT');
INSERT INTO brands VALUES (1,'OLD BRAND');
INSERT INTO suppliers VALUES (1,'TEST OLD SUPPLIER','03001111111');
INSERT INTO customers VALUES (1,'TEST OLD CUSTOMER','03002222222');
INSERT INTO products VALUES (1,'OLD-A','TEST OLD PRODUCT A',10,100,100,150,10,15,1,1,'111');
INSERT INTO products VALUES (2,'OLD-B','TEST OLD PRODUCT B',20,50,200,300,10,15,1,1,'222');
INSERT INTO purchase_invoices VALUES (1,1,'${posted}','2025-01-05','SUP-${posted}',400,400,400,'posted','cash',1);
${itemsTable}
INSERT INTO sale_invoices VALUES (1,1,1,'SI-${posted}','2025-01-06',300,300,300);
INSERT INTO sale_invoice_items VALUES (1,1,1,10,20,15,300);
`,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
}
async function importOldDb(file) {
  const form = new FormData();
  form.append('database_file', new Blob([fs.readFileSync(file)]), path.basename(file));
  form.append('software_admin_token', unlockToken);
  const up = await api('/api/settings/sqlite-import/upload', { method: 'POST', token: bearer, form });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  const commit = await api('/api/settings/sqlite-import/commit', {
    method: 'POST', token: bearer,
    body: { token: up.json.session_token, software_admin_token: unlockToken, options: { mode: 'merge', conflict_policy: 'upsert' } },
  });
  assert.equal(commit.status, 200, JSON.stringify(commit.json));
  return commit.json;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await api('/api/login', { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  bearer = login.json.token;
  const unlock = await api('/api/settings/sqlite-import/unlock', { method: 'POST', token: bearer, body: { password: 'password' } });
  assert.equal(unlock.status, 200, JSON.stringify(unlock.json));
  unlockToken = unlock.json.unlock_token;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('legacy-shaped purchase invoice items import (invoice_id/pack_qty, derivable fields missing)', async () => {
  const file = path.join(scratchDir, 'old-legacy.sqlite');
  makeOldDb(file, { legacyItems: true, posted: 'PI-OLD-LEGACY' });
  const commit = await importOldDb(file);
  const items = commit.tables.find((t) => t.target_table === 'purchase_invoice_items');
  assert.equal(items.inserted, 2, JSON.stringify(items));
  assert.equal(items.skipped, 0, JSON.stringify(items));
  const piId = dbq("SELECT id FROM purchase_invoices WHERE posted_number='PI-OLD-LEGACY';");
  assert.ok(piId);
  const show = await api(`/api/purchase-invoices/${piId}`, { token: bearer });
  assert.equal(show.status, 200);
  const rows = show.json.items || show.json.data?.items || [];
  assert.equal(rows.length, 2, 'old purchase invoice must open with its item rows');
  assert.equal(Number(rows[0].pack_quantity), 2);
  assert.equal(Number(rows[0].unit_quantity), 20);
  assert.equal(Number(rows[0].unit_purchase_price), 10);
  assert.equal(Number(rows[0].sub_total), 200);
  assert.equal(rows.reduce((a, r) => a + Number(r.sub_total), 0), 400);
});

test('id-collision import: purchase invoice + items import under fresh ids, items attached', async () => {
  // Same source ids as the previous import (invoice 1, items 1-2, products
  // 1-2) but different documents — the upsert used to throw in the SQLite
  // shim for tables with no unique key and skip every row.
  const file = path.join(scratchDir, 'old-collision.sqlite');
  makeOldDb(file, { legacyItems: false, posted: 'PI-OLD-COLLIDE' });
  const commit = await importOldDb(file);
  for (const t of ['purchase_invoices', 'purchase_invoice_items', 'sale_invoice_items']) {
    const r = commit.tables.find((x) => x.target_table === t);
    assert.equal(r.skipped, 0, `${t}: ${JSON.stringify(r)}`);
    assert.ok(r.inserted > 0, `${t}: ${JSON.stringify(r)}`);
  }
  const piId = dbq("SELECT id FROM purchase_invoices WHERE posted_number='PI-OLD-COLLIDE';");
  assert.ok(piId);
  const show = await api(`/api/purchase-invoices/${piId}`, { token: bearer });
  const rows = show.json.items || show.json.data?.items || [];
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => Number(r.purchase_invoice_id) === Number(piId)));
});

function piPayload(overrides = {}) {
  return {
    supplier_id: Number(dbq("SELECT id FROM suppliers WHERE name='TEST OLD SUPPLIER';")),
    invoice_number: `SUP-CASH-${Date.now()}-${Math.floor(Math.random() * 1e6)}`,
    posted_date: '2026-12-12', invoice_amount: 500, total_amount: 500, total_paid: 500,
    invoice_type: 'debit', payment_method: 'cash',
    items: [{
      product_id: Number(dbq("SELECT id FROM products WHERE product_code='OLD-A';")),
      batch: 'B-CASH', expiry: '2027-01-01', pack_quantity: 5, pack_size: 10, unit_quantity: 50,
      pack_purchase_price: 100, unit_purchase_price: 10, pack_sale_price: 150, unit_sale_price: 15,
      margin: 50, sub_total: 500, avg_price: 10, quantity: 50,
    }],
    ...overrides,
  };
}

test('purchase invoice saves when Cash in Hand is low; drawer goes negative exactly', async () => {
  execFileSync('sqlite3', [SQLITE_PATH, 'UPDATE accounts SET current_balance = 100, opening_balance = 100 WHERE id = 1;']);
  const r = await api('/api/purchase-invoices', { method: 'POST', token: bearer, body: piPayload() });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.equal(Number(dbq('SELECT current_balance FROM accounts WHERE id = 1;')), -400);
  assert.equal(Number(dbq("SELECT balance_after FROM account_transactions WHERE reference_type='purchase_invoice' ORDER BY id DESC LIMIT 1;")), -400);
});

test('sibling guard unchanged: bank-account purchase still blocked on insufficient balance', async () => {
  execFileSync('sqlite3', [SQLITE_PATH,
    "INSERT INTO accounts (name, type, code, current_balance, opening_balance, is_default, is_active) VALUES ('TEST BANK','bank','test_bank',100,100,0,1);"]);
  const bankId = Number(dbq("SELECT id FROM accounts WHERE code='test_bank';"));
  const before = Number(dbq('SELECT COUNT(*) FROM purchase_invoices;'));
  const r = await api('/api/purchase-invoices', {
    method: 'POST', token: bearer,
    body: piPayload({ payment_method: 'bank_transfer', account_id: bankId }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json).slice(0, 300));
  assert.match(r.json.message || '', /Insufficient balance/);
  assert.equal(Number(dbq('SELECT COUNT(*) FROM purchase_invoices;')), before);
  assert.equal(Number(dbq(`SELECT current_balance FROM accounts WHERE id = ${bankId};`)), 100);
});
