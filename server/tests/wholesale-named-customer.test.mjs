// Wholesale named-customer rule + editable line price memory
// (Malik, 2026-12-14): wholesale cannot save walk-in/default/no
// customer on create or update (422, clear message); retail keeps its
// walk-in fallback. A named customer's entered pack+unit price is
// saved on save and picked up via channel-prices on the next bill.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3462;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `wsnamed-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken;
let productId; let walkInId; let defaultId; let namedId;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(token, pathname, { method = 'GET', body = null } = {}) {
  const h = {};
  if (token) h.Authorization = `Bearer ${token}`;
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}
// pack_size 10; entered pack price + unit price ride along like the form.
function saleBody(customerId, saleType, { qty = 10, price = 72, packPrice = 720, disc = 0, ...extra } = {}) {
  const gross = Math.round(qty * price * 100) / 100;
  const total = Math.round(gross * (1 - disc / 100));
  return {
    invoice_type: 'debit', sale_type: saleType, wholesale_type: 'pack',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: gross, total, total_receive: total,
    items: [{
      product_id: productId, pack_size: 10, pack_quantity: qty / 10,
      unit_quantity: qty, quantity: qty, pack_price: packPrice, price,
      item_discount_percentage: disc, sub_total: gross * (1 - disc / 100),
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
  dbq(`INSERT INTO categories (name) VALUES ('TEST WS CAT');
       INSERT INTO brands (name) VALUES ('TEST WS BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');
       INSERT INTO customers (name, phone) VALUES ('Default Customer','03000000001');
       INSERT INTO customers (name, phone) VALUES ('TEST WS Named Traders','03000000002');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST WS CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST WS BRAND';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  defaultId = Number(dbq("SELECT id FROM customers WHERE name='Default Customer';"));
  namedId = Number(dbq("SELECT id FROM customers WHERE name='TEST WS Named Traders';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('WS-A','TEST WS-A',10,100000,500,1000,50,100,800,80,${catId},${brandId},'WS-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='WS-A';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const login = await api(null, '/api/login', { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('create wholesale: missing / walk-in / default customer all 422, nothing saved', async () => {
  const before = Number(dbq("SELECT COUNT(*) FROM sale_invoices WHERE sale_type='wholesale';"));
  for (const [label, body] of [
    ['missing', saleBody(null, 'wholesale')],
    ['empty', saleBody('', 'wholesale')],
    ['walk-in', saleBody(walkInId, 'wholesale')],
    ['default', saleBody(defaultId, 'wholesale')],
    ['credit walk-in', saleBody(walkInId, 'wholesale', { invoice_type: 'credit', total_receive: 0 })],
  ]) {
    const r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body });
    assert.equal(r.status, 422, `${label}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.message, /named wholesale customer/i, label);
    assert.match(r.json.errors.customer_id[0], /Walk-In/i, label);
  }
  const omitted = saleBody(namedId, 'wholesale');
  delete omitted.customer_id;
  const r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: omitted });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.equal(Number(dbq("SELECT COUNT(*) FROM sale_invoices WHERE sale_type='wholesale';")), before);
});

test('named wholesale passes; entered pack+unit price saved and picked up next bill', async () => {
  // Catalog wholesale is 800/80; the user types their own 720/72.
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(namedId, 'wholesale', { price: 72, packPrice: 720, disc: 5 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  assert.equal(w.json.price_memory_updated, 1);
  const prices = await api(adminToken, `/api/customers/${namedId}/channel-prices?channel=wholesale`);
  const mem = prices.json.find((p) => p.product_id === productId);
  assert.ok(mem, 'memory row exists');
  assert.equal(mem.price, 72);
  assert.equal(mem.pack_price, 720);
  assert.equal(mem.discount_percentage, 5);
  // Next bill at the remembered rate; then a re-edit of the price on
  // save overwrites memory (choose/enter own price each time).
  const w2 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(namedId, 'wholesale', { price: 68, packPrice: 680 }),
  });
  assert.equal(w2.status, 201, JSON.stringify(w2.json));
  const prices2 = await api(adminToken, `/api/customers/${namedId}/channel-prices?channel=wholesale`);
  const mem2 = prices2.json.find((p) => p.product_id === productId);
  assert.equal(mem2.price, 68);
  assert.equal(mem2.pack_price, 680);
});

test('update wholesale: walk-in/default/missing blocked, named price edit saves memory', async () => {
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(namedId, 'wholesale', { price: 75, packPrice: 750 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  const posted = w.json.posted_number;
  for (const [label, cust] of [['walk-in', walkInId], ['default', defaultId], ['missing', null], ['empty', '']]) {
    const r = await api(adminToken, `/api/sale-invoices/${w.json.id}`, {
      method: 'PUT',
      body: saleBody(cust, 'wholesale', { price: 75, packPrice: 750, posted_number: posted }),
    });
    assert.equal(r.status, 422, `${label}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.message, /named wholesale customer/i, label);
  }
  assert.equal(Number(dbq(`SELECT customer_id FROM sale_invoices WHERE id=${w.json.id};`)), namedId);
  // Named update with a new entered price passes and updates memory.
  const ok = await api(adminToken, `/api/sale-invoices/${w.json.id}`, {
    method: 'PUT',
    body: saleBody(namedId, 'wholesale', { price: 71, packPrice: 710, posted_number: posted }),
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json).slice(0, 400));
  const prices = await api(adminToken, `/api/customers/${namedId}/channel-prices?channel=wholesale`);
  const mem = prices.json.find((p) => p.product_id === productId);
  assert.equal(mem.price, 71);
  assert.equal(mem.pack_price, 710);
});

test('retail unchanged: walk-in and missing customer still save via fallback', async () => {
  const walk = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(walkInId, 'retail', { qty: 1, price: 100, packPrice: 1000 }),
  });
  assert.equal(walk.status, 201, JSON.stringify(walk.json));
  const missing = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(null, 'retail', { qty: 1, price: 100, packPrice: 1000 }),
  });
  assert.equal(missing.status, 201, JSON.stringify(missing.json));
  assert.equal(Number(dbq(`SELECT customer_id FROM sale_invoices WHERE id=${missing.json.id};`)), walkInId);
});
