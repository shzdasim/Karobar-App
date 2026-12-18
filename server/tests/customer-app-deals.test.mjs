// City Pharmacy customer app deals + MRP (DVAGO Phase 2/3, Malik
// 2026-12-18): deals CRUD/validation, publish contract (deals array,
// mrp_pack_price/mrp_unit_price = sale prices, pack_units, http(s)
// image_url only, banned scan), server-side deal evaluation at import
// (buy 2 get 1 same product, buy A get B free, bundle 10%, expired /
// disabled ignored, client totals ignored, free narcotic held), and
// Move-to-Sale-Invoice prefill + convert (free line at price 0,
// bundle discount as invoice discount_amount).
// Scratch SQLite only; no live/shop DB touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3981;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-deals-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
process.env.CUSTOMER_APP_RELAY = 'file';

let server; let agent; let adminToken; let plainToken;
let P = {};
let phoneSeq = 0;
const nextPhone = () => `0300${String(++phoneSeq).padStart(7, '0')}`;

function dbq(sql) {
  return execFileSync('sqlite3', [SQLITE_PATH, sql], { encoding: 'utf8' }).trim();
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
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}
let keySeq = 0;
function orderPayload(over = {}) {
  return {
    v: 1,
    idempotency_key: `deal-key-${++keySeq}-${Date.now()}`,
    customer: {
      name: 'Deal Patient', phone: nextPhone(),
      address: 'House 1, Street 2', area: 'Test Area',
    },
    fulfilment: 'delivery',
    payment_method: 'cod',
    lines: [{ product_id: P.a, sell_kind: 'unit', qty: 2, price_seen: 200 }],
    prescription_refs: [],
    note: null,
    catalogue_version_seen: 'test-v1',
    submitted_at: new Date().toISOString(),
    ...over,
  };
}
const importOrder = (payload) => api(adminToken, '/api/customer-app/orders/import',
  { method: 'POST', body: payload });
const createDeal = (body) => api(adminToken, '/api/customer-app/deals',
  { method: 'POST', body });
