// Wholesale below-purchase guard (Malik, 2026-12-14): open price field
// must never save/edit below purchase price. Pack/unit, item + bill
// discount, bonus units, batch cost; equal allowed; no override.
// Create, update, held-draft post and booker conversion all funnel
// through calculateAndValidateSale.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3463;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `wsbelow-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
const SQLITE_PATH = process.env.SQLITE_PATH;

let server; let agent; let adminToken; let adminId;
let productId; let namedId;
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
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
// pack_size 10, purchase Rs.50/unit (Rs.500/pack).
function body({ qty = 10, price = 72, packPrice = 720, disc = 0, bonus = 0, batch = null, ...extra } = {}) {
  const gross = Math.round(qty * price * 100) / 100;
  const net = gross * (1 - disc / 100);
  const total = Math.round(net - Number(extra.discount_amount || 0));
  return {
    invoice_type: 'debit', sale_type: 'wholesale', wholesale_type: 'pack',
    customer_id: namedId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: gross, total, total_receive: total,
    items: [{
      product_id: productId, pack_size: 10, pack_quantity: qty / 10,
      unit_quantity: qty, quantity: qty, pack_price: packPrice, price,
      item_discount_percentage: disc, sub_total: net,
      bonus, unit_bonus: bonus, pack_bonus: bonus / 10,
      ...(batch ? { batch_number: batch } : {}),
    }],
    ...extra,
  };
}
const wsCount = () => Number(dbq("SELECT COUNT(*) FROM sale_invoices WHERE sale_type='wholesale';"));

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok) break; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  dbq(`INSERT INTO categories (name) VALUES ('TEST BC CAT');
       INSERT INTO brands (name) VALUES ('TEST BC BRAND');
       INSERT INTO customers (name, phone) VALUES ('TEST BC Traders','03000000009');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST BC CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST BC BRAND';"));
  namedId = Number(dbq("SELECT id FROM customers WHERE name='TEST BC Traders';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('BC-A','TEST BC-A',10,100000,500,1000,50,100,800,80,${catId},${brandId},'BC-A-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='BC-A';"));
  // Batch bought dearer: Rs.60/unit — line naming it must clear 60.
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_purchase_price, unit_purchase_price)
       VALUES (${productId}, 'BC-BATCH-DEAR', '2027-12-31', 5000, 600, 60);`);
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  const login = await api(null, '/api/login', { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;
  adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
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

test('pack price below purchase blocked, clear entered vs purchase, nothing saved', async () => {
  const before = wsCount();
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: body({ price: 49, packPrice: 490 }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.match(r.json.message, /below purchase price/i);
  assert.match(r.json.message, /TEST BC-A/);
  assert.match(r.json.message, /entered Rs\. 49\.00\/unit \(Rs\. 490\.00\/pack\)/);
  assert.match(r.json.message, /purchase price Rs\. 50\.00\/unit \(Rs\. 500\.00\/pack\)/);
  assert.equal(r.json.below_purchase_price, true);
  assert.equal(wsCount(), before);
});

test('unit-only below, zero price, item discount and bill discount all blocked', async () => {
  const before = wsCount();
  for (const [label, b] of [
    ['unit below', body({ qty: 3, price: 49.99, packPrice: 499.9 })],
    ['zero price', body({ price: 0, packPrice: 0 })],
    // 55 less 10% item discount = 49.50 effective.
    ['item discount', body({ price: 55, packPrice: 550, disc: 10 })],
    // 55 x10 = 550 less Rs.60 bill discount = 490 < 500 cost.
    ['bill discount', body({ price: 55, packPrice: 550, discount_amount: 60 })],
    ['bill discount pct', body({ price: 55, packPrice: 550, discount_percentage: 11 })],
    // 55 x10 paid + 2 bonus: net 550 < 12x50=600 cost.
    ['bonus units', body({ price: 55, packPrice: 550, bonus: 2 })],
  ]) {
    const r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: b });
    assert.equal(r.status, 422, `${label}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.message, /below purchase price/i, label);
  }
  assert.equal(wsCount(), before);
});

test('equal to purchase allowed; above with discount/bonus still covering cost allowed', async () => {
  const eq = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: body({ price: 50, packPrice: 500 }),
  });
  assert.equal(eq.status, 201, JSON.stringify(eq.json));
  // 60 less 10% = 54 effective, 10 paid + 0 bonus covers 500.
  const ok = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: body({ price: 60, packPrice: 600, disc: 10 }),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
  // Bonus covered: 70x10=700 vs 12x50=600.
  const okBonus = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: body({ price: 70, packPrice: 700, bonus: 2 }),
  });
  assert.equal(okBonus.status, 201, JSON.stringify(okBonus.json));
});

test('batch purchase cost: dearer batch blocks at product-cost-clearing price', async () => {
  const before = wsCount();
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: body({ price: 55, packPrice: 550, batch: 'BC-BATCH-DEAR' }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.match(r.json.message, /batch purchase price Rs\. 60\.00\/unit/);
  assert.equal(wsCount(), before);
  const ok = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: body({ price: 60, packPrice: 600, batch: 'BC-BATCH-DEAR' }),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
});

test('update/edit below purchase blocked, invoice unchanged', async () => {
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: body({ price: 72, packPrice: 720 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  const r = await api(adminToken, `/api/sale-invoices/${w.json.id}`, {
    method: 'PUT',
    body: body({ price: 40, packPrice: 400, posted_number: w.json.posted_number }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.match(r.json.message, /below purchase price/i);
  assert.equal(dbq(`SELECT total FROM sale_invoices WHERE id=${w.json.id};`), '720');
});

test('held-draft post below purchase blocked', async () => {
  const before = wsCount();
  const d = await api(adminToken, '/api/invoice-drafts', {
    method: 'POST', body: { type: 'sale_wholesale', payload: body({ price: 45, packPrice: 450 }) },
  });
  assert.ok([200, 201].includes(d.status), JSON.stringify(d.json));
  const r = await api(adminToken, `/api/invoice-drafts/${d.json.id}/post`, { method: 'POST', body: {} });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.match(r.json.message, /below purchase price/i);
  assert.equal(wsCount(), before);
});

test('booker conversion below purchase blocked, order not invoiced', async () => {
  dbq(`INSERT INTO order_requests (reference, booker_user_id, customer_id, status, estimated_total, idempotency_key)
       VALUES ('TEST-BC-ORD-1', ${adminId}, ${namedId}, 'accepted', 400, 'test-bc-order-1');`);
  const orderId = dbq("SELECT id FROM order_requests WHERE reference='TEST-BC-ORD-1';");
  // Pack price 400 < purchase 500. Conversion re-resolves price from
  // the customer's remembered rate, so seed that below cost too.
  dbq(`INSERT INTO order_request_items (order_request_id, product_id, pack_size, pack_quantity, unit_quantity, pack_price)
       VALUES (${orderId}, ${productId}, 10, 1, 0, 400);
       INSERT INTO customer_whole_sale_prices (customer_id, product_id, pack_price)
       VALUES (${namedId}, ${productId}, 400)
       ON CONFLICT(customer_id, product_id) DO UPDATE SET pack_price = 400;`);
  const before = wsCount();
  const r = await api(adminToken, `/api/booker/desk/order-requests/${orderId}/convert-to-invoice`, {
    method: 'POST', body: {},
  });
  assert.equal(r.status, 422, JSON.stringify(r.json));
  assert.match(JSON.stringify(r.json), /below purchase price/i);
  assert.equal(wsCount(), before);
  assert.equal(dbq(`SELECT sale_invoice_id IS NULL FROM order_requests WHERE id=${orderId};`), '1');
});

test('retail below purchase unchanged (guard is wholesale-only)', async () => {
  const b = body({ price: 40, packPrice: 400 });
  b.sale_type = 'retail';
  b.items[0].sale_type = 'retail';
  const r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: b });
  assert.equal(r.status, 201, JSON.stringify(r.json));
});
