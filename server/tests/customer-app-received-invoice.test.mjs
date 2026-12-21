// City Pharmacy customer app (2026-12-19): customer-confirmed
// receipt drain, live invoice snapshot (create + edit), and delivery
// charges from settings only (partial PUT, publisher, repricing).
// Scratch SQLite + mock Firestore; no live/shop DB or Firebase touched.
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
const SERVER_PORT = 3991;
const scratchDir = fs.mkdtempSync(
  path.join(os.tmpdir(), `customer-app-received-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const RELAY_DIR = path.join(scratchDir, 'relay');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.CUSTOMER_APP_RELAY_DIR = RELAY_DIR;
process.env.CUSTOMER_APP_RELAY = 'file';
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let productId;
let phoneSeq = 0; let keySeq = 0;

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
async function api(pathname, { method = 'GET', body = null } = {}) {
  const h = { Authorization: `Bearer ${adminToken}` };
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`,
    { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}
function orderPayload(qty) {
  return {
    v: 1,
    idempotency_key: `received-key-${++keySeq}-${Date.now()}`,
    customer: {
      name: 'Received Patient',
      phone: `0300${String(++phoneSeq).padStart(7, '0')}`,
      address: 'House 1, Street 2', area: 'Test Area',
    },
    fulfilment: 'delivery',
    payment_method: 'cod',
    lines: [{ product_id: productId, sell_kind: 'unit', qty, price_seen: 200 }],
    prescription_refs: [],
    catalogue_version_seen: 'test-v1',
  };
}
const importOrder = (qty) => api('/api/customer-app/orders/import',
  { method: 'POST', body: orderPayload(qty) });

// Minimal Firestore mock: collection().where().get()/onSnapshot(),
// doc().set/get. Supports ==, != and >= (received-window query).
class MockFirestore {
  constructor() { this.store = new Map(); }
  col(name) {
    if (!this.store.has(name)) this.store.set(name, new Map());
    return this.store.get(name);
  }
  seed(collection, id, data) { this.col(collection).set(id, structuredClone(data)); }
  collection(name) {
    const self = this;
    const snapOf = (entries) => ({
      forEach: (fn) => entries.forEach(([id, data]) => fn({
        id, exists: true, data: () => structuredClone(data),
      })),
    });
    return {
      doc(id) {
        return {
          id,
          async set(data, opts = {}) {
            const prev = opts.merge ? (self.col(name).get(id) || {}) : {};
            self.col(name).set(id, { ...prev, ...structuredClone(data) });
          },
          async get() {
            const data = self.col(name).get(id);
            return { id, exists: data !== undefined, data: () => structuredClone(data) };
          },
        };
      },
      async get() { return snapOf([...self.col(name).entries()]); },
      where(field, op, value) {
        const ms = (v) => (v instanceof Date ? v.getTime()
          : v && typeof v === 'object' && v.seconds !== undefined
            ? v.seconds * 1000
            : Date.parse(String(v)));
        const matching = () => [...self.col(name).entries()].filter(([, d]) => (
          op === '!=' ? d[field] !== undefined && d[field] !== value
            : op === '>=' ? d[field] !== undefined && ms(d[field]) >= ms(value)
              : d[field] === value));
        return {
          async get() { return snapOf(matching()); },
          onSnapshot(onNext) {
            const changes = matching().map(([id, data]) => ({
              type: 'added',
              doc: { id, data: () => structuredClone(data) },
            }));
            queueMicrotask(() => onNext({ docChanges: () => changes }));
            return () => {};
          },
        };
      },
    };
  }
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/migrate.js', '--force'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  dbq(`INSERT INTO categories (name) VALUES ('TestCat');
       INSERT INTO brands (name) VALUES ('TestBrand');`);
  const cat = dbq("SELECT id FROM categories WHERE name='TestCat';");
  const brand = dbq("SELECT id FROM brands WHERE name='TestBrand';");
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity,
         pack_sale_price, unit_sale_price, narcotic, drug_schedule,
         category_id, brand_id, barcode)
       VALUES ('CP-REC', 'Received Med', 10, 1000, 1800, 200,
         'no', 'otc', ${cat}, ${brand}, 'BC-CP-REC');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='CP-REC';"));

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  assert.equal(login.status, 200);
  adminToken = (await login.json()).token;
  const on = await api('/api/customer-app/settings',
    { method: 'PUT', body: { ordering_enabled: 1 } });
  assert.equal(on.status, 200, on.text);
});

after(async () => {
  try {
    require('../src/services/customerAppWatcher.js').stopCustomerAppWatcher();
  } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('delivery charges: no hardcoded code defaults, settings row is the source', () => {
  const settingsSvc = require('../src/services/customerAppSettings.js');
  assert.equal(settingsSvc.DEFAULTS.delivery_fee, null);
  assert.equal(settingsSvc.DEFAULTS.free_delivery_above, null);
  assert.equal(settingsSvc.DEFAULTS.min_order, null);
  const empty = settingsSvc.normalizeSettings({});
  assert.equal(empty.delivery_fee, null, 'missing value stays null, never invented');
  assert.equal(empty.free_delivery_above, null);
  assert.equal(empty.min_order, null);
  // Migration twin added the receipt column.
  const cols = dbq('PRAGMA table_info(order_requests);');
  assert.match(cols, /customer_received_at/);
});

test('settings PUT partial 3 delivery fields: others + merchandising preserved', async () => {
  const merch = await api('/api/customer-app/settings', {
    method: 'PUT',
    body: { merchandising: { promise_text: 'Fast delivery' } },
  });
  assert.equal(merch.status, 200, merch.text);
  const put = await api('/api/customer-app/settings', {
    method: 'PUT',
    body: { delivery_fee: 220, free_delivery_above: 1000, min_order: 350 },
  });
  assert.equal(put.status, 200, put.text);
  assert.equal(put.json.delivery_fee, 220);
  assert.equal(put.json.free_delivery_above, 1000);
  assert.equal(put.json.min_order, 350);
  assert.equal(put.json.ordering_enabled, 1, 'partial PUT keeps ordering on');
  assert.equal(put.json.merchandising.promise_text, 'Fast delivery',
    'partial delivery PUT does not wipe merchandising');
});

test('publisher sends live delivery charges; repricing uses settings', async () => {
  const pub = await api('/api/customer-app/publish', { method: 'POST', body: {} });
  assert.equal(pub.status, 200, pub.text);
  const profile = JSON.parse(
    fs.readFileSync(path.join(RELAY_DIR, 'profile.json'), 'utf8'));
  assert.equal(profile.delivery_fee, 220);
  assert.equal(profile.free_delivery_above, 1000);
  assert.equal(profile.min_order, 350);

  const below = await importOrder(1); // Rs. 200 < min 350
  assert.equal(below.status, 422, below.text);
  assert.equal(below.json.code, 'below_min_order');

  const free = await importOrder(6); // Rs. 1200 >= free-above 1000
  assert.equal(free.status, 201, free.text);
  assert.equal(free.json.delivery_fee, 0);
  assert.equal(free.json.confirmed_total, 1200);
  assert.equal(free.json.total, 1200);
  assert.equal(free.json.invoice_total, null);
  assert.equal(free.json.customer_received_at, null);
});

let invoicedOrder; let invoiceId; let invoiceNo; let invoiceItemsPayload; let customerId;
test('invoice create: order API + status doc carry live snapshot, total = invoice', async () => {
  const r = await importOrder(2); // 400 + 220 fee = 620 confirmed
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.delivery_fee, 220);
  assert.equal(r.json.confirmed_total, 620);
  invoicedOrder = r.json;

  const pre = await api(`/api/customer-app/orders/${r.json.id}/invoice-prefill`,
    { method: 'POST', body: {} });
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.json.delivery_fee, 220, 'prefill fee from settings');
  customerId = pre.json.customer.id;
  invoiceItemsPayload = pre.json.items.map((it) => ({
    product_id: it.product_id, pack_size: it.pack_size,
    batch_number: it.batch_number || '', is_unbatched: !it.batch_number,
    expiry: it.expiry || '', current_quantity: it.current_quantity,
    quantity: it.quantity, price: it.price,
    item_discount_percentage: '', sub_total: it.quantity * it.price,
  }));
  const save = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      customer_id: customerId, customer_order_id: r.json.id,
      date: new Date().toISOString().slice(0, 10),
      sale_type: 'retail', wholesale_type: 'unit', invoice_type: 'credit',
      total_receive: 0, payment_method: 'cash',
      delivery_fee: pre.json.delivery_fee, discount_amount: 50,
      items: invoiceItemsPayload,
    },
  });
  assert.equal(save.status, 201, save.text);
  invoiceId = save.json.id;
  invoiceNo = save.json.posted_number;

  const detail = await api(`/api/customer-app/orders/${r.json.id}`);
  assert.equal(detail.json.status, 'invoiced');
  assert.equal(detail.json.invoice_total, 570, '400 - 50 discount + 220 fee');
  assert.equal(detail.json.discount_amount, 50);
  assert.equal(detail.json.delivery_fee, 220);
  assert.equal(detail.json.total, 570, 'API total is the invoice total');
  assert.equal(detail.json.confirmed_total, 620, 'pre-invoice estimate kept');
  assert.match(detail.json.invoice_no, /^SI-/);
  assert.deepEqual(detail.json.invoice_items, [{
    name: 'Received Med', qty: 2, unit_price: 200, line_total: 400, is_free: false,
  }]);
  assert.equal(detail.json.customer_received_at, null);

  const list = await api('/api/customer-app/orders?channel=customer_app');
  const listed = list.json.data.find((o) => o.id === r.json.id);
  assert.equal(listed.invoice_total, 570, 'list also carries invoice truth');
  assert.equal(listed.total, 570);

  const { syncOrderStatus } = require('../src/services/customerAppStatus.js');
  let doc = null;
  const res = await syncOrderStatus(r.json.id, {
    relay: { writeOrderStatus: async (_ref, d) => { doc = d; } },
  });
  assert.equal(res.ok, true);
  assert.equal(doc.invoice_no, detail.json.invoice_no);
  assert.equal(doc.invoice_total, 570);
  assert.equal(doc.discount_amount, 50);
  assert.equal(doc.delivery_fee, 220);
  assert.equal(doc.fulfilment, 'delivery');
  assert.equal(doc.confirmed_total, 570, 'legacy total follows invoice');
  assert.deepEqual(doc.invoice_items, detail.json.invoice_items);
  assert.ok(!('customer_received_at' in doc),
    'no stamp written before the customer confirms (merge-safe)');
});

test('invoice edit: snapshot + API total follow the edited bill live', async () => {
  const edit = await api(`/api/sale-invoices/${invoiceId}`, {
    method: 'PUT',
    body: {
      customer_id: customerId, posted_number: invoiceNo,
      date: new Date().toISOString().slice(0, 10),
      sale_type: 'retail', wholesale_type: 'unit', invoice_type: 'credit',
      total_receive: 0, payment_method: 'cash',
      delivery_fee: 100, discount_amount: 100,
      items: invoiceItemsPayload,
    },
  });
  assert.equal(edit.status, 200, edit.text);
  const detail = await api(`/api/customer-app/orders/${invoicedOrder.id}`);
  assert.equal(detail.json.invoice_total, 400, '400 - 100 discount + 100 fee');
  assert.equal(detail.json.discount_amount, 100);
  assert.equal(detail.json.delivery_fee, 100, 'invoice fee wins over order fee');
  assert.equal(detail.json.total, 400);

  const { syncOrderStatus } = require('../src/services/customerAppStatus.js');
  let doc = null;
  await syncOrderStatus(invoicedOrder.id, {
    relay: { writeOrderStatus: async (_ref, d) => { doc = d; } },
  });
  assert.equal(doc.invoice_total, 400);
  assert.equal(doc.discount_amount, 100);
  assert.equal(doc.delivery_fee, 100);
  assert.equal(doc.fulfilment, 'delivery');
});

test('customer_received_at: watcher drains stamp into DB + API, first stamp wins', async () => {
  const disp = await api(`/api/customer-app/orders/${invoicedOrder.id}/dispatched`,
    { method: 'POST', body: {} });
  assert.equal(disp.json.status, 'dispatched');

  const key = dbq(
    `SELECT idempotency_key FROM order_requests WHERE id=${invoicedOrder.id};`);
  const stamp = new Date(Date.now() - 3600_000); // inside received window
  const mock = new MockFirestore();
  mock.seed('customer_order_status', key, {
    uid: 'uid-1', status: 'dispatched', idempotency_key: key,
    customer_received_at: {
      seconds: Math.floor(stamp.getTime() / 1000), nanoseconds: 0,
    },
  });
  const { FirebaseRelayAdapter } = require('../src/services/customerAppRelay.js');
  const watcher = require('../src/services/customerAppWatcher.js');
  const relay = new FirebaseRelayAdapter({ db: mock });
  const queue = await relay.readCustomerReceivedQueue();
  assert.equal(queue.length, 1);
  assert.equal(queue[0].doc_id, key);

  assert.equal(await watcher.startCustomerAppWatcher({ relay }), true);
  const recorded = await waitFor(() => dbq(
    `SELECT customer_received_at FROM order_requests WHERE id=${invoicedOrder.id};`),
  'customer_received_at drained');
  assert.ok(recorded, 'stamp drained into DB by watcher start');
  watcher.stopCustomerAppWatcher();

  const detail = await api(`/api/customer-app/orders/${invoicedOrder.id}`);
  assert.equal(Date.parse(detail.json.customer_received_at),
    Date.parse(recorded.replace(' ', 'T')),
    'API exposes the drained stamp (same instant)');
  assert.equal(detail.json.status, 'dispatched',
    'drain records receipt without auto-changing desk status');

  // Replay with a LATER stamp: first stamp wins, never moves.
  const replay = await watcher.handleCustomerReceivedData({
    doc_id: key, idempotency_key: key,
    customer_received_at: new Date(stamp.getTime() + 3600_000).toISOString(),
  }, relay);
  assert.equal(replay.outcome, 'already-recorded');
  assert.equal(dbq(
    `SELECT customer_received_at FROM order_requests WHERE id=${invoicedOrder.id};`),
  recorded);

  // Status doc re-sync now carries the drained stamp as an ISO instant.
  const { syncOrderStatus } = require('../src/services/customerAppStatus.js');
  let doc = null;
  await syncOrderStatus(invoicedOrder.id, {
    relay: { writeOrderStatus: async (_ref, d) => { doc = d; } },
  });
  assert.ok(doc.customer_received_at, 'drained stamp syncs back to the app');
  assert.ok(!Number.isNaN(Date.parse(doc.customer_received_at)));
});

test('customer_received_at guard: pre-dispatch stamp is not recorded', async () => {
  const r = await importOrder(2);
  assert.equal(r.status, 201, r.text);
  const key = dbq(`SELECT idempotency_key FROM order_requests WHERE id=${r.json.id};`);
  const watcher = require('../src/services/customerAppWatcher.js');
  const out = await watcher.handleCustomerReceivedData({
    doc_id: key, idempotency_key: key,
    customer_received_at: new Date().toISOString(),
  }, null);
  assert.equal(out.outcome, 'skipped');
  assert.equal(dbq(
    `SELECT COALESCE(customer_received_at,'') FROM order_requests WHERE id=${r.json.id};`),
  '');
  const detail = await api(`/api/customer-app/orders/${r.json.id}`);
  assert.equal(detail.json.customer_received_at, null);
});

test('firestore.rules: only customer_received_at client write on status doc', () => {
  const rules = fs.readFileSync(path.join(REPO_ROOT, 'server', 'firestore.rules'), 'utf8');
  assert.match(rules, /customer_order_status/);
  assert.match(rules, /hasOnly\(\['customer_received_at'\]\)/);
  assert.match(rules, /\['dispatched', 'on_the_way', 'delivered', 'collected'\]/);
  assert.match(rules, /customer_received_at is timestamp/);
  assert.match(rules, /allow create, delete: if false;/);
});