const setDealActive = (id, active) => api(adminToken, `/api/customer-app/deals/${id}`,
  { method: 'PUT', body: { active } });

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/migrate.js', '--force'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  dbq(`INSERT INTO categories (name) VALUES ('DealCat');
       INSERT INTO brands (name) VALUES ('DealBrand');`);
  const cat = dbq("SELECT id FROM categories WHERE name='DealCat';");
  const brand = dbq("SELECT id FROM brands WHERE name='DealBrand';");
  const mk = (code, name, unit, pack, qty, narcotic, schedule, image) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity,
           pack_sale_price, unit_sale_price, narcotic, drug_schedule,
           category_id, brand_id, barcode, image)
         VALUES ('${code}', '${name}', 10, ${qty}, ${pack}, ${unit},
           '${narcotic}', '${schedule}', ${cat}, ${brand}, 'BC-${code}',
           ${image ? `'${image}'` : 'NULL'});`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  P = {
    a: mk('DL-A', 'Deal Alpha', 200, 1800, 1000, 'no', 'otc', 'https://example.com/alpha.jpg'),
    b: mk('DL-B', 'Deal Beta', 100, 900, 1000, 'no', 'otc', 'products/local-beta.jpg'),
    d: mk('DL-D', 'Deal Delta', 500, 4500, 1000, 'no', 'otc', null),
    narc: mk('DL-NARC', 'Deal Narcotic', 500, 4500, 100, 'yes', 'narcotic', null),
    packOnly: mk('DL-PACK', 'Deal Pack Only', 'NULL', 1000, 100, 'no', 'otc', null),
  };

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');

  const login = await api(null, '/api/login',
    { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;

  const bcrypt = (await import('bcryptjs')).default;
  const hash = bcrypt.hashSync('password', 10);
  dbq(`INSERT INTO users (name, email, password, status)
       VALUES ('Plain User', 'plain@example.com', '${hash}', 'active');`);
  const plain = await api(null, '/api/login',
    { method: 'POST', body: { email: 'plain@example.com', password: 'password' } });
  assert.equal(plain.status, 200, JSON.stringify(plain.json));
  plainToken = plain.json.token;

  const put = await api(adminToken, '/api/customer-app/settings',
    { method: 'PUT', body: { ordering_enabled: 1 } });
  assert.equal(put.status, 200, put.text);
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

test('engine: pure evaluation (floor, pack kind, bundle cap, inactive/expired)', () => {
  const { evaluateDeals } = require('../src/services/customerAppDeals.js');
  const lines = [
    { product_id: 1, sell_kind: 'unit', qty: 5, price: 200 },
    { product_id: 2, sell_kind: 'pack', qty: 1, price: 900 },
    { product_id: 3, sell_kind: 'unit', qty: 1, price: 500 },
  ];
  const deals = [
    { id: 1, title: 'B2G1', type: 'buy_x_get_y', active: true,
      buy: { product_id: 1, qty: 2, kind: 'unit' },
      get: { product_id: 1, qty: 1, kind: 'unit' }, bundle: null },
    { id: 2, title: 'Bundle', type: 'bundle_percent', active: true,
      buy: null, get: null, bundle: { product_ids: [1, 2, 3], percent: 10 } },
    { id: 3, title: 'Off', type: 'buy_x_get_y', active: false,
      buy: { product_id: 1, qty: 1, kind: 'unit' },
      get: { product_id: 3, qty: 1, kind: 'unit' }, bundle: null },
    { id: 4, title: 'Expired', type: 'bundle_percent', active: true,
      ends_at: '2020-01-01 23:59:59',
      buy: null, get: null, bundle: { product_ids: [1, 3], percent: 50 } },
  ];
  const r = evaluateDeals(lines, deals, new Date());
  assert.equal(r.free_lines.length, 1);
  assert.equal(r.free_lines[0].qty, 2, 'floor(5/2)*1');
  // Bundle base = 1000 + 900 + 500 = 2400, 10% = 240.
  assert.equal(r.discount_total, 240);
  assert.deepEqual(r.applied.map((x) => x.deal_id), [1, 2]);

  // Cap: two 90% bundles can never discount past the subtotal.
  const cap = evaluateDeals(
    [{ product_id: 1, sell_kind: 'unit', qty: 1, price: 100 },
     { product_id: 2, sell_kind: 'unit', qty: 1, price: 100 }],
    [1, 2].map((id) => ({
      id, title: `B${id}`, type: 'bundle_percent', active: true,
      buy: null, get: null, bundle: { product_ids: [1, 2], percent: 90 },
    })), new Date());
  assert.equal(cap.discount_total, 200, 'capped at subtotal');

  // Kind matters: buy packs, units in cart do not count.
  const kind = evaluateDeals(
    [{ product_id: 1, sell_kind: 'unit', qty: 9, price: 200 }],
    [{ id: 1, title: 'Pack deal', type: 'buy_x_get_y', active: true,
       buy: { product_id: 1, qty: 1, kind: 'pack' },
       get: { product_id: 1, qty: 1, kind: 'pack' }, bundle: null }],
    new Date());
  assert.equal(kind.free_lines.length, 0);
});

test('CRUD validation + permission gate', async () => {
  const noPerm = await api(plainToken, '/api/customer-app/deals');
  assert.equal(noPerm.status, 403, noPerm.text);

  const cases = [
    [{ type: 'buy_x_get_y',
       buy: { product_id: P.a, qty: 2, kind: 'unit' },
       get: { product_id: P.a, qty: 1, kind: 'unit' } }, 'title'],
    [{ title: 'X', type: 'buy_x_get_y',
       buy: { product_id: P.a, qty: 0, kind: 'unit' },
       get: { product_id: P.a, qty: 1, kind: 'unit' } }, 'buy.qty'],
    [{ title: 'X', type: 'buy_x_get_y',
       buy: { product_id: 999999, qty: 2, kind: 'unit' },
       get: { product_id: P.a, qty: 1, kind: 'unit' } }, 'products'],
    [{ title: 'X', type: 'bundle_percent',
       bundle: { product_ids: [P.a], percent: 10 } }, 'bundle.product_ids'],
    [{ title: 'X', type: 'bundle_percent',
       bundle: { product_ids: [P.a, P.b], percent: 95 } }, 'bundle.percent'],
    [{ title: 'X', type: 'bundle_percent',
       bundle: { product_ids: [P.a, P.b], percent: 10 },
       starts_at: '2030-01-10', ends_at: '2030-01-01' }, 'ends_at'],
    [{ title: 'X', type: 'nope' }, 'type'],
  ];
  for (const [body, field] of cases) {
    const r = await createDeal(body);
    assert.equal(r.status, 422, `${field}: ${r.text}`);
    assert.ok(r.json.errors?.[field], `${field} error present: ${r.text}`);
  }
  const missing = await api(adminToken, '/api/customer-app/deals/999999',
    { method: 'PUT', body: { active: false } });
  assert.equal(missing.status, 404);
});

let buy2get1Id; let bundleId;
test('create deals; publish snapshot carries deals + MRP + image audit, scan clean', async () => {
  const d1 = await createDeal({
    title: 'Buy 2 Get 1 Free', type: 'buy_x_get_y',
    buy: { product_id: P.a, qty: 2, kind: 'unit' },
    get: { product_id: P.a, qty: 1, kind: 'unit' },
  });
  assert.equal(d1.status, 201, d1.text);
  buy2get1Id = d1.json.data.id;
  assert.equal(d1.json.data.buy.name, 'Deal Alpha');
  assert.equal(d1.json.data.buy.image_url, 'https://example.com/alpha.jpg');
  assert.equal(d1.json.data.get.requires_prescription, false);

  const d2 = await createDeal({
    title: 'Winter Bundle 10% Off', type: 'bundle_percent',
    bundle: { product_ids: [P.a, P.b, P.d], percent: 10 },
  });
  assert.equal(d2.status, 201, d2.text);
  bundleId = d2.json.data.id;
  assert.equal(d2.json.data.bundle.products.length, 3);

  // Expired + disabled deals exist but must never publish.
  const expired = await createDeal({
    title: 'Old Deal', type: 'buy_x_get_y', ends_at: '2020-01-01',
    buy: { product_id: P.b, qty: 1, kind: 'unit' },
    get: { product_id: P.b, qty: 1, kind: 'unit' },
  });
  assert.equal(expired.status, 201, expired.text);
  const disabled = await createDeal({
    title: 'Paused Deal', type: 'buy_x_get_y', active: false,
    buy: { product_id: P.d, qty: 1, kind: 'unit' },
    get: { product_id: P.d, qty: 1, kind: 'unit' },
  });
  assert.equal(disabled.status, 201, disabled.text);

  const publisher = require('../src/services/customerAppPublisher.js');
  const settingsSvc = require('../src/services/customerAppSettings.js');
  const { pool } = require('../src/db.js');
  const settings = await settingsSvc.getSettings();
  const snapshot = await publisher.buildSnapshot(pool, settings, { now: new Date() });

  assert.deepEqual(publisher.scanSnapshot(snapshot), [], 'banned scan clean');
  assert.deepEqual(snapshot.profile.deals, snapshot.manifest.deals);
  assert.deepEqual(snapshot.manifest.deals.map((d) => d.title),
    ['Buy 2 Get 1 Free', 'Winter Bundle 10% Off'],
    'only active in-date deals publish');
  const published = snapshot.manifest.deals[0];
  assert.deepEqual(
    { id: published.id, type: published.type, starts_at: published.starts_at,
      ends_at: published.ends_at, bundle: published.bundle },
    { id: buy2get1Id, type: 'buy_x_get_y', starts_at: null, ends_at: null, bundle: null });
  assert.equal(published.buy.qty, 2);
  assert.equal(published.get.kind, 'unit');

  const rows = snapshot.chunks.flatMap((c) => c.products);
  const alpha = rows.find((r) => r.id === P.a);
  assert.equal(alpha.mrp_unit_price, 200, 'MRP unit = sale price');
  assert.equal(alpha.mrp_pack_price, 1800, 'MRP pack = sale price');
  assert.equal(alpha.pack_units, 10);
  assert.equal(alpha.image_url, 'https://example.com/alpha.jpg');
  assert.equal(alpha.sell_options.length, 2);
  const beta = rows.find((r) => r.id === P.b);
  assert.equal(beta.image_url, null, 'relative storage path never published');
  const packOnly = rows.find((r) => r.id === P.packOnly);
  assert.equal(packOnly.mrp_unit_price, null, 'unset unit price stays null');
  assert.equal(packOnly.mrp_pack_price, 1000);
  assert.ok(snapshot.image_audit.with_image >= 1);
  assert.ok(snapshot.image_audit.without_image >= 1);

  // Publish endpoint reports deal count + image audit.
  const pub = await api(adminToken, '/api/customer-app/publish',
    { method: 'POST', body: {} });
  assert.equal(pub.status, 200, pub.text);
  assert.equal(pub.json.deal_count, 2);
  assert.ok(pub.json.image_audit.with_image >= 1);
});

test('buy 2 get 1 same product: free line inserted, client total ignored', async () => {
  await setDealActive(bundleId, false);
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.a, sell_kind: 'unit', qty: 4, price_seen: 200 }],
    // Client tries to claim its own total/deal — server ignores both.
    client_total: 1, deal_discount: 9999, total: 1,
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.subtotal, 800);
  assert.equal(r.json.deal_discount, 0);
  assert.equal(r.json.delivery_fee, 150);
  assert.equal(r.json.confirmed_total, 950);
  const free = r.json.lines.find((l) => l.is_free);
  assert.ok(free, 'free line present');
  assert.equal(free.product_id, P.a);
  assert.equal(free.qty, 2, 'floor(4/2)*1 free');
  assert.equal(free.price, 0);
  assert.equal(free.line_total, 0);
  assert.equal(free.deal_id, buy2get1Id);
  assert.equal(free.deal_title, 'Buy 2 Get 1 Free');
  assert.match(free.line_note, /FREE — deal: Buy 2 Get 1 Free/);
  assert.equal(free.price_diff, null, 'no price warning on free line');
  assert.deepEqual(r.json.applied_deals.map((d) => d.deal_id), [buy2get1Id]);
  assert.ok(r.json.flags.includes('deal_applied'));
  const stored = dbq(`SELECT is_free || '|' || deal_id || '|' || pack_price
    FROM order_request_items WHERE order_request_id=${r.json.id} AND is_free=1;`);
  assert.equal(stored, `1|${buy2get1Id}|0`);
});

