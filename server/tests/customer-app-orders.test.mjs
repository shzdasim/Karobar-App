// City Pharmacy customer app Phase 1 Slice C (2026-12-15): order import
// validation/idempotency/re-pricing, desk API, line confirmation,
// prescription-view audit, retail conversion with delivery fee.
// Scratch SQLite only (real migrate + seed); no live/shop DB touched.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3943;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-orders-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
process.env.CUSTOMER_APP_RELAY = 'file'; // pin file relay: auto mode would use a configured shop Firebase

let server; let agent; let adminToken; let plainToken;
let P = {}; // product ids by key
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
    idempotency_key: `test-key-${++keySeq}-${Date.now()}`,
    customer: {
      name: 'Test Patient', phone: nextPhone(),
      address: 'House 1, Street 2', area: 'Test Area',
    },
    fulfilment: 'delivery',
    payment_method: 'cod',
    lines: [{ product_id: P.otc, sell_kind: 'unit', qty: 2, price_seen: 200, name_seen: 'OTC' }],
    prescription_refs: [],
    note: null,
    catalogue_version_seen: 'test-v1',
    submitted_at: new Date().toISOString(),
    ...over,
  };
}
const importOrder = (payload) => api(adminToken, '/api/customer-app/orders/import',
  { method: 'POST', body: payload });

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/migrate.js', '--force'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  dbq(`INSERT INTO categories (name) VALUES ('TestCat');
       INSERT INTO brands (name) VALUES ('TestBrand');`);
  const cat = dbq("SELECT id FROM categories WHERE name='TestCat';");
  const brand = dbq("SELECT id FROM brands WHERE name='TestBrand';");
  const mk = (code, name, unit, pack, qty, narcotic, schedule) => {
    dbq(`INSERT INTO products (product_code, name, pack_size, quantity,
           pack_sale_price, unit_sale_price, narcotic, drug_schedule,
           category_id, brand_id, barcode)
         VALUES ('${code}', '${name}', 10, ${qty}, ${pack}, ${unit},
           '${narcotic}', '${schedule}', ${cat}, ${brand}, 'BC-${code}');`);
    return Number(dbq(`SELECT id FROM products WHERE product_code='${code}';`));
  };
  P = {
    otc: mk('CP-OTC', 'OTC Strip', 200, 1800, 1000, 'no', 'otc'),
    pricey: mk('CP-PRICEY', 'Pricey OTC', 1300, 12000, 100, 'no', 'otc'),
    narcotic: mk('CP-NARC', 'Narcotic Med', 500, 4500, 100, 'yes', 'narcotic'),
    controlled: mk('CP-CTRL', 'Controlled Med', 500, 4500, 100, 'no', 'schedule_b'),
    rx: mk('CP-RX', 'Rx Med', 400, 3600, 100, 'no', 'schedule_g'),
    strict: mk('CP-STRICT', 'Schedule H Med', 600, 5400, 100, 'no', 'schedule_h'),
    cheap: mk('CP-CHEAP', 'Cheap OTC', 100, 900, 100, 'no', 'otc'),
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

test('ordering OFF rejects import; enabling opens it', async () => {
  const off = await importOrder(orderPayload());
  assert.equal(off.status, 422, off.text);
  assert.equal(off.json.code, 'ordering_disabled');
  const put = await api(adminToken, '/api/customer-app/settings',
    { method: 'PUT', body: { ordering_enabled: 1 } });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.ordering_enabled, 1);
});

test('happy-path delivery: CP ref, fee 150, re-priced, no stock/invoice movement', async () => {
  const qtyBefore = Number(dbq(`SELECT quantity FROM products WHERE id=${P.otc};`));
  const invBefore = Number(dbq('SELECT COUNT(*) FROM sale_invoices;'));
  // price_seen is stale (190); current retail is 200.
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.otc, sell_kind: 'unit', qty: 2, price_seen: 190 }],
  }));
  assert.equal(r.status, 201, r.text);
  assert.match(r.json.reference, /^CP-\d{4}-\d{4}$/);
  assert.equal(r.json.channel, 'customer_app');
  assert.equal(r.json.status, 'received');
  assert.equal(r.json.subtotal, 400);
  assert.equal(r.json.delivery_fee, 150);
  assert.equal(r.json.confirmed_total, 550);
  assert.equal(r.json.lines[0].price, 200, 'stored snapshot is current price');
  assert.equal(r.json.lines[0].price_seen, 190);
  assert.equal(r.json.lines[0].price_seen_diff, 10);
  assert.ok(r.json.flags.includes('first_order'));
  assert.ok(r.json.flags.includes('confirm_call_required'));
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${P.otc};`)), qtyBefore,
    'import does not move stock');
  assert.equal(Number(dbq('SELECT COUNT(*) FROM sale_invoices;')), invBefore,
    'import creates no invoice');
  const row = dbq(`SELECT channel || '|' || COALESCE(booker_user_id,'NULL')
    || '|' || COALESCE(customer_id,'NULL') FROM order_requests WHERE id=${r.json.id};`);
  assert.equal(row, 'customer_app|NULL|NULL');
});

