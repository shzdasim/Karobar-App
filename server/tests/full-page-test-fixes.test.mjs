// Full-page test fixes (2026-12-21):
//  1. Purchase invoice total_paid > total_amount: debit/cash create AND
//     edit 422 server-side, cash moves exactly the paid amount; a
//     credit overpay stays allowed (supplier credit, existing feature).
//  2. Supplier name: trimmed, blank 422, case-insensitive duplicate 422
//     on create and update.
//  3. User demands multi-item create is atomic: one bad item, nothing
//     is saved (no partial demand).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3987;
const DATE = '2026-12-21';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `full-page-fixes-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let token;
let supplierId; let productId; let cashId;
let seq = 0;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const cashBalance = () => Number(dbq(`SELECT current_balance FROM accounts WHERE id=${cashId};`));
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > start + 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null } = {}) {
  const h = { Authorization: `Bearer ${token}` };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}
function purchaseBody(extra = {}) {
  seq += 1;
  return {
    supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
    posted_date: DATE, invoice_number: `FPT-PI-${seq}`,
    invoice_amount: 100, total_amount: 100, total_paid: 100,
    items: [{
      product_id: productId, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
      pack_purchase_price: 100, unit_purchase_price: 10,
      pack_sale_price: 1000, unit_sale_price: 100, margin: 50,
      sub_total: 100, avg_price: 10, quantity: 10,
    }],
    ...extra,
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await login.json();
  assert.equal(login.status, 200, JSON.stringify(loginJson));
  token = loginJson.token;

  dbq(`INSERT INTO categories (name) VALUES ('TEST FPT CAT');
       INSERT INTO brands (name) VALUES ('TEST FPT BRAND');
       INSERT INTO suppliers (name, phone) VALUES ('TEST FPT SUPPLIER','03006660009');`);
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='TEST FPT SUPPLIER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST FPT CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST FPT BRAND';"));
  dbq(`INSERT INTO products (product_code,name,pack_size,quantity,pack_purchase_price,pack_sale_price,unit_purchase_price,unit_sale_price,category_id,brand_id,barcode)
       VALUES ('FPT-A','TEST FPT PRODUCT',10,100000,100,1000,10,100,${catId},${brandId},'FPT-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='FPT-A';"));
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 ORDER BY id LIMIT 1;"));
  assert.ok(cashId, 'default Cash in Hand seeded');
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

test('purchase debit total_paid > total_amount: create 422, no invoice, cash untouched; exact pays exactly', async () => {
  const cashBefore = cashBalance();
  const over = await api('/api/purchase-invoices', { method: 'POST', body: purchaseBody({ total_paid: 150 }) });
  assert.equal(over.status, 422, JSON.stringify(over.json));
  assert.ok(over.json.errors?.total_paid, 'total_paid error named');
  assert.equal(Number(dbq('SELECT COUNT(*) FROM purchase_invoices;')), 0, 'no invoice saved');
  assert.equal(cashBalance(), cashBefore, 'cash untouched by rejected overpay');

  const neg = await api('/api/purchase-invoices', { method: 'POST', body: purchaseBody({ total_paid: -5 }) });
  assert.equal(neg.status, 422, JSON.stringify(neg.json));
  assert.equal(Number(dbq('SELECT COUNT(*) FROM purchase_invoices;')), 0);

  const exact = await api('/api/purchase-invoices', { method: 'POST', body: purchaseBody() });
  assert.equal(exact.status, 201, JSON.stringify(exact.json).slice(0, 400));
  assert.equal(Number(exact.json.total_paid), 100);
  assert.equal(cashBalance(), cashBefore - 100, 'cash out exactly the invoice total');
});

test('purchase debit edit total_paid > total_amount: 422, stored paid + cash unchanged; lower paid returns difference', async () => {
  const invId = Number(dbq('SELECT id FROM purchase_invoices ORDER BY id DESC LIMIT 1;'));
  const cashBefore = cashBalance();
  const body = purchaseBody({ total_paid: 150 });
  body.invoice_number = dbq(`SELECT invoice_number FROM purchase_invoices WHERE id=${invId};`);
  const over = await api(`/api/purchase-invoices/${invId}`, { method: 'PUT', body });
  assert.equal(over.status, 422, JSON.stringify(over.json));
  assert.ok(over.json.errors?.total_paid, 'total_paid error named');
  assert.equal(Number(dbq(`SELECT total_paid FROM purchase_invoices WHERE id=${invId};`)), 100);
  assert.equal(cashBalance(), cashBefore, 'cash untouched by rejected edit');

  const lowerBody = purchaseBody({ total_paid: 80 });
  lowerBody.invoice_number = body.invoice_number;
  const lower = await api(`/api/purchase-invoices/${invId}`, { method: 'PUT', body: lowerBody });
  assert.equal(lower.status, 200, JSON.stringify(lower.json).slice(0, 400));
  assert.equal(Number(dbq(`SELECT total_paid FROM purchase_invoices WHERE id=${invId};`)), 80);
  assert.equal(cashBalance(), cashBefore + 20, 'exactly the 20 difference returned');
});

test('purchase credit overpay preserved: excess becomes supplier credit, cash out the full paid amount', async () => {
  const cashBefore = cashBalance();
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: purchaseBody({ invoice_type: 'credit', total_paid: 150 }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  assert.equal(Number(r.json.total_paid), 150);
  assert.equal(cashBalance(), cashBefore - 150, 'cash out exactly 150');
  const excess = Number(dbq(
    `SELECT COALESCE(SUM(debited_amount),0) FROM supplier_ledgers WHERE supplier_id=${supplierId} AND entry_type='payment' AND purchase_invoice_id IS NULL;`));
  assert.equal(excess, 50, 'excess 50 recorded as supplier credit');
});

test('supplier name: trimmed on save, blank 422, case-insensitive duplicate 422 (create + update)', async () => {
  const created = await api('/api/suppliers', { method: 'POST', body: { name: '  Acme Traders  ' } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.name, 'Acme Traders', 'stored trimmed');

  const dup = await api('/api/suppliers', { method: 'POST', body: { name: 'acme traders' } });
  assert.equal(dup.status, 422, JSON.stringify(dup.json));
  assert.ok(dup.json.errors?.name, 'name error named');
  const dupPadded = await api('/api/suppliers', { method: 'POST', body: { name: '  ACME TRADERS ' } });
  assert.equal(dupPadded.status, 422, JSON.stringify(dupPadded.json));

  const blank = await api('/api/suppliers', { method: 'POST', body: { name: '   ' } });
  assert.equal(blank.status, 422, JSON.stringify(blank.json));
  assert.ok(blank.json.errors?.name);
  assert.equal(Number(dbq("SELECT COUNT(*) FROM suppliers WHERE TRIM(name)='';")), 0, 'no blank supplier stored');

  const other = await api('/api/suppliers', { method: 'POST', body: { name: 'Beta Supplies' } });
  assert.equal(other.status, 201, JSON.stringify(other.json));
  const renameDup = await api(`/api/suppliers/${other.json.id}`, { method: 'PUT', body: { name: 'ACME TRADERS' } });
  assert.equal(renameDup.status, 422, JSON.stringify(renameDup.json));
  assert.equal(dbq(`SELECT name FROM suppliers WHERE id=${other.json.id};`), 'Beta Supplies', 'name unchanged');

  const renameBlank = await api(`/api/suppliers/${other.json.id}`, { method: 'PUT', body: { name: '  ' } });
  assert.equal(renameBlank.status, 422, JSON.stringify(renameBlank.json));

  // Renaming itself (same name, different case/padding) still works and trims.
  const selfRename = await api(`/api/suppliers/${created.json.id}`, { method: 'PUT', body: { name: '  acme traders ' } });
  assert.equal(selfRename.status, 200, JSON.stringify(selfRename.json));
  assert.equal(selfRename.json.name, 'acme traders');
});

test('user demands multi-item: one bad item saves nothing; all-valid saves all', async () => {
  const count = () => Number(dbq('SELECT COUNT(*) FROM user_demands;'));
  const beforeCount = count();

  const bad = await api('/api/user-demands', {
    method: 'POST',
    body: { items: [
      { product_id: productId, requested_quantity: 2 },
      { product_id: 999999, requested_quantity: 1 },
    ] },
  });
  assert.equal(bad.status, 422, JSON.stringify(bad.json));
  assert.equal(count(), beforeCount, 'no partial demand saved');

  const badCustomer = await api('/api/user-demands', {
    method: 'POST',
    body: { items: [
      { requested_name: 'TEST FPT wanted item', requested_quantity: 1 },
      { requested_name: 'TEST FPT other item', customer_id: 999999 },
    ] },
  });
  assert.equal(badCustomer.status, 422, JSON.stringify(badCustomer.json));
  assert.equal(count(), beforeCount, 'still no partial demand saved');

  const good = await api('/api/user-demands', {
    method: 'POST',
    body: { items: [
      { product_id: productId, requested_quantity: 2 },
      { requested_name: 'TEST FPT wanted item', requested_quantity: 3 },
    ] },
  });
  assert.equal(good.status, 201, JSON.stringify(good.json));
  assert.equal(good.json.count, 2);
  assert.equal(count(), beforeCount + 2);

  const single = await api('/api/user-demands', {
    method: 'POST',
    body: { product_id: productId, requested_quantity: 1 },
  });
  assert.equal(single.status, 201, JSON.stringify(single.json));
  assert.equal(count(), beforeCount + 3);
});
