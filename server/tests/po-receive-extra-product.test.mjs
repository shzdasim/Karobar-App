// Malik 2026-12-17: a product not on the purchase order must still be
// receivable on the same purchase invoice / PO receipt (supplier sent
// extra). Extra rows stock in at entered prices/batch, count in totals,
// purchase_order_item_id NULL, and never change PO completion (ordered
// lines only). Paid qty over ordered also saves (Malik 2026-12-22,
// po-receive-over-quantity); stale PO-item links still 422.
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
const SERVER_PORT = 3951;
const DATE = '2026-12-17';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `po-extra-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let cashId;
let prodA; let prodB; let prodC; let seq = 0;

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
  const name = `TEST PO EXTRA SUP ${seq}`;
  dbq(`INSERT INTO suppliers (name, phone) VALUES ('${name}','030099900${String(seq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM suppliers WHERE name='${name}';`));
}
async function makePo(supplierId, qty = 20) {
  const r = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      items: [{
        product_id: prodA, pack_size: 10, ordered_quantity: qty,
        unit_purchase_price: 50, item_discount_percentage: 0, unit_bonus: 0,
      }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}
const piItem = (productId, qty, unit, sale, extra = {}) => ({
  product_id: productId, pack_size: 10, pack_quantity: qty / 10, unit_quantity: qty,
  pack_purchase_price: unit * 10, unit_purchase_price: unit, sub_total: qty * unit,
  pack_sale_price: sale * 10, unit_sale_price: sale, margin: 0,
  avg_price: unit, quantity: qty, unit_bonus: 0, pack_bonus: 0, ...extra,
});
async function createPi(supplierId, poId, items) {
  seq += 1;
  const total = items.reduce((s, i) => s + i.sub_total, 0);
  return api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: supplierId, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, invoice_number: `PO-EXTRA-PI-${seq}`,
      invoice_amount: total, total_amount: total, total_paid: total,
      purchase_order_id: poId, receipt_key: crypto.randomUUID(), items,
    },
  });
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST PO EXTRA CAT');
       INSERT INTO brands (name) VALUES ('TEST PO EXTRA BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PO EXTRA CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PO EXTRA BRAND';"));
  const mk = (code, name, qty) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
         VALUES ('${code}','${name}',10,${qty},500,1000,50,100,900,90,${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  prodA = mk('POX-A', 'TEST POX ORDERED', 0);
  prodB = mk('POX-B', 'TEST POX EXTRA', 7);
  prodC = mk('POX-C', 'TEST POX EXTRA2', 0);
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

test('PI create against PO: extra product receives, stocks, totals, PO completes on ordered line', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, 20);
  const cash0 = bal(cashId); const stockB0 = stock(prodB);
  const r = await createPi(sup, po.id, [
    piItem(prodA, 20, 50, 100),
    piItem(prodB, 30, 40, 90, {
      unit_bonus: 5, pack_bonus: 0.5, quantity: 35,
      batch: 'EXTRA1', expiry: '2028-01-31',
    }),
  ]);
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 500));
  const piId = r.json.id;
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${piId};`)), 2200);
  assert.equal(bal(cashId), cash0 - 2200, 'cash pays ordered + extra');
  assert.equal(stock(prodA), 20);
  assert.equal(stock(prodB), stockB0 + 35, 'extra qty + bonus stock in');
  assert.equal(Number(dbq(
    `SELECT quantity FROM batches WHERE product_id=${prodB} AND batch_number='EXTRA1';`)), 35);
  assert.equal(dbq(
    `SELECT COALESCE(purchase_order_item_id,'NULL') FROM purchase_invoice_items
      WHERE purchase_invoice_id=${piId} AND product_id=${prodB};`), 'NULL',
  'extra row unlinked to any PO line');
  assert.notEqual(dbq(
    `SELECT COALESCE(purchase_order_item_id,'NULL') FROM purchase_invoice_items
      WHERE purchase_invoice_id=${piId} AND product_id=${prodA};`), 'NULL');
  assert.equal(Number(dbq(
    `SELECT unit_sale_price FROM products WHERE id=${prodB};`)), 90, 'entered sale price applied');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
});

test('extra-only receipt is partially_received; ordered remainder still receivable with another extra', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, 20);
  const r = await createPi(sup, po.id, [piItem(prodC, 10, 50, 100, { batch: 'EXTRA2', expiry: '2028-06-30' })]);
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 500));
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'partially_received');
  const got = await api(`/api/purchase-orders/${po.id}`);
  assert.equal(got.status, 200, JSON.stringify(got.json).slice(0, 300));
  const lineA = (got.json.items || []).find((i) => Number(i.product_id) === prodA);
  assert.equal(Number(lineA.remaining_quantity), 20, 'extra does not eat ordered remaining');
  // Receive the ordered remainder through the PO receive endpoint,
  // plus another extra product at entered prices.
  const stockB0 = stock(prodB);
  const recv = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [
        { product_id: prodA, unit_quantity: 20, unit_bonus: 0 },
        {
          product_id: prodB, unit_quantity: 10, unit_bonus: 0, pack_size: 10,
          unit_purchase_price: 45, unit_sale_price: 95, whole_sale_unit_price: 85,
          batch: 'EXTRA3', expiry: '2028-03-31',
        },
      ],
    },
  });
  assert.equal(recv.status, 200, JSON.stringify(recv.json).slice(0, 500));
  const piId = recv.json.purchase_invoice.id;
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${piId};`)), 1450);
  assert.equal(stock(prodB), stockB0 + 10);
  assert.equal(dbq(
    `SELECT COALESCE(purchase_order_item_id,'NULL') FROM purchase_invoice_items
      WHERE purchase_invoice_id=${piId} AND product_id=${prodB};`), 'NULL');
  assert.equal(Number(dbq(
    `SELECT unit_purchase_price FROM purchase_invoice_items
      WHERE purchase_invoice_id=${piId} AND product_id=${prodB};`)), 45);
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
});