test('free delivery above 2500; pack sell_kind pricing', async () => {
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.pricey, sell_kind: 'unit', qty: 2, price_seen: 1300 }],
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.subtotal, 2600);
  assert.equal(r.json.delivery_fee, 0);
  assert.equal(r.json.confirmed_total, 2600);

  const pack = await importOrder(orderPayload({
    fulfilment: 'pickup', payment_method: 'pay_at_pickup',
    lines: [{ product_id: P.otc, sell_kind: 'pack', qty: 1, price_seen: 1800 }],
  }));
  assert.equal(pack.status, 201, pack.text);
  assert.equal(pack.json.subtotal, 1800);
  assert.equal(pack.json.delivery_fee, 0, 'pickup fee is 0');
});

test('below minimum order rejects', async () => {
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.cheap, sell_kind: 'unit', qty: 1, price_seen: 100 }],
  }));
  assert.equal(r.status, 422, r.text);
  assert.equal(r.json.code, 'below_min_order');
});

test('idempotent replay returns original; same key different payload conflicts', async () => {
  const payload = orderPayload();
  const first = await importOrder(payload);
  assert.equal(first.status, 201, first.text);
  const replay = await importOrder(payload);
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.reference, first.json.reference);
  assert.equal(replay.json.already_submitted, true);
  const rows = Number(dbq(
    `SELECT COUNT(*) FROM order_requests WHERE idempotency_key='${payload.idempotency_key}';`));
  assert.equal(rows, 1, 'exactly one order row');

  const conflict = await importOrder({
    ...payload,
    lines: [{ product_id: P.otc, sell_kind: 'unit', qty: 3, price_seen: 200 }],
  });
  assert.equal(conflict.status, 409, conflict.text);
  assert.equal(conflict.json.code, 'idempotency_conflict');
});

test('non-narcotic controlled line orders freely: delivery, no prescription', async () => {
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.controlled, sell_kind: 'unit', qty: 1, price_seen: 500 }],
    prescription_refs: [],
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.prescription_hold, false);
  assert.equal(r.json.lines[0].controlled, true);
  assert.equal(r.json.lines[0].narcotic, false);
  assert.equal(r.json.lines[0].requires_prescription, false);
  assert.ok(!r.json.flags.includes('narcotic_prescription_hold'));
  assert.ok(!r.json.flags.includes('rx'), 'no Rx flag/gate for controlled');
  // And it converts like any other order (no dispensing gate).
  const id = r.json.id;
  assert.equal((await api(adminToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} })).status, 200);
  const conv = await api(adminToken,
    `/api/customer-app/orders/${id}/convert-to-invoice`, { method: 'POST', body: {} });
  assert.equal(conv.status, 201, conv.text);
  assert.equal(conv.json.status, 'invoiced');
});

test('non-narcotic Rx (schedule_g and schedule_h) orders freely: delivery, no photo, no pickup-only', async () => {
  for (const [key, price] of [['rx', 400], ['strict', 600]]) {
    const r = await importOrder(orderPayload({
      // delivery + COD, no prescription photo — previously rejected
      // (prescription_required / strict_rx_pickup_only).
      lines: [{ product_id: P[key], sell_kind: 'unit', qty: 1, price_seen: price }],
      prescription_refs: [],
    }));
    assert.equal(r.status, 201, `${key}: ${r.text}`);
    assert.equal(r.json.fulfilment, 'delivery');
    assert.equal(r.json.prescription_hold, false);
    assert.equal(r.json.lines[0].rx, true);
    assert.equal(r.json.lines[0].requires_prescription, false);
    assert.ok(!r.json.flags.includes('rx'));
  }
  // With a photo it also accepts and keeps the ref.
  const withPhoto = await importOrder(orderPayload({
    lines: [{ product_id: P.rx, sell_kind: 'unit', qty: 1, price_seen: 400 }],
    prescription_refs: ['rx/test/abc.jpg'],
  }));
  assert.equal(withPhoto.status, 201, withPhoto.text);
  assert.deepEqual(withPhoto.json.prescription_refs, ['rx/test/abc.jpg']);
});

