// Malik 2027-01-02: sale/wholesale prices typed on a purchase update
// the product AUTOMATICALLY on save — no popup, no tick required.
// Manual, PO-converted and Scan/OCR drafts all save through the
// purchase-invoice route (flag absent = auto; the form toggle is
// ticked by default). Unticking keeps old prices. Old->new audited.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 4137;
const DATE = '2027-01-02';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `price-auto-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let supplierId; let prodId; let seq = 0;
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
const prices = () => dbq(
  `SELECT pack_sale_price || ':' || unit_sale_price || ':' || whole_sale_pack_price || ':' || whole_sale_unit_price
     FROM products WHERE id=${prodId};`);
async function waitFor(fn, label) {
  const start = Date.now();
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() - start > 20000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}
async function api(pathname, { method = 'GET', body = null } = {}) {
  const h = { Authorization: `Bearer ${adminToken}` };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* HTML */ }
  return { status: resp.status, json, text };
}
const item = (sale, wholesale, extra = {}) => ({
  product_id: prodId, pack_size: 10, pack_quantity: 1, unit_quantity: 10,
  pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 500,
  pack_sale_price: sale * 10, unit_sale_price: sale,
  whole_sale_pack_price: wholesale * 10, whole_sale_unit_price: wholesale,
  margin: 0, avg_price: 50, quantity: 10, unit_bonus: 0, pack_bonus: 0,
  adv_tax_rate: 0, ...extra,
});
const piBody = (sale, wholesale, extra = {}) => ({
  supplier_id: supplierId, invoice_type: 'credit', payment_method: 'cash',
  posted_date: DATE, invoice_number: `PRICE-AUTO-${++seq}`,
  invoice_amount: 500, total_amount: 500, total_paid: 0,
  items: [item(sale, wholesale)], ...extra,
});

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('PRICE CAT');
       INSERT INTO brands (name) VALUES ('PRICE BRAND');
       INSERT INTO suppliers (name, phone) VALUES ('PRICE SUP','03001112223');`);
  supplierId = Number(dbq("SELECT id FROM suppliers WHERE name='PRICE SUP';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='PRICE CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='PRICE BRAND';"));
  // BETADERM-style start: sale 100/unit, wholesale 90/unit.
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('PRICE-1','TEST PRICE CREAM',10,0,500,1000,50,100,900,90,${catId},${brandId},'PRICE-1-BC');`);
  prodId = Number(dbq("SELECT id FROM products WHERE product_code='PRICE-1';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const json = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(json));
  adminToken = json.token;
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 1000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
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

test('manual purchase, flag absent (Scan/OCR shape): prices auto-update + audit old->new', async () => {
  assert.equal(prices(), '1000:100:900:90');
  const r = await api('/api/purchase-invoices', { method: 'POST', body: piBody(120, 110) });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 500));
  assert.equal(prices(), '1200:120:1100:110', 'sale + wholesale updated automatically');
  const audit = dbq(
    `SELECT detail FROM actor_events WHERE entity_type='purchase_invoice' AND entity_id=${r.json.id}
       AND action='product_price_update' ORDER BY id DESC LIMIT 1;`);
  assert.ok(audit.includes('"unit_sale_price":{"old":100,"new":120}'), audit);
  assert.ok(audit.includes('"whole_sale_unit_price":{"old":90,"new":110}'), audit);
});

test('ticked toggle (form default): updates; unticked: old prices kept, no audit', async () => {
  const ticked = await api('/api/purchase-invoices', {
    method: 'POST', body: piBody(130, 115, { update_product_sale_prices: true }),
  });
  assert.equal(ticked.status, 201, JSON.stringify(ticked.json).slice(0, 400));
  assert.equal(prices(), '1300:130:1150:115');
  const unticked = await api('/api/purchase-invoices', {
    method: 'POST', body: piBody(999, 888, { update_product_sale_prices: false }),
  });
  assert.equal(unticked.status, 201, JSON.stringify(unticked.json).slice(0, 400));
  assert.equal(prices(), '1300:130:1150:115', 'unticked keeps old product prices');
  assert.equal(dbq(
    `SELECT COUNT(*) FROM actor_events WHERE entity_id=${unticked.json.id}
       AND action='product_price_update';`), '0');
});

test('PO-converted purchase: prices auto-update, PO received', async () => {
  const po = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      items: [{ product_id: prodId, pack_size: 10, ordered_quantity: 10,
        unit_purchase_price: 50, item_discount_percentage: 0, unit_bonus: 0 }],
    },
  });
  assert.equal(po.status, 201, JSON.stringify(po.json).slice(0, 400));
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: piBody(140, 125, { purchase_order_id: po.json.id, receipt_key: crypto.randomUUID() }),
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 500));
  assert.equal(prices(), '1400:140:1250:125');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.json.id};`), 'received');
  const audit = dbq(
    `SELECT detail FROM actor_events WHERE entity_id=${r.json.id}
       AND action='product_price_update' ORDER BY id DESC LIMIT 1;`);
  assert.ok(audit.includes('"source":"purchase_order_receipt"'), audit);
});

test('editing purchase prices auto-updates; unticked edit keeps old', async () => {
  const created = await api('/api/purchase-invoices', { method: 'POST', body: piBody(140, 125) });
  assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 400));
  const id = created.json.id;
  const put = await api(`/api/purchase-invoices/${id}`, {
    method: 'PUT', body: piBody(150, 135, { invoice_number: created.json.invoice_number }),
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 500));
  assert.equal(prices(), '1500:150:1350:135', 'edit auto-updates even at same quantity');
  const putOff = await api(`/api/purchase-invoices/${id}`, {
    method: 'PUT',
    body: piBody(777, 666, {
      invoice_number: created.json.invoice_number, update_product_sale_prices: false,
    }),
  });
  assert.equal(putOff.status, 200, JSON.stringify(putOff.json).slice(0, 500));
  assert.equal(prices(), '1500:150:1350:135', 'unticked edit keeps old prices');
});
