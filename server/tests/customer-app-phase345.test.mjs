// City Pharmacy customer app Phase 3-5 core (Malik 2026-12-18):
// coupons (CRUD, never published, server-applied after deals, cap,
// min order, expiry, total/per-phone usage limits, invoice prefill +
// convert discount = deal + coupon), saved-address label/map pin,
// Google review link + pharmacist hours settings/publish, feedback
// via relay import + desk list/mark, status doc history summary.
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
const SERVER_PORT = 3987;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-phase345-${process.pid}-`));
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
const nextPhone = () => `0301${String(++phoneSeq).padStart(7, '0')}`;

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
    idempotency_key: `p345-key-${++keySeq}-${Date.now()}`,
    customer: {
      name: 'Coupon Patient', phone: nextPhone(),
      address: 'House 1, Street 2', area: 'Test Area',
    },
    fulfilment: 'delivery',
    payment_method: 'cod',
    lines: [{ product_id: P.a, sell_kind: 'unit', qty: 2, price_seen: 1000 }],
    prescription_refs: [],
    note: null,
    catalogue_version_seen: 'test-v1',
    submitted_at: new Date().toISOString(),
    ...over,
  };
}
const importOrder = (payload) => api(adminToken, '/api/customer-app/orders/import',
  { method: 'POST', body: payload });
const createCoupon = (body) => api(adminToken, '/api/customer-app/coupons',
  { method: 'POST', body });

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/migrate.js', '--force'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  dbq(`INSERT INTO categories (name) VALUES ('P345Cat');
       INSERT INTO brands (name) VALUES ('P345Brand');`);
  const cat = dbq("SELECT id FROM categories WHERE name='P345Cat';");
  const brand = dbq("SELECT id FROM brands WHERE name='P345Brand';");
  const mk = (code, name, unit, pack) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity,
           pack_sale_price, unit_sale_price, narcotic, drug_schedule,
           category_id, brand_id, barcode)
         VALUES ('${code}', '${name}', 10, 1000, ${pack}, ${unit},
           'no', 'otc', ${cat}, ${brand}, 'BC-${code}');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  P = { a: mk('P345-A', 'Phase Alpha', 1000, 9000), b: mk('P345-B', 'Phase Beta', 500, 4500) };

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
       VALUES ('Plain User', 'plain345@example.com', '${hash}', 'active');`);
  const plain = await api(null, '/api/login',
    { method: 'POST', body: { email: 'plain345@example.com', password: 'password' } });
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

test('pure: coupon math, code/input validation, google review URL', () => {
  const coupons = require('../src/services/customerAppCoupons.js');
  assert.equal(coupons.couponDiscountFor(
    { type: 'percent', value: 10, max_discount: 300 }, 5000), 300, 'cap');
  assert.equal(coupons.couponDiscountFor(
    { type: 'percent', value: 10, max_discount: null }, 2250), 225);
  assert.equal(coupons.couponDiscountFor(
    { type: 'flat', value: 500 }, 400), 400, 'never below Rs. 0 goods');
  assert.equal(coupons.normalizeCode(' eid 10 '), 'EID10');
  const bad = coupons.normalizeCouponInput({ code: 'x!', type: 'percent', value: 95 });
  assert.ok(bad.errors.code && bad.errors.value);
  const flat = coupons.normalizeCouponInput(
    { code: 'FLAT200', type: 'flat', value: 200, max_discount: 50 });
  assert.equal(flat.value.max_discount, null, 'cap meaningless for flat, dropped');

  const settings = require('../src/services/customerAppSettings.js');
  assert.equal(settings.normalizeGoogleReviewUrl('https://g.page/r/abc/review'),
    'https://g.page/r/abc/review');
  assert.equal(settings.normalizeGoogleReviewUrl('https://maps.app.goo.gl/xyz'),
    'https://maps.app.goo.gl/xyz');
  assert.equal(settings.normalizeGoogleReviewUrl('https://www.google.com/maps/place/x'),
    'https://www.google.com/maps/place/x');
  assert.equal(settings.normalizeGoogleReviewUrl('http://g.page/r/abc'), null, 'https only');
  assert.equal(settings.normalizeGoogleReviewUrl('https://evil.example/review'), null);
  assert.equal(settings.normalizeGoogleReviewUrl(''), '');
  const merch = settings.normalizeMerchandising({
    google_review_url: 'https://evil.example/x',
    pharmacist_hours: '<b>9am</b> - 11pm',
  });
  assert.equal(merch.google_review_url, '', 'hand-edited bad URL never publishes');
  assert.equal(merch.pharmacist_hours, '9am - 11pm');
});

