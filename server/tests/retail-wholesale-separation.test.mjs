// Retail/wholesale separation Stages 1-2 (2026-12-14, Malik):
// SI-/WS- series, wholesale-only customer price memory (price+discount),
// missing wholesale price warning, sale_system mode enforcement,
// channel permissions, per-channel credit, licence per channel print,
// report channel filter. Retail price memory must NOT exist.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3461;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `rwsep-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let retailOnlyToken;
let productId; let noWsProductId; let walkInId; let custSeq = 0;

function dbq(sql) { return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim(); }
function makeCustomer(label, extra = '') {
  custSeq += 1;
  const name = `TEST RW ${label} ${custSeq}`;
  dbq(`INSERT INTO customers (name, phone ${extra ? ',' + extra.split('=')[0] : ''}) VALUES ('${name}','030077700${String(custSeq).padStart(2, '0')}'${extra ? ',' + extra.split('=')[1] : ''});`);
  return Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
}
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
  try { json = JSON.parse(text); } catch { /* print HTML */ }
  return { status: resp.status, json, text };
}
async function login(email, password) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
function saleBody(customerId, saleType, items, extra = {}) {
  const gross = Math.round(items.reduce((s, i) => s + i.quantity * i.price, 0) * 100) / 100;
  const itemDisc = Math.round(items.reduce((s, i) => s + i.quantity * i.price * (i.item_discount_percentage || 0) / 100, 0) * 100) / 100;
  const total = Math.round(gross - itemDisc);
  return {
    invoice_type: 'debit', sale_type: saleType, wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: gross, total, total_receive: total, items, ...extra,
  };
}
const line = (pid, qty, price, disc = 0) => ({
  product_id: pid, pack_size: 10, quantity: qty, price,
  item_discount_percentage: disc, sub_total: qty * price * (1 - disc / 100),
});

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  dbq(`INSERT INTO categories (name) VALUES ('TEST RW CAT');
       INSERT INTO brands (name) VALUES ('TEST RW BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST RW CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST RW BRAND';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
       VALUES ('RW-A','TEST RW-A',10,100000,500,1000,50,100,800,80,${catId},${brandId},'RW-A-BC');
       INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('RW-B','TEST RW-B NO WS',10,100000,500,1000,50,100,${catId},${brandId},'RW-B-BC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='RW-A';"));
  noWsProductId = Number(dbq("SELECT id FROM products WHERE product_code='RW-B';"));
  dbq("UPDATE accounts SET current_balance = 1000000, opening_balance = 1000000 WHERE type='cash' AND is_default=1;");
  // Retail-only cashier: role with sale-invoice.create + retail channel only.
  const adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const adminHash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST RW RETAIL','rw-retail@karobar.test','${adminHash}','active');
       INSERT INTO roles (name, guard_name) VALUES ('RW Retail Cashier','sanctum');`);
  const uid = Number(dbq("SELECT id FROM users WHERE email='rw-retail@karobar.test';"));
  const roleId = Number(dbq("SELECT id FROM roles WHERE name='RW Retail Cashier';"));
  dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (${roleId}, 'AppModelsUser', ${uid});
       INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
         SELECT id, ${roleId} FROM permissions WHERE name IN ('sale-invoice.create','sale-invoice.view','sale-invoice.retail','customer.view');`);
  adminToken = await login('admin@example.com', 'password');
  retailOnlyToken = await login('rw-retail@karobar.test', 'password');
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

test('series: retail SI-, wholesale WS-, independent sequences, new-code preview', async () => {
  const cust = makeCustomer('SERIES');
  const r1 = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(cust, 'retail', [line(productId, 1, 100)]) });
  assert.equal(r1.status, 201, JSON.stringify(r1.json));
  assert.match(r1.json.posted_number, /^SI-\d{6}$/);
  const w1 = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(cust, 'wholesale', [line(productId, 10, 80)]) });
  assert.equal(w1.status, 201, JSON.stringify(w1.json));
  assert.match(w1.json.posted_number, /^WS-\d{6}$/);
  const r2 = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: saleBody(cust, 'retail', [line(productId, 1, 100)]) });
  assert.equal(Number(r2.json.posted_number.slice(3)), Number(r1.json.posted_number.slice(3)) + 1, 'retail sequence unaffected by wholesale');
  const preview = await api(adminToken, '/api/sale-invoices/new-code?sale_type=wholesale');
  assert.match(preview.json.posted_number, /^WS-\d{6}$/);
  assert.equal(Number(preview.json.posted_number.slice(3)), Number(w1.json.posted_number.slice(3)) + 1);
  // Drawer movement channel-tagged, one drawer.
  assert.equal(dbq(`SELECT channel FROM account_transactions WHERE reference_type='sale_invoice' AND reference_id=${w1.json.id};`), 'wholesale');
  assert.equal(dbq(`SELECT channel FROM account_transactions WHERE reference_type='sale_invoice' AND reference_id=${r1.json.id};`), 'retail');
});

test('wholesale price memory: save updates price+discount, next bill picks up; retail untouched', async () => {
  const cust = makeCustomer('MEMORY');
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'wholesale', [line(productId, 10, 72, 5)]),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  assert.equal(w.json.price_memory_updated, 1);
  const prices = await api(adminToken, `/api/customers/${cust}/channel-prices?channel=wholesale`);
  assert.equal(prices.status, 200);
  const mem = prices.json.find((p) => p.product_id === productId);
  assert.ok(mem, 'memory row exists');
  assert.equal(mem.price, 72);
  assert.equal(mem.pack_price, 720);
  assert.equal(mem.discount_percentage, 5);
  assert.equal(mem.source, 'customer_memory');
  // Override on next bill updates memory.
  const w2 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'wholesale', [line(productId, 10, 70, 7)]),
  });
  assert.equal(w2.status, 201);
  const prices2 = await api(adminToken, `/api/customers/${cust}/channel-prices?channel=wholesale`);
  const mem2 = prices2.json.find((p) => p.product_id === productId);
  assert.equal(mem2.price, 70);
  assert.equal(mem2.discount_percentage, 7);
  // Retail sale does NOT create/update memory (Malik correction).
  const cust2 = makeCustomer('RETAILONLY');
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust2, 'retail', [line(productId, 2, 90, 10)]),
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.price_memory_updated, 0);
  const retailPrices = await api(adminToken, `/api/customers/${cust2}/channel-prices?channel=retail`);
  assert.deepEqual(retailPrices.json, []);
  assert.equal(dbq(`SELECT COUNT(*) FROM customer_channel_prices WHERE customer_id=${cust2};`), '0');
  // Walk-in wholesale cannot save at all now (named customer required,
  // Malik 2026-12-14) — and so cannot pollute memory either.
  const walk = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(walkInId, 'wholesale', [line(productId, 10, 60)]),
  });
  assert.equal(walk.status, 422);
  assert.match(walk.json.message, /named wholesale customer/i);
  assert.equal(dbq(`SELECT COUNT(*) FROM customer_channel_prices WHERE customer_id=${walkInId};`), '0');
});

test('missing wholesale price warns, never silent retail fallback', async () => {
  const cust = makeCustomer('WARN');
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'wholesale', [line(noWsProductId, 10, 55)]),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  assert.equal(w.json.channel_warnings.length, 1);
  assert.match(w.json.channel_warnings[0].message, /no wholesale price/i);
  // Entered price kept as-is (55, not retail 100).
  assert.equal(Number(dbq(`SELECT price FROM sale_invoice_items WHERE sale_invoice_id=${w.json.id};`)), 55);
  // Second bill: memory exists, no warning.
  const w2 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'wholesale', [line(noWsProductId, 10, 55)]),
  });
  assert.equal(w2.json.channel_warnings.length, 0);
});

test('mode enforcement: retail-only blocks wholesale API, wholesale-only blocks retail', async () => {
  const cust = makeCustomer('MODE');
  let set = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'retail' } });
  assert.equal(set.status, 200, JSON.stringify(set.json).slice(0, 200));
  const blocked = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'wholesale', [line(productId, 10, 80)]),
  });
  assert.equal(blocked.status, 422);
  assert.match(blocked.json.message, /Retail Only/i);
  const okRetail = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'retail', [line(productId, 1, 100)]),
  });
  assert.equal(okRetail.status, 201);
  set = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'wholesale' } });
  assert.equal(set.status, 200);
  const blockedRetail = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'retail', [line(productId, 1, 100)]),
  });
  assert.equal(blockedRetail.status, 422);
  assert.match(blockedRetail.json.message, /Wholesale Only/i);
  const bad = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'banana' } });
  assert.equal(bad.status, 422);
  set = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'retail_wholesale' } });
  assert.equal(set.status, 200);
});

test('channel permission: retail-only cashier cannot wholesale, can retail', async () => {
  const cust = makeCustomer('PERM');
  const blocked = await api(retailOnlyToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'wholesale', [line(productId, 10, 80)]),
  });
  assert.equal(blocked.status, 403, JSON.stringify(blocked.json));
  const ok = await api(retailOnlyToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'retail', [line(productId, 1, 100)]),
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.json));
});

test('customer type + per-channel credit limits and days', async () => {
  const created = await api(adminToken, '/api/customers', {
    method: 'POST',
    body: {
      name: `TEST RW CREDIT ${++custSeq}`, phone: '03008880001', customer_type: 'wholesale',
      retail_credit_limit: 500, retail_credit_days: 7,
      wholesale_credit_limit: 5000, wholesale_credit_days: 45,
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json).slice(0, 300));
  const cust = created.json.id || created.json.data?.id;
  assert.ok(cust);
  const badType = await api(adminToken, '/api/customers', {
    method: 'POST', body: { name: `TEST RW BAD ${++custSeq}`, customer_type: 'banana' },
  });
  assert.equal(badType.status, 422);
  // Wholesale credit within wholesale limit (over retail limit) passes, due +45d.
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'wholesale', [line(productId, 25, 80)],
      { invoice_type: 'credit', total_receive: 0 }),
  });
  assert.equal(w.status, 201, JSON.stringify(w.json).slice(0, 300));
  assert.equal(dbq(`SELECT due_date FROM sale_invoices WHERE id=${w.json.id};`), '2027-01-28');
  // Retail credit over retail limit blocked.
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: saleBody(cust, 'retail', [line(productId, 10, 100)],
      { invoice_type: 'credit', total_receive: 0 }),
  });
  assert.equal(r.status, 422, JSON.stringify(r.json).slice(0, 300));
  assert.match(r.json.message, /credit limit/i);
});

test('licence per channel prints correct; report channel filter', async () => {
  const set = await api(adminToken, '/api/settings', {
    method: 'POST',
    body: { retail_license_number: 'RET-LIC-111', wholesale_license_number: 'WS-LIC-222' },
  });
  assert.equal(set.status, 200);
  const cust = makeCustomer('LIC');
  const w = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'wholesale', [line(productId, 10, 80)]),
  });
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: saleBody(cust, 'retail', [line(productId, 1, 100)]),
  });
  const wPrint = await api(adminToken, `/api/sale-invoices/${w.json.id}/print?type=thermal`);
  assert.match(wPrint.text, /WS-LIC-222/);
  assert.doesNotMatch(wPrint.text, /RET-LIC-111/);
  const rPrint = await api(adminToken, `/api/sale-invoices/${r.json.id}/print?type=thermal`);
  assert.match(rPrint.text, /RET-LIC-111/);
  assert.doesNotMatch(rPrint.text, /WS-LIC-222/);
  const wsReport = await api(adminToken, '/api/reports/sale-detail?from=2026-12-14&to=2026-12-14&sale_type=wholesale&per_page=200');
  assert.equal(wsReport.status, 200, JSON.stringify(wsReport.json).slice(0, 200));
  const rows = wsReport.json.data || wsReport.json.rows || [];
  assert.ok(rows.length > 0);
  assert.ok(rows.every((x) => (x.sale_type || 'wholesale') === 'wholesale'));
  const allReport = await api(adminToken, '/api/reports/sale-detail?from=2026-12-14&to=2026-12-14&per_page=200');
  const allRows = allReport.json.data || allReport.json.rows || [];
  assert.ok(allRows.length > rows.length, 'unfiltered includes retail too');
});