test('narcotic with doctor/patient names imports HELD until pharmacist view + accept', async () => {
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.narcotic, sell_kind: 'unit', qty: 1, price_seen: 500 }],
    prescription_doctor_name: 'Dr. Ahmed Khan',
    prescription_patient_name: 'Ali Ahmed',
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.prescription_doctor_name, 'Dr. Ahmed Khan');
  assert.equal(r.json.prescription_patient_name, 'Ali Ahmed');
  assert.equal(r.json.prescription_evidence, 'details_only');
  // Typed names NEVER lift the hold by themselves (Malik 2026-12-21).
  assert.equal(r.json.prescription_hold, true);
  assert.equal(r.json.lines[0].narcotic, true);
  assert.equal(r.json.lines[0].requires_prescription, true);
  assert.ok(r.json.flags.includes('narcotic_prescription_attached'));
  // Accept without viewing first is refused; view + accept lifts.
  const blindAccept = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/prescription-accept`,
    { method: 'POST', body: {} });
  assert.equal(blindAccept.status, 422, blindAccept.text);
  assert.equal(blindAccept.json.code, 'prescription_not_viewed');
  const view = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/prescription-view`,
    { method: 'POST', body: {} });
  assert.equal(view.status, 200, view.text);
  assert.equal(view.json.prescription_doctor_name, 'Dr. Ahmed Khan');
  assert.equal(view.json.prescription_patient_name, 'Ali Ahmed');
  const rxAccept = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/prescription-accept`,
    { method: 'POST', body: {} });
  assert.equal(rxAccept.status, 200, rxAccept.text);
  assert.equal(rxAccept.json.prescription_hold, false);
  assert.equal(rxAccept.json.prescription_status, 'accepted');
  // Invoice prefill carries doctor + patient.
  const prefill = await api(adminToken,
    `/api/customer-app/orders/${r.json.id}/invoice-prefill`,
    { method: 'POST', body: {} });
  assert.equal(prefill.status, 200, prefill.text);
  assert.equal(prefill.json.doctor_name, 'Dr. Ahmed Khan');
  assert.equal(prefill.json.patient_name, 'Ali Ahmed');
});

test('narcotic without prescription imports HELD: never accepted/packed/converted until recorded', async () => {
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.narcotic, sell_kind: 'unit', qty: 1, price_seen: 500 }],
    prescription_refs: [],
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.status, 'received');
  assert.equal(r.json.prescription_hold, true);
  assert.match(r.json.prescription_hold_reason, /never dispense/i);
  assert.ok(r.json.flags.includes('narcotic_prescription_hold'));
  assert.ok(r.json.flags.includes('confirm_call_required'));
  const id = r.json.id;
  const invBefore = Number(dbq('SELECT COUNT(*) FROM sale_invoices;'));
  const qtyBefore = Number(dbq(`SELECT quantity FROM products WHERE id=${P.narcotic};`));

  for (const pathName of ['accept', 'packing', 'convert-to-invoice']) {
    const blocked = await api(adminToken,
      `/api/customer-app/orders/${id}/${pathName}`, { method: 'POST', body: {} });
    assert.equal(blocked.status, 422, `${pathName}: ${blocked.text}`);
    assert.equal(blocked.json.code, 'narcotic_prescription_required', pathName);
    assert.equal(blocked.json.prescription_hold, true, pathName);
  }
  // Review is allowed while held; accept still blocked from under_review.
  const review = await api(adminToken, `/api/customer-app/orders/${id}/under-review`,
    { method: 'POST', body: {} });
  assert.equal(review.status, 200, review.text);
  assert.equal(review.json.prescription_hold, true);
  const stillBlocked = await api(adminToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} });
  assert.equal(stillBlocked.json.code, 'narcotic_prescription_required');
  assert.equal(Number(dbq('SELECT COUNT(*) FROM sale_invoices;')), invBefore,
    'held order created no invoice');
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${P.narcotic};`)),
    qtyBefore, 'held order moved no stock');

  // Empty / half-filled details rejected; recording doctor + patient
  // names does NOT lift the hold — view + accept does (audited).
  const empty = await api(adminToken, `/api/customer-app/orders/${id}/prescription-refs`,
    { method: 'POST', body: { ref: '  ' } });
  assert.equal(empty.status, 422);
  const half = await api(adminToken, `/api/customer-app/orders/${id}/prescription-refs`,
    { method: 'POST', body: { prescription_doctor_name: 'Dr. Ahmed Khan' } });
  assert.equal(half.status, 422);
  const recorded = await api(adminToken, `/api/customer-app/orders/${id}/prescription-refs`,
    { method: 'POST', body: {
      prescription_doctor_name: 'Dr. Ahmed Khan',
      prescription_patient_name: 'Ali Ahmed',
    } });
  assert.equal(recorded.status, 200, recorded.text);
  assert.equal(recorded.json.prescription_doctor_name, 'Dr. Ahmed Khan');
  assert.equal(recorded.json.prescription_patient_name, 'Ali Ahmed');
  assert.equal(recorded.json.prescription_hold, true,
    'typed names alone never lift the hold');
  assert.ok(recorded.json.flags.includes('narcotic_prescription_hold'));
  assert.ok(recorded.json.flags.includes('narcotic_prescription_attached'));
  const view = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-view`,
    { method: 'POST', body: {} });
  assert.equal(view.status, 200, view.text);
  const rxAccept = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-accept`,
    { method: 'POST', body: {} });
  assert.equal(rxAccept.status, 200, rxAccept.text);
  assert.equal(rxAccept.json.prescription_hold, false);
  const audit = dbq(`SELECT COUNT(*) FROM document_histories
    WHERE entity_type='customer_app_order' AND entity_id=${id}
      AND action='prescription_recorded';`);
  assert.equal(Number(audit), 1, 'prescription recording audited');

  const accepted = await api(adminToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} });
  assert.equal(accepted.status, 200, accepted.text);
  const conv = await api(adminToken,
    `/api/customer-app/orders/${id}/convert-to-invoice`, { method: 'POST', body: {} });
  assert.equal(conv.status, 201, conv.text);
  assert.equal(conv.json.status, 'invoiced');
});