let save10Id;
test('coupon CRUD: permission gate, validation, duplicate 409, toggle', async () => {
  const noPerm = await api(plainToken, '/api/customer-app/coupons');
  assert.equal(noPerm.status, 403, noPerm.text);

  for (const [body, field] of [
    [{ code: 'AB', type: 'percent', value: 10 }, 'code'],
    [{ code: 'OK10', type: 'percent', value: 0 }, 'value'],
    [{ code: 'OK10', type: 'percent', value: 91 }, 'value'],
    [{ code: 'OK10', type: 'flat', value: -5 }, 'value'],
    [{ code: 'OK10', type: 'percent', value: 10, min_order: -1 }, 'min_order'],
    [{ code: 'OK10', type: 'percent', value: 10, usage_limit_total: 0 },
      'usage_limit_total'],
    [{ code: 'OK10', type: 'percent', value: 10,
       starts_at: '2030-01-10', ends_at: '2030-01-01' }, 'ends_at'],
  ]) {
    const r = await createCoupon(body);
    assert.equal(r.status, 422, `${field}: ${r.text}`);
    assert.ok(r.json.errors?.[field], `${field} error present: ${r.text}`);
  }

  const created = await createCoupon({
    code: 'save10', title: 'Regulars 10%', type: 'percent', value: 10,
    min_order: 1000, max_discount: 300,
  });
  assert.equal(created.status, 201, created.text);
  assert.equal(created.json.data.code, 'SAVE10', 'code normalized upper');
  assert.equal(created.json.data.used_count, 0);
  save10Id = created.json.data.id;

  const dup = await createCoupon({ code: 'SAVE10', type: 'flat', value: 100 });
  assert.equal(dup.status, 409, dup.text);

  const off = await api(adminToken, `/api/customer-app/coupons/${save10Id}`,
    { method: 'PUT', body: { active: false } });
  assert.equal(off.status, 200, off.text);
  assert.equal(off.json.data.active, false);
  assert.equal(off.json.data.code, 'SAVE10', 'partial toggle keeps the rest');
  const on = await api(adminToken, `/api/customer-app/coupons/${save10Id}`,
    { method: 'PUT', body: { active: true } });
  assert.equal(on.json.data.active, true);
});

