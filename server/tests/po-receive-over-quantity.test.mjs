// Malik 2026-12-22: supplier sent more paid units than ordered
// (MUCAINE ordered 12, invoice quantity changed to 14) and save was
// blocked by the remaining-quantity cap. Over-receipt is a real paid
// purchase: all entered units stock in and are charged/taxed, the PO
// line's remaining floors at 0 (extra never offsets another line),
// PO completion follows every ordered line, and the received
// product's User Demand is fulfilled. Scratch SQLite only.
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
const SERVER_PORT = 3991;
const DATE = '2026-12-22';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `po-over-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let cashId;
let prodA; let prodB; let seq = 0;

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
  const name = `TEST PO OVER SUP ${seq}`;
  dbq(`INSERT INTO suppliers (name, phone) VALUES ('${name}','030077700${String(seq).padStart(2, '0')}');`);
  return Number(dbq(`SELECT id FROM suppliers WHERE name='${name}';`));
}
async function makePo(supplierId, lines) {
  const r = await api('/api/purchase-orders', {
    method: 'POST',
    body: {
      supplier_id: supplierId, date: DATE, expected_received_date: DATE,
      items: lines.map((l) => ({
        product_id: l.product_id, pack_size: 1, ordered_quantity: l.qty,
        unit_purchase_price: l.price, item_discount_percentage: 0, unit_bonus: 0,
      })),
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 400));
  return r.json;
}
function addDemand(productId, qty = 1) {
  dbq(`INSERT INTO user_demands (product_id, requested_name, requested_quantity, status)
       VALUES (${productId}, 'TEST OVER DEMAND', ${qty}, 'pending');`);
  return Number(dbq('SELECT MAX(id) FROM user_demands;'));
}
const demandStatus = (id) => dbq(`SELECT status FROM user_demands WHERE id=${id};`);
async function poLine(poId, productId) {
  const got = await api(`/api/purchase-orders/${poId}`);
  assert.equal(got.status, 200, JSON.stringify(got.json).slice(0, 300));
  return {
    order: got.json,
    line: (got.json.items || []).find((i) => Number(i.product_id) === productId),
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
  dbq(`INSERT INTO categories (name) VALUES ('TEST PO OVER CAT');
       INSERT INTO brands (name) VALUES ('TEST PO OVER BRAND');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PO OVER CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PO OVER BRAND';"));
  const mk = (code, name, purchase, sale) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
         VALUES ('${code}','${name}',1,0,${purchase},${sale},${purchase},${sale},${sale},${sale},${catId},${brandId},'${code}-BC');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  prodA = mk('POO-A', 'MUCAINE SYRUP 120ML', 225.25, 265);
  prodB = mk('POO-B', 'TEST POO OTHER', 100, 150);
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