test('held narcotic line marked unavailable lifts the hold; re-classification re-imposes convert guard', async () => {
  const held = await importOrder(orderPayload({
    lines: [
      { product_id: P.narcotic, sell_kind: 'unit', qty: 1, price_seen: 500 },
      { product_id: P.otc, sell_kind: 'unit', qty: 2, price_seen: 200 },
    ],
    prescription_refs: [],
  }));
  assert.equal(held.json.prescription_hold, true);
  const narcLine = held.json.lines.find((l) => l.product_id === P.narcotic);
  const unavail = await api(adminToken,
    `/api/customer-app/orders/${held.json.id}/lines/${narcLine.id}`,
    { method: 'PATCH', body: { line_state: 'unavailable' } });
  assert.equal(unavail.status, 200, unavail.text);
  assert.equal(unavail.json.prescription_hold, false,
    'nothing narcotic will be dispensed, so no hold');
  assert.ok(!unavail.json.flags.includes('narcotic_prescription_hold'));

  // Desk convert guard is live, not import-time: an accepted Rx order
  // whose product becomes narcotic (no prescription) cannot convert.
  const rxOrder = await importOrder(orderPayload({
    lines: [{ product_id: P.rx, sell_kind: 'unit', qty: 1, price_seen: 400 }],
    prescription_refs: [],
  }));
  assert.equal(rxOrder.status, 201, rxOrder.text);
  await api(adminToken, `/api/customer-app/orders/${rxOrder.json.id}/accept`,
    { method: 'POST', body: {} });
  dbq(`UPDATE products SET drug_schedule='narcotic' WHERE id=${P.rx};`);
  try {
    const detail = await api(adminToken, `/api/customer-app/orders/${rxOrder.json.id}`);
    assert.equal(detail.json.prescription_hold, true,
      'hold computed from current classification');
    const blocked = await api(adminToken,
      `/api/customer-app/orders/${rxOrder.json.id}/convert-to-invoice`,
      { method: 'POST', body: {} });
    assert.equal(blocked.status, 422, blocked.text);
    assert.equal(blocked.json.code, 'narcotic_prescription_required');
    const packing = await api(adminToken,
      `/api/customer-app/orders/${rxOrder.json.id}/packing`, { method: 'POST', body: {} });
    assert.equal(packing.json.code, 'narcotic_prescription_required');
  } finally {
    dbq(`UPDATE products SET drug_schedule='schedule_g' WHERE id=${P.rx};`);
  }
});