test('paid qty over ordered saves; stale PO-item link and invalid extra product still reject', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, 20);
  const stockA0 = stock(prodA);
  const over = await createPi(sup, po.id, [piItem(prodA, 30, 50, 100)]);
  assert.equal(over.status, 201, JSON.stringify(over.json).slice(0, 400));
  assert.equal(stock(prodA), stockA0 + 30, 'all 30 paid units stock in');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
  const po2 = await makePo(sup, 20);
  const stale = await createPi(sup, po2.id, [
    piItem(prodB, 10, 40, 90, { purchase_order_item_id: 999999 }),
  ]);
  assert.equal(stale.status, 422, JSON.stringify(stale.json).slice(0, 400));
  const badExtra = await api(`/api/purchase-orders/${po2.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [{ product_id: 999999, unit_quantity: 10, unit_bonus: 0 }],
    },
  });
  assert.equal(badExtra.status, 422, JSON.stringify(badExtra.json).slice(0, 400));
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po2.id};`), 'ordered');
});

test('edit PO-generated invoice: resending receipt_key + adding extra product saves after PO received', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, 20);
  const r = await createPi(sup, po.id, [piItem(prodA, 20, 50, 100)]);
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  const piId = r.json.id;
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
  const got = await api(`/api/purchase-invoices/${piId}`);
  assert.equal(got.status, 200);
  const inv = got.json.data || got.json;
  const stockC0 = stock(prodC); const cash0 = bal(cashId);
  // Exact City-form behaviour: stored purchase_order_id + receipt_key resent.
  const items = [
    piItem(prodA, 20, 50, 100, { purchase_order_item_id: inv.items[0].purchase_order_item_id }),
    piItem(prodC, 10, 60, 120, { batch: 'EDIT-EXTRA', expiry: '2028-09-30' }),
  ];
  const total = items.reduce((s, i) => s + i.sub_total, 0);
  const put = await api(`/api/purchase-invoices/${piId}`, {
    method: 'PUT',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, invoice_number: inv.invoice_number,
      invoice_amount: total, total_amount: total, total_paid: total,
      purchase_order_id: po.id, receipt_key: inv.receipt_key, items,
    },
  });
  assert.equal(put.status, 200, JSON.stringify(put.json).slice(0, 500));
  assert.equal(stock(prodC), stockC0 + 10, 'extra added on edit stocks in');
  assert.equal(bal(cashId), cash0 - 600, 'only extra amount leaves cash');
  assert.equal(dbq(`SELECT COALESCE(purchase_order_item_id,'NULL') FROM purchase_invoice_items WHERE purchase_invoice_id=${piId} AND product_id=${prodC};`), 'NULL');
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'received');
  // Save again unchanged (idempotent edit) also works.
  const put2 = await api(`/api/purchase-invoices/${piId}`, {
    method: 'PUT',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, invoice_number: inv.invoice_number,
      invoice_amount: total, total_amount: total, total_paid: total,
      purchase_order_id: po.id, receipt_key: inv.receipt_key, items,
    },
  });
  assert.equal(put2.status, 200, JSON.stringify(put2.json).slice(0, 400));
  assert.equal(bal(cashId), cash0 - 600);
});
