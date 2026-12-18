// Malik 2026-12-17: a product not on the purchase order must still be
// receivable on the same purchase invoice / PO receipt (supplier sent
// extra). Extra rows stock in at entered prices/batch, count in totals,
// purchase_order_item_id NULL, and never change PO completion (ordered
// lines only). Ordered-line caps and stale PO-item links still 422.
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
const SERVER_PORT = 3957;
const DATE = '2026-12-17';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `po-committed-${process.pid}-`));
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


test('summary: still-to-receive over awaiting-delivery orders only, cancelled/received/partially-received excluded', async () => {
  const sup = makeSupplier();
  const today = new Date().toLocaleDateString('en-CA');
  const mkPo = (status, qty, price, disc = 0, expected = today) => {
    dbq(`INSERT INTO purchase_orders (date, supplier_id, status, expected_received_date) VALUES ('${DATE}', ${sup}, '${status}', '${expected}');`);
    const id = Number(dbq(`SELECT MAX(id) FROM purchase_orders;`));
    dbq(`INSERT INTO purchase_order_items (purchase_order_id, product_id, ordered_quantity, pack_size, unit_purchase_price, item_discount_percentage) VALUES (${id}, ${prodA}, ${qty}, 10, ${price}, ${disc});`);
    return id;
  };
  const dueToday = mkPo('ordered', 20, 50); // 1000, 2 packs, due today
  const cancelled = mkPo('cancelled', 100, 50); // History only
  const received = mkPo('received', 100, 50);   // History only
  const yesterday = new Date(Date.now() - 86400000).toLocaleDateString('en-CA');
  const partial = mkPo('partially_received', 30, 50, 10, yesterday); // delivery arrived, short-supplied: NOT overdue, NOT still to receive
  const overdue = mkPo('ordered', 10, 100, 0, yesterday); // genuinely overdue awaiting delivery: +1000, +1 pack
  const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString('en-CA');
  const upcoming = mkPo('ordered', 30, 10, 0, tomorrow); // upcoming only: +300, +3 packs
  const itemId = Number(dbq(`SELECT id FROM purchase_order_items WHERE purchase_order_id=${partial};`));
  dbq(`INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, purchase_order_id, status)
       VALUES (${sup}, 'CV-1', '${DATE}', 'CV-1', 450, 450, ${partial}, 'posted');`);
  const piId = Number(dbq(`SELECT MAX(id) FROM purchase_invoices;`));
  dbq(`INSERT INTO purchase_invoice_items (purchase_invoice_id, product_id, purchase_order_item_id, pack_size, pack_quantity, unit_quantity, pack_purchase_price, unit_purchase_price, pack_sale_price, unit_sale_price, margin, sub_total, avg_price, quantity)
       VALUES (${piId}, ${prodA}, ${itemId}, 10, 1, 10, 500, 50, 1000, 100, 0, 500, 50, 10);`);
  // Malik 2026-12-18: partly received orders must not inflate the
  // cards (110 phantom overdue). Only 'ordered' counts: 1000 due
  // today + 1000 overdue + 300 upcoming = 2300, 6 packs, 3 active.
  const r = await api('/api/purchase-orders?per_page=1');
  assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 300));
  assert.equal(r.json.data.length, 1, 'page size 1 proves summary is not page-local');
  const s = r.json.summary;
  assert.ok(s, 'summary present');
  assert.equal(s.committed_value, 2300);
  assert.equal(s.packs_in_pipeline, 6);
  assert.equal(s.active_orders, 3);
  assert.equal(s.due_today_orders, 1);
  assert.equal(s.overdue_orders, 1);
  assert.equal(s.upcoming_orders, 1);
  // Per-bucket money/packs follow the clicked card/tab.
  assert.equal(s.overdue_value, 1000); assert.equal(s.overdue_packs, 1);
  assert.equal(s.due_today_value, 1000); assert.equal(s.due_today_packs, 2);
  assert.equal(s.upcoming_value, 300); assert.equal(s.upcoming_packs, 3);
  // Card/tab filters are server-side before pagination. Upcoming is
  // future-only and must not include Due Today.
  for (const [filter, id] of [['overdue', overdue], ['today', dueToday], ['upcoming', upcoming]]) {
    const f = await api(`/api/purchase-orders?delivery_filter=${filter}&per_page=1`);
    assert.equal(f.status, 200, JSON.stringify(f.json).slice(0, 300));
    assert.equal(f.json.total, 1, filter);
    assert.deepEqual(f.json.data.map((po) => po.id), [id], filter);
    assert.equal(f.json.summary.active_orders, 3, 'summary stays global for the other cards');
  }
  const byDate = await api(`/api/purchase-orders?delivery_date=${tomorrow}`);
  assert.deepEqual(byDate.json.data.map((po) => po.id), [upcoming]);
  assert.equal(byDate.json.summary.selected_date_orders, 1);
  assert.equal(byDate.json.summary.selected_date_value, 300);
  assert.equal(byDate.json.summary.selected_date_packs, 3);
  assert.equal((await api('/api/purchase-orders?delivery_filter=soon')).status, 422);
  assert.equal((await api('/api/purchase-orders?delivery_date=18-12-2026')).status, 422);
  // supplier search narrows summary too
  const none = await api('/api/purchase-orders?supplier=NO-SUCH-SUPPLIER-XYZ');
  assert.equal(none.json.summary.committed_value, 0);
  assert.equal(none.json.summary.active_orders, 0);
  assert.equal(none.json.summary.history_orders, 0);
  // All = still to receive: list total must equal the tab/Active count.
  // Cancelled must not pad the All list (the count mismatch Malik saw).
  const all = await api('/api/purchase-orders?per_page=100');
  assert.equal(all.json.total, all.json.summary.active_orders, 'All total equals Still to Receive count');
  assert.deepEqual(new Set(all.json.data.map((po) => po.id)), new Set([dueToday, overdue, upcoming]));
  // A fully invoiced 'ordered' PO (remaining zero) is History, not All.
  const fullyInvoiced = mkPo('ordered', 10, 50);
  const fiItem = Number(dbq(`SELECT id FROM purchase_order_items WHERE purchase_order_id=${fullyInvoiced};`));
  dbq(`INSERT INTO purchase_invoices (supplier_id, posted_number, posted_date, invoice_number, invoice_amount, total_amount, purchase_order_id, status)
       VALUES (${sup}, 'CV-2', '${DATE}', 'CV-2', 500, 500, ${fullyInvoiced}, 'posted');`);
  const fiPi = Number(dbq(`SELECT MAX(id) FROM purchase_invoices;`));
  dbq(`INSERT INTO purchase_invoice_items (purchase_invoice_id, product_id, purchase_order_item_id, pack_size, pack_quantity, unit_quantity, pack_purchase_price, unit_purchase_price, pack_sale_price, unit_sale_price, margin, sub_total, avg_price, quantity)
       VALUES (${fiPi}, ${prodA}, ${fiItem}, 10, 1, 10, 500, 50, 1000, 100, 0, 500, 50, 10);`);
  const all2 = await api('/api/purchase-orders?per_page=100');
  assert.equal(all2.json.total, 3, 'fully invoiced ordered PO leaves All');
  assert.equal(all2.json.summary.active_orders, 3);
  assert.ok(!all2.json.data.some((po) => po.id === fullyInvoiced));
  // History is separate and clear, and its count matches its list.
  const hist = await api('/api/purchase-orders?delivery_filter=history&per_page=100');
  assert.equal(hist.status, 200, JSON.stringify(hist.json).slice(0, 300));
  assert.equal(hist.json.total, hist.json.summary.history_orders, 'History total equals History count');
  assert.deepEqual(new Set(hist.json.data.map((po) => po.id)),
    new Set([cancelled, received, partial, fullyInvoiced]));
});