test('prescription-photo-only order accepts with no lines', async () => {
  const r = await importOrder(orderPayload({
    lines: [], prescription_refs: ['rx/test/only.jpg'],
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.lines.length, 0);
  assert.equal(r.json.subtotal, 0);
  const empty = await importOrder(orderPayload({ lines: [], prescription_refs: [] }));
  assert.equal(empty.status, 422);
  assert.equal(empty.json.code, 'empty_order');
});

test('blocklisted phone, bad phone, payment mismatch, qty cap reject', async () => {
  const blockedPhone = nextPhone();
  const normalized = `+92${blockedPhone.slice(1)}`;
  dbq(`INSERT INTO customer_app_blocklist (phone, reason) VALUES ('${normalized}', 'test');`);
  const blocked = await importOrder(orderPayload({
    customer: { name: 'Blocked', phone: blockedPhone, address: 'X', area: 'Y' },
  }));
  assert.equal(blocked.status, 422, blocked.text);
  assert.equal(blocked.json.code, 'phone_blocklisted');

  const badPhone = await importOrder(orderPayload({
    customer: { name: 'Bad', phone: '12345', address: 'X', area: 'Y' },
  }));
  assert.equal(badPhone.json.code, 'phone_invalid');

  const mismatch = await importOrder(orderPayload({ payment_method: 'pay_at_pickup' }));
  assert.equal(mismatch.json.code, 'payment_fulfilment_mismatch');

  const qtyCap = await importOrder(orderPayload({
    lines: [{ product_id: P.otc, sell_kind: 'unit', qty: 51, price_seen: 200 }],
  }));
  assert.equal(qtyCap.json.code, 'qty_cap_exceeded');

  const unknown = await importOrder(orderPayload({
    lines: [{ product_id: 999999, sell_kind: 'unit', qty: 1, price_seen: 1 }],
  }));
  assert.equal(unknown.json.code, 'product_not_found');
});

test('per-phone daily cap rejects beyond the limit', async () => {
  await api(adminToken, '/api/customer-app/settings',
    { method: 'PUT', body: { per_phone_daily_cap: 2 } });
  const phone = nextPhone();
  const mk = () => orderPayload({
    customer: { name: 'Cap Test', phone, address: 'X', area: 'Y' },
    lines: [{ product_id: P.pricey, sell_kind: 'unit', qty: 1, price_seen: 1300 }],
  });
  assert.equal((await importOrder(mk())).status, 201);
  assert.equal((await importOrder(mk())).status, 201);
  const third = await importOrder(mk());
  assert.equal(third.status, 422, third.text);
  assert.equal(third.json.code, 'daily_cap_reached');
  await api(adminToken, '/api/customer-app/settings',
    { method: 'PUT', body: { per_phone_daily_cap: 5 } });
});

test('duplicate cart is flagged, not rejected', async () => {
  const phone = nextPhone();
  const mk = () => orderPayload({
    customer: { name: 'Dup Test', phone, address: 'X', area: 'Y' },
  });
  const first = await importOrder(mk());
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.duplicate_flag, false);
  const second = await importOrder(mk());
  assert.equal(second.status, 201, second.text);
  assert.equal(second.json.duplicate_flag, true);
  assert.ok(second.json.flags.includes('possible_duplicate'));
});

test('desk list: channel filter, status filter, counts; booker row separated', async () => {
  dbq(`INSERT INTO order_requests (reference, channel, booker_user_id, customer_id,
         status, estimated_total, idempotency_key)
       VALUES ('ORD-2026-9001', 'booker', 7, 42, 'received', 5000, 'booker-test-key-1');`);
  const all = await api(adminToken, '/api/customer-app/orders?channel=all&per_page=100');
  assert.equal(all.status, 200, all.text);
  assert.ok(all.json.counts.customer_app.open >= 1);
  assert.equal(all.json.counts.booker.open, 1);
  const bookerOnly = await api(adminToken, '/api/customer-app/orders?channel=booker');
  assert.equal(bookerOnly.json.data.length, 1);
  assert.equal(bookerOnly.json.data[0].channel, 'booker');
  assert.equal(bookerOnly.json.data[0].reference, 'ORD-2026-9001');
  const custOnly = await api(adminToken,
    '/api/customer-app/orders?channel=customer_app&status=received&per_page=100');
  assert.ok(custOnly.json.data.every((o) => o.channel === 'customer_app'
    && o.status === 'received'));
  assert.ok(!custOnly.json.data.some((o) => o.reference === 'ORD-2026-9001'));
});

test('permissions: plain user 403, unauthenticated 401', async () => {
  assert.equal((await api(plainToken, '/api/customer-app/orders')).status, 403);
  assert.equal((await api(plainToken, '/api/customer-app/orders/import',
    { method: 'POST', body: orderPayload() })).status, 403);
  assert.equal((await api(null, '/api/customer-app/orders')).status, 401);
  const some = await api(adminToken, '/api/customer-app/orders?per_page=1');
  const id = some.json.data[0].id;
  assert.equal((await api(plainToken, `/api/customer-app/orders/${id}`)).status, 403);
  assert.equal((await api(plainToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} })).status, 403);
});

