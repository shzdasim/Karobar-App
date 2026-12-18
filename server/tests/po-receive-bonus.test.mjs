// Malik 2026-12-18: receiving a PO, adding bonus to an ordered product
// whose ordered bonus is 0 failed with "Only 0 bonus units remain to be
// received". Supplier bonus often isn't on the order — bonus beyond the
// ordered bonus must be receivable on both paths (PO receive endpoint
// and purchase-invoice create against a PO). Bonus stocks in free:
// invoice total charges paid units only, stock rises by paid + bonus,
// avg_price spreads net cost over paid + bonus. Paid-qty cap stays.
// Scratch SQLite only.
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
const SERVER_PORT = 3963;
const DATE = '2026-12-18';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `po-bonus-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let cashId;
let prodA; let seq = 0;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
}
const bal = (id) => Number(dbq(`SELECT current_balance FROM accounts WHERE id=${id};`));
const stock = (id) => Number(dbq(`SELECT quantity FROM products WHERE id=${id};`));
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
function makeSupplier() {
  seq += 1;
  const name = `TEST PO BONUS SUP ${seq}`;
  dbq(`INSERT INTO suppliers (name, phone) VALUES ('${name}','030088800${String(seq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM suppliers WHERE name='${name}';`));
}
async function makePo(supplierId, qty = 20, bonus = 0) {
  const r = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      items: [{
        product_id: prodA, pack_size: 10, ordered_quantity: qty,
        unit_purchase_price: 50, item_discount_percentage: 0, unit_bonus: bonus,
      }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST PO BONUS CAT');
       INSERT INTO brands (name) VALUES ('TEST PO BONUS BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PO BONUS CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PO BONUS BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('POB-A','TEST POB ORDERED',10,0,500,1000,50,100,900,90,${catId},${brandId},'POB-A-BC');`);
  prodA = Number(dbq("SELECT id FROM products WHERE product_code='POB-A';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  cashId = Number(dbq("SELECT id FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  const loginJson = await resp.json();
  assert.equal(resp.status, 200, JSON.stringify(loginJson));
  adminToken = loginJson.token;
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

test('PO receive endpoint: bonus added when ordered bonus is 0 stocks in free', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, 20, 0);
  const cash0 = bal(cashId); const stock0 = stock(prodA);
  const recv = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [{ product_id: prodA, unit_quantity: 20, unit_bonus: 5, batch: 'BONUS1', expiry: '2028-01-31' }],
    },
  });
  assert.equal(recv.status, 200, JSON.stringify(recv.json).slice(0, 500));
  const piId = recv.json.purchase_invoice.id;
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${piId};`)), 1000,
    'total charges paid units only (20 x 50), bonus free');
  assert.equal(bal(cashId), cash0 - 1000);
  assert.equal(stock(prodA), stock0 + 25, 'stock rises by paid + bonus');
  assert.equal(Number(dbq(
    `SELECT quantity FROM batches WHERE product_id=${prodA} AND batch_number='BONUS1';`)), 25);
  const item = dbq(
    `SELECT unit_quantity || '|' || unit_bonus || '|' || quantity || '|' || sub_total || '|' || avg_price
       FROM purchase_invoice_items WHERE purchase_invoice_id=${piId} AND product_id=${prodA};`);
  assert.equal(item, '20|5|25|1000|40', 'avg cost spreads 1000 over 25 units');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
});

test('PI create against PO: bonus beyond ordered bonus (ordered 2, receive 8) saves', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, 20, 2);
  const cash0 = bal(cashId); const stock0 = stock(prodA);
  seq += 1;
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, invoice_number: `PO-BONUS-PI-${seq}`,
      invoice_amount: 1000, total_amount: 1000, total_paid: 1000,
      purchase_order_id: po.id, receipt_key: crypto.randomUUID(),
      items: [{
        product_id: prodA, pack_size: 10, pack_quantity: 2, unit_quantity: 20,
        pack_purchase_price: 500, unit_purchase_price: 50, sub_total: 1000,
        pack_sale_price: 1000, unit_sale_price: 100, margin: 0,
        avg_price: 50, quantity: 28, unit_bonus: 8, pack_bonus: 0.8,
        batch: 'BONUS2', expiry: '2028-06-30',
      }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 500));
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${r.json.id};`)), 1000);
  assert.equal(bal(cashId), cash0 - 1000);
  assert.equal(stock(prodA), stock0 + 28);
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
});

test('bonus-only extra on partial receive; paid-qty cap still rejects', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, 20, 0);
  const stock0 = stock(prodA);
  // Receive half the paid units plus bonus that was never ordered.
  const recv = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [{ product_id: prodA, unit_quantity: 10, unit_bonus: 3, batch: 'BONUS3', expiry: '2028-03-31' }],
    },
  });
  assert.equal(recv.status, 200, JSON.stringify(recv.json).slice(0, 500));
  assert.equal(stock(prodA), stock0 + 13);
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'partially_received');
  // Paid units beyond remaining still 422, even with bonus attached.
  const over = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [{ product_id: prodA, unit_quantity: 11, unit_bonus: 1 }],
    },
  });
  assert.equal(over.status, 422, JSON.stringify(over.json).slice(0, 400));
  assert.equal(stock(prodA), stock0 + 13, 'rejected receipt stocks nothing');
  // Remainder + more un-ordered bonus completes the PO.
  const recv2 = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [{ product_id: prodA, unit_quantity: 10, unit_bonus: 2, batch: 'BONUS3', expiry: '2028-03-31' }],
    },
  });
  assert.equal(recv2.status, 200, JSON.stringify(recv2.json).slice(0, 500));
  assert.equal(stock(prodA), stock0 + 25);
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
});