test('buy A get B free (different product)', async () => {
  await setDealActive(buy2get1Id, false);
  const d = await createDeal({
    title: 'Buy Alpha Get Beta Free', type: 'buy_x_get_y',
    buy: { product_id: P.a, qty: 2, kind: 'unit' },
    get: { product_id: P.b, qty: 1, kind: 'unit' },
  });
  assert.equal(d.status, 201, d.text);
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.a, sell_kind: 'unit', qty: 2, price_seen: 200 }],
  }));
  assert.equal(r.status, 201, r.text);
  const free = r.json.lines.find((l) => l.is_free);
  assert.equal(free.product_id, P.b);
  assert.equal(free.qty, 1);
  assert.equal(r.json.confirmed_total, 550, '400 + 150 delivery, free Beta');
  await setDealActive(d.json.data.id, false);
});

test('bundle 10%: discount stored, after-discount totals; partial bundle no discount', async () => {
  await setDealActive(bundleId, true);
  const r = await importOrder(orderPayload({
    lines: [
      { product_id: P.a, sell_kind: 'unit', qty: 1, price_seen: 200 },
      { product_id: P.b, sell_kind: 'unit', qty: 1, price_seen: 100 },
      { product_id: P.d, sell_kind: 'unit', qty: 1, price_seen: 500 },
    ],
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.subtotal, 800);
  assert.equal(r.json.deal_discount, 80, '10% of 800');
  assert.equal(r.json.payable_subtotal, 720);
  assert.equal(r.json.confirmed_total, 870, '720 + 150 delivery');
  assert.equal(Number(dbq(
    `SELECT deal_discount FROM order_requests WHERE id=${r.json.id};`)), 80);

  // Missing one bundle product: no discount at all.
  const partial = await importOrder(orderPayload({
    lines: [
      { product_id: P.a, sell_kind: 'unit', qty: 1, price_seen: 200 },
      { product_id: P.b, sell_kind: 'unit', qty: 2, price_seen: 100 },
    ],
  }));
  assert.equal(partial.status, 201, partial.text);
  assert.equal(partial.json.deal_discount, 0);
  assert.equal(partial.json.confirmed_total, 550);
});

test('expired and disabled deals never apply at import', async () => {
  await setDealActive(bundleId, false);
  // Only expired (Beta B1G1, ended 2020) + disabled (Delta B1G1) exist
  // for these products now.
  const r = await importOrder(orderPayload({
    lines: [
      { product_id: P.b, sell_kind: 'unit', qty: 2, price_seen: 100 },
      { product_id: P.d, sell_kind: 'unit', qty: 1, price_seen: 500 },
    ],
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.lines.filter((l) => l.is_free).length, 0);
  assert.equal(r.json.deal_discount, 0);
  assert.equal(r.json.applied_deals.length, 0);
});

test('free narcotic line holds the order for a prescription', async () => {
  const d = await createDeal({
    title: 'Buy Alpha Get Narcotic Free', type: 'buy_x_get_y',
    buy: { product_id: P.a, qty: 2, kind: 'unit' },
    get: { product_id: P.narc, qty: 1, kind: 'unit' },
  });
  assert.equal(d.status, 201, d.text);
  assert.equal(d.json.data.get.requires_prescription, true,
    'desk serializer flags the narcotic free item');
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.a, sell_kind: 'unit', qty: 2, price_seen: 200 }],
    prescription_refs: [],
  }));
  assert.equal(r.status, 201, r.text);
  const free = r.json.lines.find((l) => l.is_free);
  assert.equal(free.product_id, P.narc);
  assert.equal(free.narcotic, true);
  assert.equal(r.json.prescription_hold, true, 'free narcotic still held');
  const accept = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/accept`, { method: 'POST', body: {} });
  assert.equal(accept.status, 422, accept.text);
  assert.equal(accept.json.code, 'narcotic_prescription_required');
  const prefill = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/invoice-prefill`,
    { method: 'POST', body: {} });
  assert.equal(prefill.status, 422, prefill.text);
  await setDealActive(d.json.data.id, false);
});