test('line partial-confirm recomputes total; substitute needs a note', async () => {
  const r = await importOrder(orderPayload({
    lines: [
      { product_id: P.otc, sell_kind: 'unit', qty: 4, price_seen: 200 },
      { product_id: P.cheap, sell_kind: 'unit', qty: 2, price_seen: 100 },
    ],
  }));
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.subtotal, 1000);
  assert.equal(r.json.confirmed_total, 1150);
  const id = r.json.id;
  const [line1, line2] = r.json.lines;

  const noNote = await api(adminToken,
    `/api/customer-app/orders/${id}/lines/${line2.id}`,
    { method: 'PATCH', body: { line_state: 'substitute' } });
  assert.equal(noNote.status, 422, noNote.text);

  const reduced = await api(adminToken,
    `/api/customer-app/orders/${id}/lines/${line1.id}`,
    { method: 'PATCH', body: { line_state: 'reduced', confirmed_qty: 1, note: 'only 1 left' } });
  assert.equal(reduced.status, 200, reduced.text);
  // confirmed: 1x200 + 2x100 = 400 subtotal + 150 fee = 550
  assert.equal(reduced.json.confirmed_subtotal, 400);
  assert.equal(reduced.json.confirmed_total, 550);
  assert.equal(reduced.json.lines[0].line_state, 'reduced');
  assert.equal(reduced.json.lines[0].confirmed_qty, 1);

  const unavail = await api(adminToken,
    `/api/customer-app/orders/${id}/lines/${line2.id}`,
    { method: 'PATCH', body: { line_state: 'unavailable' } });
  assert.equal(unavail.json.confirmed_subtotal, 200);
  assert.equal(unavail.json.confirmed_total, 350);
});

test('status lifecycle, reject needs reason, confirm-call, refuse-cod + blocklist', async () => {
  const r = await importOrder(orderPayload());
  const id = r.json.id;
  const noReason = await api(adminToken, `/api/customer-app/orders/${id}/reject`,
    { method: 'POST', body: {} });
  assert.equal(noReason.status, 422);

  const call = await api(adminToken, `/api/customer-app/orders/${id}/confirm-call`,
    { method: 'POST', body: { note: 'customer confirmed on call' } });
  assert.equal(call.status, 200, call.text);
  assert.ok(call.json.confirm_call_at);
  assert.equal(call.json.confirm_call_note, 'customer confirmed on call');

  const accepted = await api(adminToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} });
  assert.equal(accepted.json.status, 'accepted');
  const badJump = await api(adminToken, `/api/customer-app/orders/${id}/delivered`,
    { method: 'POST', body: {} });
  assert.equal(badJump.status, 422);
  const packing = await api(adminToken, `/api/customer-app/orders/${id}/packing`,
    { method: 'POST', body: {} });
  assert.equal(packing.json.status, 'packing');

  const refused = await api(adminToken, `/api/customer-app/orders/${id}/refuse-cod`,
    { method: 'POST', body: { blocklist: true, reason: 'refused at door' } });
  assert.equal(refused.json.refused_cod, true);
  const phone = r.json.customer.phone;
  assert.equal(dbq(`SELECT COUNT(*) FROM customer_app_blocklist WHERE phone='${phone}';`), '1');
  const again = await importOrder(orderPayload({
    customer: { name: 'Refuser', phone, address: 'X', area: 'Y' },
  }));
  assert.equal(again.json.code, 'phone_blocklisted');

  const audit = Number(dbq(`SELECT COUNT(*) FROM document_histories
    WHERE entity_type='customer_app_order' AND entity_id=${id};`));
  assert.ok(audit >= 4, `desk actions audited (${audit})`);
});

