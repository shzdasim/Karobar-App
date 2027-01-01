// Wholesale package stress (Malik, 2026-12-14): SI/WS series concurrency,
// customer price memory at scale, walk-in blocks, below-cost matrix, mode
// enforcement, channel permissions, licence print, retail untouched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3471;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `wspkg-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
const SQLITE_PATH = process.env.SQLITE_PATH;

let server; let agent; let adminToken; let adminId; let retailToken; let wholesaleToken;
let walkInId; let defaultId; const products = []; let seq = 0;
const dbq = (sql) => execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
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
async function login(email) {
  const r = await api(null, '/api/login', { method: 'POST', body: { email, password: 'password' } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token;
}
function makeCustomer(label) {
  seq += 1;
  const name = `TEST PKG ${label} ${seq}`;
  dbq(`INSERT INTO customers (name, phone, customer_type) VALUES ('${name}','0300999${String(seq).padStart(4, '0')}','both');`);
  return Number(dbq(`SELECT id FROM customers WHERE name='${name}';`));
}
// items: [{pid, qty, price, disc, bonus, batch}]
function sale(customerId, saleType, items, extra = {}) {
  const gross = items.reduce((s, i) => s + i.qty * i.price, 0);
  const net = items.reduce((s, i) => s + i.qty * i.price * (1 - (i.disc || 0) / 100), 0);
  const total = Math.round(net - Number(extra.discount_amount || 0));
  return {
    invoice_type: 'debit', sale_type: saleType, wholesale_type: 'pack',
    customer_id: customerId, date: '2026-12-14', payment_method: 'cash',
    gross_amount: Math.round(gross * 100) / 100, total, total_receive: total,
    items: items.map((i) => ({
      product_id: i.pid, pack_size: 10, pack_quantity: i.qty / 10, unit_quantity: i.qty,
      quantity: i.qty, pack_price: i.price * 10, price: i.price,
      item_discount_percentage: i.disc || 0, sub_total: i.qty * i.price * (1 - (i.disc || 0) / 100),
      bonus: i.bonus || 0, unit_bonus: i.bonus || 0, pack_bonus: (i.bonus || 0) / 10,
      ...(i.batch ? { batch_number: i.batch } : {}),
    })),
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
  dbq(`INSERT INTO categories (name) VALUES ('TEST PKG CAT');
       INSERT INTO brands (name) VALUES ('TEST PKG BRAND');
       INSERT OR IGNORE INTO customers (name, phone) VALUES ('Walk-In Customer','03000000000');
       INSERT INTO customers (name, phone) VALUES ('Default Customer','03000000001');`);
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PKG CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PKG BRAND';"));
  walkInId = Number(dbq("SELECT id FROM customers WHERE name='Walk-In Customer';"));
  defaultId = Number(dbq("SELECT id FROM customers WHERE name='Default Customer';"));
  // 6 products, purchase 50/unit, retail 100, wholesale 80.
  for (let i = 1; i <= 6; i++) {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, whole_sale_pack_price, whole_sale_unit_price, category_id, brand_id, barcode)
         VALUES ('PKG-${i}','TEST PKG-${i}',10,1000000,500,1000,50,100,800,80,${catId},${brandId},'PKG-${i}-BC');`);
    products.push(Number(dbq(`SELECT id FROM products WHERE product_code='PKG-${i}';`)));
  }
  dbq(`INSERT INTO batches (product_id, batch_number, expiry_date, quantity, pack_purchase_price, unit_purchase_price)
       VALUES (${products[0]}, 'PKG-BATCH-DEAR', '2027-12-31', 50000, 600, 60);`);
  dbq("UPDATE accounts SET current_balance = 10000000, opening_balance = 10000000 WHERE type='cash' AND is_default=1;");
  adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  const hash = dbq(`SELECT password FROM users WHERE id=${adminId};`);
  for (const [label, email, channel] of [['RETAIL', 'pkg-retail@karobar.test', 'sale-invoice.retail'], ['WHOLESALE', 'pkg-ws@karobar.test', 'sale-invoice.wholesale']]) {
    dbq(`INSERT INTO users (name, email, password, status) VALUES ('TEST PKG ${label}','${email}','${hash}','active');
         INSERT INTO roles (name, guard_name) VALUES ('PKG ${label} Cashier','sanctum');`);
    const uid = Number(dbq(`SELECT id FROM users WHERE email='${email}';`));
    const roleId = Number(dbq(`SELECT id FROM roles WHERE name='PKG ${label} Cashier';`));
    dbq(`INSERT INTO model_has_roles (role_id, model_type, model_id) VALUES (${roleId}, 'AppModelsUser', ${uid});
         INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT id, ${roleId} FROM permissions WHERE name IN ('sale-invoice.create','sale-invoice.view','${channel}','customer.view');`);
  }
  adminToken = await login('admin@example.com');
  retailToken = await login('pkg-retail@karobar.test');
  wholesaleToken = await login('pkg-ws@karobar.test');
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 10000000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
});
after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('series concurrency: 20 retail + 20 wholesale parallel, unique gapless per channel', async () => {
  const cust = makeCustomer('CONC');
  const jobs = [];
  for (let i = 0; i < 20; i++) jobs.push(api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 100 }]) }));
  for (let i = 0; i < 20; i++) jobs.push(api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) }));
  const results = await Promise.all(jobs);
  assert.ok(results.every((r) => r.status === 201), JSON.stringify(results.filter((r) => r.status !== 201).map((r) => r.json)));
  const si = results.slice(0, 20).map((r) => r.json.posted_number);
  const ws = results.slice(20).map((r) => r.json.posted_number);
  assert.ok(si.every((n) => /^SI-\d{6}$/.test(n)));
  assert.ok(ws.every((n) => /^WS-\d{6}$/.test(n)));
  assert.equal(new Set(si).size, 20, 'no duplicate SI');
  assert.equal(new Set(ws).size, 20, 'no duplicate WS');
  const siNums = si.map((n) => Number(n.slice(3))).sort((a, b) => a - b);
  const wsNums = ws.map((n) => Number(n.slice(3))).sort((a, b) => a - b);
  assert.equal(siNums[19] - siNums[0], 19, 'SI gapless');
  assert.equal(wsNums[19] - wsNums[0], 19, 'WS gapless');
});

test('price memory scale: 12 customers x 6 products, isolation, override + discount update', async () => {
  const customers = [];
  for (let c = 0; c < 12; c++) {
    const cust = makeCustomer(`MEM${c}`);
    customers.push(cust);
    const items = products.map((pid, i) => ({ pid, qty: 10, price: 60 + c + i, disc: c % 5 }));
    const r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', items) });
    assert.equal(r.status, 201, JSON.stringify(r.json).slice(0, 300));
    assert.equal(r.json.price_memory_updated, 6);
  }
  for (let c = 0; c < 12; c++) {
    const prices = await api(adminToken, `/api/customers/${customers[c]}/channel-prices?channel=wholesale`);
    assert.equal(prices.json.length, 6, `customer ${c} memory rows`);
    for (let i = 0; i < 6; i++) {
      const mem = prices.json.find((p) => p.product_id === products[i]);
      assert.equal(mem.price, 60 + c + i, `c${c} p${i} isolated price`);
      assert.equal(mem.pack_price, (60 + c + i) * 10);
      assert.equal(mem.discount_percentage, c % 5);
    }
  }
  // Override one product for customer 0; others unchanged.
  const r = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: sale(customers[0], 'wholesale', [{ pid: products[0], qty: 10, price: 66, disc: 3 }]),
  });
  assert.equal(r.status, 201);
  const after0 = await api(adminToken, `/api/customers/${customers[0]}/channel-prices?channel=wholesale`);
  const mem0 = after0.json.find((p) => p.product_id === products[0]);
  assert.equal(mem0.price, 66); assert.equal(mem0.discount_percentage, 3);
  const after1 = await api(adminToken, `/api/customers/${customers[1]}/channel-prices?channel=wholesale`);
  assert.equal(after1.json.find((p) => p.product_id === products[0]).price, 61, 'neighbour customer untouched');
  // Retail sale creates no memory for a fresh customer.
  const rc = makeCustomer('RETAILMEM');
  const rr = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(rc, 'retail', [{ pid: products[0], qty: 2, price: 90, disc: 5 }]) });
  assert.equal(rr.status, 201);
  assert.equal(dbq(`SELECT COUNT(*) FROM customer_channel_prices WHERE customer_id=${rc};`), '0');
});

test('walk-in/default/no customer blocked: create, credit, update, draft post', async () => {
  const before = wsCount();
  for (const [label, cid] of [['walk-in', walkInId], ['default', defaultId], ['null', null], ['empty', '']]) {
    const r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cid, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) });
    assert.equal(r.status, 422, label);
    assert.match(r.json.message, /named wholesale customer/i, label);
  }
  const omitted = sale(walkInId, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]);
  delete omitted.customer_id;
  assert.equal((await api(adminToken, '/api/sale-invoices', { method: 'POST', body: omitted })).status, 422, 'omitted');
  const credit = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', body: sale(walkInId, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }], { invoice_type: 'credit', total_receive: 0 }),
  });
  assert.equal(credit.status, 422, 'credit walk-in');
  // Update a named wholesale bill to walk-in blocked, unchanged.
  const cust = makeCustomer('WALKUPD');
  const w = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) });
  assert.equal(w.status, 201);
  const upd = await api(adminToken, `/api/sale-invoices/${w.json.id}`, {
    method: 'PUT', body: sale(walkInId, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }], { posted_number: w.json.posted_number }),
  });
  assert.equal(upd.status, 422);
  assert.equal(dbq(`SELECT customer_id FROM sale_invoices WHERE id=${w.json.id};`), String(cust));
  // Draft post walk-in blocked.
  const d = await api(adminToken, '/api/invoice-drafts', {
    method: 'POST', body: { type: 'sale_wholesale', payload: sale(walkInId, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) },
  });
  assert.ok([200, 201].includes(d.status), JSON.stringify(d.json));
  const post = await api(adminToken, `/api/invoice-drafts/${d.json.id}/post`, { method: 'POST', body: {} });
  assert.equal(post.status, 422, JSON.stringify(post.json));
  assert.equal(wsCount(), before + 1, 'only the named bill saved');
  // Retail walk-in still fine.
  const retail = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(walkInId, 'retail', [{ pid: products[0], qty: 1, price: 100 }]) });
  assert.equal(retail.status, 201);
});

test('below-cost matrix: pack/unit/zero/discounts/bonus/batch/multi-line; equal allowed', async () => {
  const cust = makeCustomer('COST');
  const before = wsCount();
  const cases = [
    ['pack below', [{ pid: products[0], qty: 10, price: 49 }], {}],
    ['unit below', [{ pid: products[0], qty: 3, price: 49.99 }], {}],
    ['zero', [{ pid: products[0], qty: 10, price: 0 }], {}],
    ['item disc', [{ pid: products[0], qty: 10, price: 55, disc: 10 }], {}],
    ['bill disc amt', [{ pid: products[0], qty: 10, price: 55 }], { discount_amount: 60 }],
    ['bill disc pct', [{ pid: products[0], qty: 10, price: 55 }], { discount_percentage: 11 }],
    ['bonus', [{ pid: products[0], qty: 10, price: 55, bonus: 2 }], {}],
    ['dearer batch', [{ pid: products[0], qty: 10, price: 55, batch: 'PKG-BATCH-DEAR' }], {}],
    ['second line below', [{ pid: products[0], qty: 10, price: 80 }, { pid: products[1], qty: 10, price: 45 }], {}],
  ];
  for (const [label, items, extra] of cases) {
    const r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', items, extra) });
    assert.equal(r.status, 422, `${label}: ${JSON.stringify(r.json).slice(0, 200)}`);
    assert.match(r.json.message, /below purchase price/i, label);
  }
  assert.equal(wsCount(), before, 'nothing saved');
  const eq = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 50 }]) });
  assert.equal(eq.status, 201, 'equal allowed');
  const eqBatch = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 60, batch: 'PKG-BATCH-DEAR' }]) });
  assert.equal(eqBatch.status, 201, 'equal to batch allowed');
  // Retail below purchase unchanged.
  const retail = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 40 }]) });
  assert.equal(retail.status, 201);
});

test('mode enforcement create+update both ways; invalid mode rejected; restore both', async () => {
  const cust = makeCustomer('MODE');
  const w = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) });
  const r0 = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 100 }]) });
  assert.equal(w.status, 201); assert.equal(r0.status, 201);
  let set = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'retail' } });
  assert.equal(set.status, 200);
  assert.equal((await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) })).status, 422, 'wholesale create blocked retail-only');
  const updW = await api(adminToken, `/api/sale-invoices/${w.json.id}`, { method: 'PUT', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 81 }], { posted_number: w.json.posted_number }) });
  assert.equal(updW.status, 422, 'wholesale update blocked retail-only');
  assert.equal((await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 100 }]) })).status, 201);
  set = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'wholesale' } });
  assert.equal(set.status, 200);
  assert.equal((await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 100 }]) })).status, 422, 'retail create blocked wholesale-only');
  const updR = await api(adminToken, `/api/sale-invoices/${r0.json.id}`, { method: 'PUT', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 99 }], { posted_number: r0.json.posted_number }) });
  assert.equal(updR.status, 422, 'retail update blocked wholesale-only');
  assert.equal((await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) })).status, 201);
  assert.equal((await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'none' } })).status, 422, 'both-off value rejected');
  assert.equal((await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: '' } })).status, 422, 'empty rejected');
  set = await api(adminToken, '/api/settings', { method: 'POST', body: { sale_system: 'retail_wholesale' } });
  assert.equal(set.status, 200);
});

test('channel permissions both ways; licence print per channel thermal+A4', async () => {
  const cust = makeCustomer('PERMLIC');
  assert.equal((await api(retailToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) })).status, 403);
  assert.equal((await api(retailToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 100 }]) })).status, 201);
  assert.equal((await api(wholesaleToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 100 }]) })).status, 403);
  assert.equal((await api(wholesaleToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) })).status, 201);
  const set = await api(adminToken, '/api/settings', { method: 'POST', body: { retail_license_number: 'RET-LIC-999', wholesale_license_number: 'WS-LIC-888' } });
  assert.equal(set.status, 200);
  const w = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'wholesale', [{ pid: products[0], qty: 10, price: 80 }]) });
  const r = await api(adminToken, '/api/sale-invoices', { method: 'POST', body: sale(cust, 'retail', [{ pid: products[0], qty: 1, price: 100 }]) });
  for (const type of ['thermal', 'a4']) {
    const wp = await api(adminToken, `/api/sale-invoices/${w.json.id}/print?type=${type}`);
    assert.match(wp.text, /WS-LIC-888/, `wholesale ${type}`);
    assert.doesNotMatch(wp.text, /RET-LIC-999/, `wholesale ${type} no retail licence`);
    const rp = await api(adminToken, `/api/sale-invoices/${r.json.id}/print?type=${type}`);
    assert.match(rp.text, /RET-LIC-999/, `retail ${type}`);
    assert.doesNotMatch(rp.text, /WS-LIC-888/, `retail ${type} no wholesale licence`);
  }
});