test('exact screenshot path: ordered 12, purchase invoice qty 14 + bonus 1 saves with exact stock/money/tax', async () => {
  const sup = makeSupplier();
  const demandId = addDemand(prodA, 12);
  const po = await makePo(sup, [{ product_id: prodA, qty: 12, price: 225.25 }]);
  assert.equal(demandStatus(demandId), 'ordered', 'PO creation marks demand ordered');
  const cash0 = bal(cashId); const stock0 = stock(prodA);
  seq += 1;
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, invoice_number: `PO-OVER-PI-${seq}`,
      invoice_amount: 3153.50, total_amount: 3169.27, total_paid: 3169.27,
      purchase_order_id: po.id, receipt_key: crypto.randomUUID(),
      items: [{
        product_id: prodA, pack_size: 1, pack_quantity: 14, unit_quantity: 14,
        pack_purchase_price: 225.25, unit_purchase_price: 225.25, sub_total: 3153.50,
        pack_sale_price: 265, unit_sale_price: 265, whole_sale_pack_price: 265,
        whole_sale_unit_price: 265, margin: 0, avg_price: 210.23,
        quantity: 15, unit_bonus: 1, pack_bonus: 1,
        batch: 'OVER14', expiry: '2028-12-31', adv_tax_rate: 0.5,
      }],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 600));
  const piId = r.json.id;
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${piId};`)), 3169.27,
    '14 paid units charged + Adv 0.5% (15.77), bonus free');
  assert.equal(Number(dbq(`SELECT advance_tax_amount FROM purchase_invoices WHERE id=${piId};`)), 15.77);
  assert.equal(bal(cashId), cash0 - 3169.27, 'cash pays for both extra units and their tax');
  assert.equal(stock(prodA), stock0 + 15, '14 paid + 1 bonus stock in');
  assert.equal(Number(dbq(
    `SELECT quantity FROM batches WHERE product_id=${prodA} AND batch_number='OVER14';`)), 15);
  assert.equal(dbq(
    `SELECT unit_quantity || '|' || unit_bonus || '|' || quantity || '|' || sub_total || '|' || adv_tax_amount || '|' || avg_price
       FROM purchase_invoice_items WHERE purchase_invoice_id=${piId} AND product_id=${prodA};`),
  '14|1|15|3153.5|15.77|210.2333');
  assert.notEqual(dbq(
    `SELECT COALESCE(purchase_order_item_id,'NULL') FROM purchase_invoice_items
      WHERE purchase_invoice_id=${piId} AND product_id=${prodA};`), 'NULL',
  'extra units stay linked to the ordered line they over-received');
  const { order, line } = await poLine(po.id, prodA);
  assert.equal(order.status, 'received');
  assert.equal(Number(line.received_quantity), 14, 'received shows the true 14, not capped at 12');
  assert.equal(Number(line.remaining_quantity), 0, 'remaining floors at 0, never negative');
  assert.equal(demandStatus(demandId), 'fulfilled');
});

test('PO receive endpoint: partial then over-receive one line; extra does not offset a short line', async () => {
  const sup = makeSupplier();
  const demandA = addDemand(prodA, 12);
  const po = await makePo(sup, [
    { product_id: prodA, qty: 12, price: 225.25 },
    { product_id: prodB, qty: 10, price: 100 },
  ]);
  const first = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [
        { product_id: prodA, unit_quantity: 10, unit_bonus: 0, batch: 'OVER-P1', expiry: '2028-12-31' },
        { product_id: prodB, unit_quantity: 9, unit_bonus: 0, batch: 'OVER-P2', expiry: '2028-12-31' },
      ],
    },
  });
  assert.equal(first.status, 200, JSON.stringify(first.json).slice(0, 500));
  assert.equal(dbq(`SELECT status FROM purchase_orders WHERE id=${po.id};`), 'partially_received');
  // A fresh demand for the short product must not be fulfilled by
  // over-receiving a different product.
  const demandB = addDemand(prodB, 1);
  const cash0 = bal(cashId); const stockA0 = stock(prodA); const stockB0 = stock(prodB);
  const second = await api(`/api/purchase-orders/${po.id}/receive`, {
    method: 'POST',
    body: {
      payment_method: 'cash', posted_date: DATE, receipt_key: crypto.randomUUID(),
      items: [
        { product_id: prodA, unit_quantity: 4, unit_bonus: 0, batch: 'OVER-P1', expiry: '2028-12-31' },
      ],
    },
  });
  assert.equal(second.status, 200, JSON.stringify(second.json).slice(0, 500));
  const piId = second.json.purchase_invoice.id;
  assert.equal(Number(dbq(`SELECT total_amount FROM purchase_invoices WHERE id=${piId};`)), 901,
    'all 4 units charged (4 x 225.25), including 2 over ordered');
  assert.equal(bal(cashId), cash0 - 901);
  assert.equal(stock(prodA), stockA0 + 4);
  assert.equal(stock(prodB), stockB0, 'short line stock untouched by extra on another line');
  const a = await poLine(po.id, prodA);
  const b = await poLine(po.id, prodB);
  assert.equal(a.order.status, 'partially_received', 'PO not complete while B is short');
  assert.equal(Number(a.line.received_quantity), 14);
  assert.equal(Number(a.line.remaining_quantity), 0);
  assert.equal(Number(b.line.received_quantity), 9);
  assert.equal(Number(b.line.remaining_quantity), 1, 'extra 2 on A do not cover B remaining 1');
  assert.equal(demandStatus(demandA), 'fulfilled');
  assert.equal(demandStatus(demandB), 'pending');
});

test('duplicate rows for one ordered line may together exceed ordered quantity', async () => {
  const sup = makeSupplier();
  const po = await makePo(sup, [{ product_id: prodA, qty: 12, price: 225.25 }]);
  const stock0 = stock(prodA); const cash0 = bal(cashId);
  seq += 1;
  const item = (batch) => ({
    product_id: prodA, pack_size: 1, pack_quantity: 7, unit_quantity: 7,
    pack_purchase_price: 225.25, unit_purchase_price: 225.25, sub_total: 1576.75,
    pack_sale_price: 265, unit_sale_price: 265, whole_sale_pack_price: 265,
    whole_sale_unit_price: 265, margin: 0, avg_price: 225.25,
    quantity: 7, unit_bonus: 0, pack_bonus: 0, batch, expiry: '2028-12-31',
    adv_tax_rate: 0,
  });
  const r = await api('/api/purchase-invoices', {
    method: 'POST',
    body: {
      supplier_id: sup, invoice_type: 'debit', payment_method: 'cash',
      posted_date: DATE, invoice_number: `PO-OVER-PI-${seq}`,
      invoice_amount: 3153.50, total_amount: 3153.50, total_paid: 3153.50,
      purchase_order_id: po.id, receipt_key: crypto.randomUUID(),
      items: [item('OVER-D1'), item('OVER-D2')],
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 600));
  assert.equal(stock(prodA), stock0 + 14);
  assert.equal(bal(cashId), cash0 - 3153.50);
  const { order, line } = await poLine(po.id, prodA);
  assert.equal(order.status, 'received');
  assert.equal(Number(line.received_quantity), 14);
  assert.equal(Number(line.remaining_quantity), 0);
});