test('prescription view is audited by viewer + order; bad ref rejected', async () => {
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.rx, sell_kind: 'unit', qty: 1, price_seen: 400 }],
    prescription_refs: ['rx/test/view-me.jpg'],
  }));
  assert.equal(r.status, 201, r.text);
  const id = r.json.id;
  const bad = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-view`,
    { method: 'POST', body: { ref: 'rx/other.jpg' } });
  assert.equal(bad.status, 422);
  const view = await api(adminToken,
    `/api/customer-app/orders/${id}/prescription-view`,
    { method: 'POST', body: { ref: 'rx/test/view-me.jpg' } });
  assert.equal(view.status, 200, view.text);
  assert.equal(view.json.ref, 'rx/test/view-me.jpg');
  const rows = dbq(`SELECT action || '|' || summary FROM document_histories
    WHERE entity_type='customer_app_order' AND entity_id=${id}
      AND action='prescription_viewed';`);
  assert.match(rows, /prescription_viewed/);
  assert.match(rows, new RegExp(r.json.reference.replace(/-/g, '\\-')));
});

test('convert to retail invoice: SI invoice, fee in total, stock once, idempotent', async () => {
  const qtyBefore = Number(dbq(`SELECT quantity FROM products WHERE id=${P.otc};`));
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.otc, sell_kind: 'unit', qty: 2, price_seen: 200 }],
  }));
  assert.equal(r.status, 201, r.text);
  const id = r.json.id;

  const early = await api(adminToken,
    `/api/customer-app/orders/${id}/convert-to-invoice`, { method: 'POST', body: {} });
  assert.equal(early.status, 422, 'received order cannot convert');

  await api(adminToken, `/api/customer-app/orders/${id}/accept`,
    { method: 'POST', body: {} });
  const conv = await api(adminToken,
    `/api/customer-app/orders/${id}/convert-to-invoice`, { method: 'POST', body: {} });
  assert.equal(conv.status, 201, conv.text);
  assert.equal(conv.json.status, 'invoiced');
  assert.equal(conv.json.already_converted, false);
  const inv = conv.json.sale_invoice;
  assert.ok(inv?.id, 'invoice linked');
  assert.match(String(inv.posted_number), /^SI-/);
  assert.equal(inv.delivery_fee, 150);
  assert.equal(inv.total, 550);

  // Reconcile: invoice total = item subtotals + delivery fee.
  const itemsSum = Number(dbq(
    `SELECT COALESCE(SUM(sub_total),0) FROM sale_invoice_items WHERE sale_invoice_id=${inv.id};`));
  const invRow = dbq(`SELECT gross_amount || '|' || delivery_fee || '|' || total
    || '|' || sale_type || '|' || invoice_type || '|' || total_receive
    FROM sale_invoices WHERE id=${inv.id};`);
  assert.equal(itemsSum, 400);
  assert.equal(invRow, '400|150|550|retail|credit|0');
  assert.equal(itemsSum + 150, 550, 'reconcile: lines + fee = total');

  const qtyAfter = Number(dbq(`SELECT quantity FROM products WHERE id=${P.otc};`));
  assert.equal(qtyAfter, qtyBefore - 2, 'stock deducted exactly once');

  const again = await api(adminToken,
    `/api/customer-app/orders/${id}/convert-to-invoice`, { method: 'POST', body: {} });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.already_converted, true);
  assert.equal(again.json.sale_invoice.id, inv.id);
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${P.otc};`)), qtyAfter,
    'double convert does not deduct again');
  assert.equal(Number(dbq(
    `SELECT COUNT(*) FROM sale_invoices WHERE order_request_id=${id};`)), 1);

  // Lifecycle continues: dispatched -> delivered.
  const disp = await api(adminToken, `/api/customer-app/orders/${id}/dispatched`,
    { method: 'POST', body: {} });
  assert.equal(disp.json.status, 'dispatched');
  const del = await api(adminToken, `/api/customer-app/orders/${id}/delivered`,
    { method: 'POST', body: {} });
  assert.equal(del.json.status, 'delivered');
});

