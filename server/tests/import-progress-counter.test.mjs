// Malik 2026-12-28 fresh PD2010: importer bar frozen 0% (sync SQLite
// blocked event loop, polls unserved); COUNTER must import as
// Walk-in Customer without duplicating an existing walk-in; purchase
// detail must carry product names, not bare numbers.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 3491;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), `imp-prog-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratch, 'storage');
process.env.DB_DRIVER = 'sqlite'; process.env.SQLITE_PATH = path.join(scratch, 'k.sqlite');
process.env.PORT = String(PORT); process.env.no_proxy = '127.0.0.1';
let server, bearer, unlockToken;
async function api(p, o = {}) {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, o);
  return { status: r.status, json: await r.json().catch(() => ({})) };
}
const H = () => ({ Authorization: `Bearer ${bearer}` });
async function importDb(file) {
  const fd = new FormData();
  fd.append('database_file', new Blob([fs.readFileSync(file)]), path.basename(file));
  fd.append('software_admin_token', unlockToken);
  const up = await api('/api/settings/sqlite-import/upload', { method: 'POST', headers: H(), body: fd });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  const token = up.json.session_token;
  const polls = [];
  const commitP = api('/api/settings/sqlite-import/commit', {
    method: 'POST', headers: { ...H(), 'content-type': 'application/json' },
    body: JSON.stringify({ token, software_admin_token: unlockToken, options: { mode: 'merge', conflict_policy: 'upsert' } }),
  });
  let done = false; commitP.then(() => { done = true; });
  while (!done) {
    const pr = await api(`/api/settings/sqlite-import/progress/${token}`, { headers: { ...H(), 'x-software-admin-token': unlockToken } });
    polls.push(pr.json);
    await new Promise((r) => setTimeout(r, 100));
  }
  return { commit: await commitP, polls };
}
before(async () => {
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO, env: process.env });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO, env: process.env });
  const mod = await import('../src/index.js'); server = mod.default?.server || mod.server;
  await new Promise((r) => setTimeout(r, 800));
  const login = await api('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@example.com', password: 'password' }) });
  bearer = login.json.token;
  const un = await api('/api/settings/sqlite-import/unlock', { method: 'POST', headers: { ...H(), 'content-type': 'application/json' }, body: JSON.stringify({ password: 'password' }) });
  unlockToken = un.json.unlock_token;
});
after(async () => { try { server?.closeAllConnections?.(); server?.close(); } catch {} fs.rmSync(scratch, { recursive: true, force: true }); });

test('progress polls served during import; COUNTER -> Walk-in; purchase names', async () => {
  const file = path.join(scratch, 'old.sqlite');
  let sql = `CREATE TABLE categories(id INTEGER PRIMARY KEY,name TEXT);CREATE TABLE brands(id INTEGER PRIMARY KEY,name TEXT);
CREATE TABLE suppliers(id INTEGER PRIMARY KEY,name TEXT);CREATE TABLE customers(id INTEGER PRIMARY KEY,name TEXT,phone TEXT);
CREATE TABLE products(id INTEGER PRIMARY KEY,product_code TEXT,name TEXT,pack_size INTEGER,quantity INTEGER,category_id INTEGER,brand_id INTEGER,barcode TEXT);
CREATE TABLE purchase_invoices(id INTEGER PRIMARY KEY,supplier_id INTEGER,posted_number TEXT,posted_date TEXT,invoice_number TEXT,invoice_amount NUMERIC,total_amount NUMERIC,total_paid NUMERIC,status TEXT,payment_method TEXT);
CREATE TABLE purchase_invoice_items(id INTEGER PRIMARY KEY,purchase_invoice_id INTEGER,product_id INTEGER,batch TEXT,expiry TEXT,pack_quantity INTEGER,pack_size INTEGER,unit_quantity INTEGER,pack_purchase_price NUMERIC,unit_purchase_price NUMERIC,pack_sale_price NUMERIC,unit_sale_price NUMERIC,margin NUMERIC,sub_total NUMERIC,avg_price NUMERIC,quantity INTEGER);
INSERT INTO categories VALUES(1,'C');INSERT INTO brands VALUES(1,'B');INSERT INTO suppliers VALUES(1,'SUP');
INSERT INTO customers VALUES(1,'COUNTER',NULL),(2,'REAL SHOP','0300');
INSERT INTO purchase_invoices VALUES(1,1,'PI-1','2026-01-01','SUP-1',200,200,200,'posted','cash');
INSERT INTO purchase_invoice_items VALUES(1,1,1,'B1','2027-01-01',2,10,20,100,10,150,15,50,200,10,20);`;
  for (let i = 1; i <= 20000; i++) sql += `INSERT INTO products VALUES(${i},'P${i}','PRODUCT ${i}',10,5,1,1,'${100000 + i}');`;
  execFileSync('sqlite3', [file], { input: sql });
  const { commit, polls } = await importDb(file);
  assert.equal(commit.status, 200, JSON.stringify(commit.json).slice(0, 500));
  const running = polls.filter((p) => p.status === 'running' && p.processed_rows > 0);
  assert.ok(running.length > 0, `no live progress polls: ${JSON.stringify(polls.slice(0, 5))}`);
  assert.ok(running.some((p) => p.processed_rows < p.total_rows), 'progress never mid-flight');
  const cust = execFileSync('sqlite3', [process.env.SQLITE_PATH, "SELECT name FROM customers ORDER BY id;"], { encoding: 'utf8' });
  assert.match(cust, /Walk-in Customer/); assert.doesNotMatch(cust, /COUNTER/);
  const piId = execFileSync('sqlite3', [process.env.SQLITE_PATH, "SELECT id FROM purchase_invoices WHERE posted_number='PI-1';"], { encoding: 'utf8' }).trim();
  const show = await api(`/api/purchase-invoices/${piId}`, { headers: H() });
  assert.equal(show.json.items?.length, 1, JSON.stringify(show).slice(0,600));
  assert.equal(show.json.items[0].product.name, 'PRODUCT 1');
  assert.equal(show.json.items[0].product_name, 'PRODUCT 1');
});

test('re-import COUNTER does not duplicate Walk-in Customer', async () => {
  const file = path.join(scratch, 'old2.sqlite');
  execFileSync('sqlite3', [file], { input: `CREATE TABLE customers(id INTEGER PRIMARY KEY,name TEXT,phone TEXT);INSERT INTO customers VALUES(99,'COUNTER',NULL);` });
  const { commit } = await importDb(file);
  assert.equal(commit.status, 200, JSON.stringify(commit.json).slice(0, 300));
  const n = execFileSync('sqlite3', [process.env.SQLITE_PATH, "SELECT count(*) FROM customers WHERE lower(name)='walk-in customer';"], { encoding: 'utf8' }).trim();
  assert.equal(n, '1');
});