test('invoice prefill + convert: free line price 0, bundle discount as discount_amount', async () => {
  await setDealActive(buy2get1Id, true);
  await setDealActive(bundleId, true);
  // A x2 (400) + B (100) + D (500) = 1000 paid; free A x1;
  // bundle 10% of 1000 = 100; payable 900 + 150 delivery = 1050.
  const r = await importOrder(orderPayload({
    lines: [
      { product_id: P.a, sell_kind: 'unit', qty: 2, price_seen: 200 },
      { product_id: P.b, sell_kind: 'unit', qty: 1, price_seen: 100 },
      { product_id: P.d, sell_kind: 'unit', qty: 1, price_seen: 500 },
    ],
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.deal_discount, 100);
  assert.equal(r.json.confirmed_total, 1050);
  assert.equal(r.json.applied_deals.length, 2, 'both deals applied');

  const prefill = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/invoice-prefill`,
    { method: 'POST', body: {} });
  assert.equal(prefill.status, 200, prefill.text);
  assert.equal(prefill.json.discount_amount, 100);
  assert.equal(prefill.json.deal_discount, 100);
  assert.equal(prefill.json.confirmed_total, 1050);
  const freeItem = prefill.json.items.find((i) => i.is_free);
  assert.ok(freeItem, 'free item in prefill');
  assert.equal(freeItem.product_id, P.a);
  assert.equal(freeItem.price, 0);
  assert.equal(freeItem.pack_price, 0);
  assert.equal(freeItem.quantity, 1);
  assert.equal(freeItem.deal_title, 'Buy 2 Get 1 Free');

  const accept = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/accept`, { method: 'POST', body: {} });
  assert.equal(accept.status, 200, accept.text);
  const conv = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/convert-to-invoice`,
    { method: 'POST', body: {} });
  assert.equal(conv.status, 201, conv.text);
  assert.equal(conv.json.status, 'invoiced');
  const invoiceId = conv.json.sale_invoice_id;
  assert.ok(invoiceId);
  const inv = dbq(`SELECT total || '|' || discount_amount || '|' || delivery_fee
    FROM sale_invoices WHERE id=${invoiceId};`);
  assert.equal(inv, '1050|100|150',
    'invoice total equals order total; bundle discount is bill discount');
  const freeRow = dbq(`SELECT COUNT(*) FROM sale_invoice_items
    WHERE sale_invoice_id=${invoiceId} AND product_id=${P.a} AND price=0;`);
  assert.equal(Number(freeRow), 1, 'free line saved at price 0, stock moved');
});