test('move to sale invoice: prefill only, save packs order, discount, dispatch, deliver', async () => {
  const qtyBefore = Number(dbq(`SELECT quantity FROM products WHERE id=${P.otc};`));
  const invBefore = Number(dbq('SELECT COUNT(*) FROM sale_invoices;'));
  // 1 pack of 10 @ pack price 1800 -> prefill must be 10 UNITS @ 180.
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.otc, sell_kind: 'pack', qty: 1, price_seen: 1800 }],
  }));
  assert.equal(r.status, 201, r.text);
  const id = r.json.id;
  assert.equal(r.json.status, 'received');

  // Move: prefill only — no invoice, no stock, no status change.
  const pre = await api(adminToken,
    `/api/customer-app/orders/${id}/invoice-prefill`, { method: 'POST', body: {} });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.json.customer_order_id, id);
  assert.equal(pre.json.reference, r.json.reference);
  assert.ok(pre.json.customer.id, 'named customer resolved for COD credit');
  assert.equal(pre.json.delivery_fee, 150);
  assert.equal(pre.json.items.length, 1);
  assert.equal(pre.json.items[0].quantity, 10, 'quantity in units');
  assert.equal(pre.json.items[0].price, 180, 'unit price');
  assert.equal(Number(dbq('SELECT COUNT(*) FROM sale_invoices;')), invBefore,
    'moving creates no invoice');
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${P.otc};`)), qtyBefore,
    'moving does not move stock');
  const still = await api(adminToken, `/api/customer-app/orders/${id}`);
  assert.equal(still.json.status, 'received', 'abandoning the form changes nothing');
  assert.equal(still.json.sale_invoice_id, null);

  // Save the invoice form with a 10% discount, linked to the order.
  const save = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      customer_id: pre.json.customer.id,
      customer_order_id: id,
      date: new Date().toISOString().slice(0, 10),
      sale_type: 'retail',
      wholesale_type: 'unit',
      invoice_type: 'credit',
      total_receive: 0,
      payment_method: 'cash',
      remarks: pre.json.remarks,
      patient_name: pre.json.patient_name,
      delivery_fee: pre.json.delivery_fee,
      discount_percentage: 10,
      items: pre.json.items.map((it) => ({
        product_id: it.product_id,
        pack_size: it.pack_size,
        batch_number: it.batch_number || '',
        is_unbatched: !it.batch_number,
        expiry: it.expiry || '',
        current_quantity: it.current_quantity,
        quantity: it.quantity,
        price: it.price,
        item_discount_percentage: '',
        sub_total: it.quantity * it.price,
      })),
    },
  });
  assert.equal(save.status, 201, save.text);
  assert.equal(save.json.customer_order.status, 'invoiced');
  assert.equal(save.json.customer_order.reference, r.json.reference);
  const after = await api(adminToken, `/api/customer-app/orders/${id}`);
  assert.equal(after.json.status, 'invoiced', 'save marks Invoice Generated / Packed');
  assert.equal(after.json.sale_invoice.id, save.json.id);
  assert.ok(after.json.invoiced_at);
  // 1800 - 10% + 150 fee = 1770.
  assert.equal(Number(dbq(`SELECT total FROM sale_invoices WHERE id=${save.json.id};`)), 1770);
  assert.equal(Number(dbq(`SELECT quantity FROM products WHERE id=${P.otc};`)),
    qtyBefore - 10, 'stock moves once, on save');

  // Status doc the phone listens to carries stage + invoice number.
  const { createRequire } = await import('node:module');
  const require2 = createRequire(import.meta.url);
  const { buildStatusDoc } = require2('../src/services/customerAppStatus.js');
  const doc = buildStatusDoc(after.json, {});
  assert.equal(doc.status, 'invoiced');
  assert.match(doc.message, /Invoice generated/);
  assert.equal(doc.sale_invoice_number, after.json.sale_invoice.posted_number);

  // Double-invoice prevention: prefill and a second linked save refuse.
  const pre2 = await api(adminToken,
    `/api/customer-app/orders/${id}/invoice-prefill`, { method: 'POST', body: {} });
  assert.equal(pre2.status, 422, pre2.text);
  const save2 = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      customer_id: pre.json.customer.id,
      customer_order_id: id,
      date: new Date().toISOString().slice(0, 10),
      sale_type: 'retail', wholesale_type: 'unit',
      invoice_type: 'credit', total_receive: 0, payment_method: 'cash',
      items: [{
        product_id: P.otc, pack_size: 10, batch_number: '', is_unbatched: true,
        expiry: '', current_quantity: 1000, quantity: 1, price: 200,
        item_discount_percentage: '', sub_total: 200,
      }],
    },
  });
  assert.equal(save2.status, 422, save2.text);
  assert.equal(Number(dbq(
    `SELECT COUNT(*) FROM sale_invoices WHERE order_request_id=${id};`)), 1);

  // Dispatch -> deliver sync stages.
  const disp = await api(adminToken, `/api/customer-app/orders/${id}/dispatched`,
    { method: 'POST', body: {} });
  assert.equal(disp.json.status, 'dispatched');
  assert.ok(disp.json.dispatched_at);
  const del = await api(adminToken, `/api/customer-app/orders/${id}/delivered`,
    { method: 'POST', body: {} });
  assert.equal(del.json.status, 'delivered');
});

test('deleting the linked invoice while packed returns order to accepted', async () => {
  const r = await importOrder(orderPayload({
    lines: [{ product_id: P.otc, sell_kind: 'unit', qty: 2, price_seen: 200 }],
  }));
  assert.equal(r.status, 201, r.text);
  const id = r.json.id;
  const pre = await api(adminToken,
    `/api/customer-app/orders/${id}/invoice-prefill`, { method: 'POST', body: {} });
  assert.equal(pre.status, 200, pre.text);
  const save = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    body: {
      customer_id: pre.json.customer.id,
      customer_order_id: id,
      date: new Date().toISOString().slice(0, 10),
      sale_type: 'retail', wholesale_type: 'unit',
      invoice_type: 'credit', total_receive: 0, payment_method: 'cash',
      delivery_fee: pre.json.delivery_fee,
      items: pre.json.items.map((it) => ({
        product_id: it.product_id, pack_size: it.pack_size,
        batch_number: it.batch_number || '', is_unbatched: !it.batch_number,
        expiry: it.expiry || '', current_quantity: it.current_quantity,
        quantity: it.quantity, price: it.price,
        item_discount_percentage: '', sub_total: it.quantity * it.price,
      })),
    },
  });
  assert.equal(save.status, 201, save.text);
  const del = await api(adminToken, `/api/sale-invoices/${save.json.id}`,
    { method: 'DELETE' });
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.customer_order.unlinked, true);
  const after = await api(adminToken, `/api/customer-app/orders/${id}`);
  assert.equal(after.json.status, 'accepted');
  assert.equal(after.json.sale_invoice_id, null);
  // And it can be moved to a fresh invoice again.
  const pre2 = await api(adminToken,
    `/api/customer-app/orders/${id}/invoice-prefill`, { method: 'POST', body: {} });
  assert.equal(pre2.status, 200, pre2.text);
});