test('settings: google review link + pharmacist hours validate and publish', async () => {
  const bad = await api(adminToken, '/api/customer-app/settings', {
    method: 'PUT',
    body: { merchandising: { google_review_url: 'https://evil.example/review' } },
  });
  assert.equal(bad.status, 422, bad.text);
  assert.ok(bad.json.errors?.['merchandising.google_review_url'], bad.text);

  const ok = await api(adminToken, '/api/customer-app/settings', {
    method: 'PUT',
    body: {
      merchandising: {
        google_review_url: 'https://g.page/r/citypharmacy/review',
        pharmacist_hours: 'Pharmacist available 9am - 11pm',
      },
    },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.merchandising.google_review_url,
    'https://g.page/r/citypharmacy/review');
  assert.equal(ok.json.merchandising.pharmacist_hours,
    'Pharmacist available 9am - 11pm');
});

test('publish: coupons.enabled only — code never in snapshot; review/hours in profile', async () => {
  const publisher = require('../src/services/customerAppPublisher.js');
  const settingsSvc = require('../src/services/customerAppSettings.js');
  const { pool } = require('../src/db.js');
  const settings = await settingsSvc.getSettings();
  const snapshot = await publisher.buildSnapshot(pool, settings, { now: new Date() });
  assert.deepEqual(publisher.scanSnapshot(snapshot), [], 'banned scan clean');
  assert.deepEqual(snapshot.profile.coupons, { enabled: true });
  assert.deepEqual(snapshot.manifest.coupons, { enabled: true });
  assert.equal(snapshot.profile.google_review_url,
    'https://g.page/r/citypharmacy/review');
  assert.equal(snapshot.profile.pharmacist_hours,
    'Pharmacist available 9am - 11pm');
  const whole = JSON.stringify(snapshot);
  assert.ok(!whole.includes('SAVE10'), 'coupon code must never publish');
  assert.ok(!whole.includes('max_discount'), 'coupon terms must never publish');
});

let stackedOrderId;
test('import: deal first, coupon on payable, pin stored, status doc summary', async () => {
  const deal = await api(adminToken, '/api/customer-app/deals', {
    method: 'POST',
    body: {
      title: 'Alpha Beta Bundle 10%', type: 'bundle_percent',
      bundle: { product_ids: [P.a, P.b], percent: 10 },
    },
  });
  assert.equal(deal.status, 201, deal.text);

  // A x2 (2000) + B (500) = 2500; bundle 10% = 250; payable 2250;
  // SAVE10 10% = 225 (cap 300 not hit); payable 2025 + 150 fee = 2175.
  const payload = orderPayload({
    lines: [
      { product_id: P.a, sell_kind: 'unit', qty: 2, price_seen: 1000 },
      { product_id: P.b, sell_kind: 'unit', qty: 1, price_seen: 500 },
    ],
    coupon_code: 'save10',
    customer: {
      name: 'Coupon Patient', phone: nextPhone(),
      address: 'House 1, Street 2', area: 'Test Area',
      address_label: 'Home', address_lat: 33.7294, address_lng: 73.0931,
    },
  });
  const r = await importOrder(payload);
  assert.equal(r.status, 201, r.text);
  stackedOrderId = r.json.id;
  assert.equal(r.json.subtotal, 2500);
  assert.equal(r.json.deal_discount, 250);
  assert.equal(r.json.coupon_code, 'SAVE10');
  assert.equal(r.json.coupon_discount, 225, 'coupon on after-deal payable');
  assert.equal(r.json.discount_total, 475);
  assert.equal(r.json.payable_subtotal, 2025);
  assert.equal(r.json.delivery_fee, 150);
  assert.equal(r.json.confirmed_total, 2175);
  assert.ok(r.json.flags.includes('coupon_applied'));
  assert.equal(r.json.customer.address_label, 'Home');
  assert.equal(r.json.customer.address_lat, 33.7294);
  assert.ok(r.json.customer.maps_url.includes('google.com/maps')
    && r.json.customer.maps_url.includes('33.7294,73.0931'), r.json.customer.maps_url);

  const used = dbq(`SELECT used_count FROM customer_app_coupons WHERE id=${save10Id};`);
  assert.equal(Number(used), 1, 'usage counted on import');

  // Idempotent replay does not double-count usage.
  const replay = await importOrder(payload);
  assert.equal(replay.json.already_submitted, true);
  assert.equal(Number(dbq(
    `SELECT used_count FROM customer_app_coupons WHERE id=${save10Id};`)), 1);

  // Status doc = Android history/reorder summary.
  const { buildStatusDoc } = require('../src/services/customerAppStatus.js');
  const doc = buildStatusDoc(r.json, { idempotency_key: payload.idempotency_key });
  assert.equal(doc.deal_discount, 250);
  assert.equal(doc.coupon_code, 'SAVE10');
  assert.equal(doc.coupon_discount, 225);
  assert.equal(doc.payable_subtotal, 2025);
  assert.equal(doc.confirmed_total, 2175);
  assert.equal(doc.address_label, 'Home');
  assert.equal(doc.lines.length, 2);
  assert.equal(doc.lines[0].product_name, 'Phase Alpha');
});

test('invoice prefill + convert: discount_amount = deal + coupon', async () => {
  const prefill = await api(adminToken,
    `/api/customer-app/orders/${stackedOrderId}/invoice-prefill`,
    { method: 'POST', body: {} });
  assert.equal(prefill.status, 200, prefill.text);
  assert.equal(prefill.json.deal_discount, 250);
  assert.equal(prefill.json.coupon_discount, 225);
  assert.equal(prefill.json.coupon_code, 'SAVE10');
  assert.equal(prefill.json.discount_amount, 475, 'deal + coupon');
  assert.equal(prefill.json.confirmed_total, 2175);
  assert.equal(prefill.json.customer.address_label, 'Home');
  assert.equal(prefill.json.customer.address_lat, 33.7294);

  const accept = await api(adminToken,
    `/api/customer-app/orders/${stackedOrderId}/accept`,
    { method: 'POST', body: {} });
  assert.equal(accept.status, 200, accept.text);
  const conv = await api(adminToken,
    `/api/customer-app/orders/${stackedOrderId}/convert-to-invoice`,
    { method: 'POST', body: {} });
  assert.equal(conv.status, 201, conv.text);
  const inv = dbq(`SELECT total || '|' || discount_amount || '|' || delivery_fee
    FROM sale_invoices WHERE id=${conv.json.sale_invoice_id};`);
  assert.equal(inv, '2175|475|150',
    'invoice total equals order total; deal+coupon is bill discount');
});

test('invalid / expired / below-minimum coupons reject the import, no order', async () => {
  const before = Number(dbq(
    "SELECT COUNT(*) FROM order_requests WHERE channel='customer_app';"));

  const unknown = await importOrder(orderPayload({ coupon_code: 'NOPE99' }));
  assert.equal(unknown.status, 422, unknown.text);
  assert.equal(unknown.json.code, 'coupon_invalid');
  assert.match(unknown.json.message, /not valid/);

  const expired = await createCoupon({
    code: 'OLD10', type: 'percent', value: 10, ends_at: '2020-01-01',
  });
  assert.equal(expired.status, 201, expired.text);
  const exp = await importOrder(orderPayload({ coupon_code: 'OLD10' }));
  assert.equal(exp.status, 422, exp.text);
  assert.match(exp.json.message, /expired/);

  // SAVE10 needs min Rs. 1000 after deals: B alone is 500.
  const belowMin = await importOrder(orderPayload({
    lines: [{ product_id: P.b, sell_kind: 'unit', qty: 1, price_seen: 500 }],
    coupon_code: 'SAVE10',
  }));
  assert.equal(belowMin.status, 422, belowMin.text);
  assert.match(belowMin.json.message, /minimum order of Rs\. 1000/);

  const after = Number(dbq(
    "SELECT COUNT(*) FROM order_requests WHERE channel='customer_app';"));
  assert.equal(after, before, 'rejected coupon imports create no order');
});

test('flat coupon + per-phone and total usage limits', async () => {
  const flat = await createCoupon({
    code: 'FLAT200', type: 'flat', value: 200, usage_limit_per_phone: 1,
  });
  assert.equal(flat.status, 201, flat.text);
  const phone = nextPhone();
  const first = await importOrder(orderPayload({
    coupon_code: 'FLAT200',
    customer: { name: 'Flat Patient', phone, address: 'H1', area: 'A' },
  }));
  assert.equal(first.status, 201, first.text);
  // A x2 = 2000, no bundle (B absent), flat 200 off, +150 fee.
  assert.equal(first.json.coupon_discount, 200);
  assert.equal(first.json.confirmed_total, 1950);

  const second = await importOrder(orderPayload({
    coupon_code: 'FLAT200',
    customer: { name: 'Flat Patient', phone, address: 'H1', area: 'A' },
  }));
  assert.equal(second.status, 422, second.text);
  assert.match(second.json.message, /already used that voucher/);

  const total = await createCoupon({
    code: 'ONLY1', type: 'flat', value: 100, usage_limit_total: 1,
  });
  assert.equal(total.status, 201, total.text);
  const t1 = await importOrder(orderPayload({ coupon_code: 'ONLY1' }));
  assert.equal(t1.status, 201, t1.text);
  const t2 = await importOrder(orderPayload({ coupon_code: 'ONLY1' }));
  assert.equal(t2.status, 422, t2.text);
  assert.match(t2.json.message, /fully used/);
});

test('address pin validation: half/invalid pin rejects, label-only is fine', async () => {
  const half = await importOrder(orderPayload({
    customer: {
      name: 'Pin Patient', phone: nextPhone(), address: 'H1', area: 'A',
      address_label: 'Office', address_lat: 33.7,
    },
  }));
  assert.equal(half.status, 422, half.text);
  assert.equal(half.json.code, 'address_pin_invalid');

  const wild = await importOrder(orderPayload({
    customer: {
      name: 'Pin Patient', phone: nextPhone(), address: 'H1', area: 'A',
      address_lat: 999, address_lng: 73,
    },
  }));
  assert.equal(wild.status, 422, wild.text);

  const labelOnly = await importOrder(orderPayload({
    customer: {
      name: 'Pin Patient', phone: nextPhone(), address: 'H1', area: 'A',
      address_label: 'Office',
    },
  }));
  assert.equal(labelOnly.status, 201, labelOnly.text);
  assert.equal(labelOnly.json.customer.address_label, 'Office');
  assert.equal(labelOnly.json.customer.maps_url, null);
});

test('feedback: relay import idempotent, desk list/mark, desk-entered POST', async () => {
  const watcher = require('../src/services/customerAppWatcher.js');
  const stamps = [];
  const relay = {
    updateFeedbackDoc: async (docId, patch) => { stamps.push([docId, patch]); },
  };
  const doc = {
    doc_id: 'fb-doc-1', relay_status: 'pending', uid: 'uid-1',
    phone: '+923001234567', name: 'Feedback Patient',
    category: 'complaint', rating: 2,
    message: 'Delivery was late yesterday.',
    order_reference: 'CP-2026-0001',
    created_at: new Date().toISOString(),
  };
  const first = await watcher.handleFeedbackData(doc, relay);
  assert.equal(first.outcome, 'imported', JSON.stringify(first));
  const replay = await watcher.handleFeedbackData(doc, relay);
  assert.equal(replay.outcome, 'imported');
  assert.equal(replay.already_submitted, true, 'relay replay is idempotent');
  assert.equal(Number(dbq(
    "SELECT COUNT(*) FROM customer_app_feedback WHERE relay_doc_id='fb-doc-1';")), 1);
  assert.ok(stamps.every(([, p]) => p.relay_status === 'imported'));

  const bad = await watcher.handleFeedbackData(
    { doc_id: 'fb-doc-2', relay_status: 'pending', uid: 'uid-1',
      phone: '+923001234567', message: '   ' }, relay);
  assert.equal(bad.outcome, 'failed', 'empty message stamps failed, never stored');

  const noPerm = await api(plainToken, '/api/customer-app/feedback');
  assert.equal(noPerm.status, 403, noPerm.text);

  const list = await api(adminToken, '/api/customer-app/feedback');
  assert.equal(list.status, 200, list.text);
  assert.equal(list.json.new_count, 1);
  const item = list.json.data.find((f) => f.message.includes('late'));
  assert.ok(item);
  assert.equal(item.category, 'complaint');
  assert.equal(item.rating, 2);
  assert.equal(item.customer_phone, '+923001234567');
  assert.equal(item.status, 'new');
  assert.equal(item.source, 'relay');

  const read = await api(adminToken, `/api/customer-app/feedback/${item.id}`,
    { method: 'PATCH', body: { status: 'read' } });
  assert.equal(read.status, 200, read.text);
  assert.equal(read.json.data.status, 'read');
  const resolved = await api(adminToken, `/api/customer-app/feedback/${item.id}`,
    { method: 'PATCH', body: { status: 'resolved' } });
  assert.equal(resolved.json.data.status, 'resolved');
  const badStatus = await api(adminToken, `/api/customer-app/feedback/${item.id}`,
    { method: 'PATCH', body: { status: 'whatever' } });
  assert.equal(badStatus.status, 422, badStatus.text);

  const desk = await api(adminToken, '/api/customer-app/feedback', {
    method: 'POST',
    body: {
      name: 'Phone-in Patient', phone: '0300 7654321',
      category: 'feedback', rating: 5, message: 'Very helpful pharmacist.',
    },
  });
  assert.equal(desk.status, 201, desk.text);
  assert.equal(desk.json.data.source, 'desk');
  assert.equal(desk.json.data.customer_phone, '+923007654321');
});
