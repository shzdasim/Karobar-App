// City Pharmacy customer app Phase 2 Firebase relay (2026-12-16):
// real FirebaseRelayAdapter + watcher + status writeback against a
// MOCK Firestore (no live Firebase, no shop credentials), scratch
// SQLite for order import, connect-info endpoint gating, and the
// firestore.rules contract. CUSTOMER_APP_RELAY=file pins the spawned
// server to the file relay so auto mode can never touch a configured
// shop project from a test run.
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
const SERVER_PORT = 3951;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-relay-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.CUSTOMER_APP_RELAY_DIR = path.join(scratchDir, 'relay');
process.env.CUSTOMER_APP_RELAY = 'file';
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
delete process.env.CUSTOMER_APP_FIREBASE_KEY_PATH;

let server; let agent; let adminToken; let plainToken;
let relayMod; let watcher; let statusSvc; let publisher; let ordersSvc; let pool;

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

// ---- Mock Firestore -------------------------------------------------------
// Just the surface the adapter uses: collection().doc().set/get,
// collection().where().get()/onSnapshot(), collection().get(), batch().
// `ops` records commit/set order so tests can prove manifest-last.
class MockFirestore {
  constructor() {
    this.store = new Map(); // collection -> Map(id -> data)
    this.ops = [];
    this.listeners = [];
  }
  col(name) {
    if (!this.store.has(name)) this.store.set(name, new Map());
    return this.store.get(name);
  }
  docData(collection, id) {
    return this.col(collection).get(id) || null;
  }
  seed(collection, id, data) {
    this.col(collection).set(id, structuredClone(data));
  }
  collection(name) {
    const self = this;
    const snapOf = (entries) => ({
      forEach: (fn) => entries.forEach(([id, data]) => fn({
        id, exists: true, data: () => structuredClone(data),
        ref: self.collection(name).doc(id),
      })),
      docs: entries.map(([id, data]) => ({
        id, exists: true, data: () => structuredClone(data),
        ref: self.collection(name).doc(id),
      })),
    });
    return {
      doc(id) {
        return {
          id,
          async set(data, opts = {}) {
            self.ops.push(`set:${name}/${id}`);
            const prev = opts.merge ? (self.col(name).get(id) || {}) : {};
            self.col(name).set(id, { ...prev, ...structuredClone(data) });
          },
          async get() {
            const data = self.col(name).get(id);
            return {
              id, exists: data !== undefined,
              data: () => (data === undefined ? undefined : structuredClone(data)),
              ref: self.collection(name).doc(id),
            };
          },
        };
      },
      async get() {
        return snapOf([...self.col(name).entries()]);
      },
      where(field, op, value) {
        assert.ok(op === '==' || op === '!=' || op === '>=');
        const ms = (v) => (v instanceof Date ? v.getTime()
          : v && typeof v === 'object' && v.seconds !== undefined
            ? v.seconds * 1000 : Date.parse(String(v)));
        const matching = () => [...self.col(name).entries()]
          .filter(([, d]) => (op === '!=' ? d[field] != null && d[field] !== value
            : op === '>=' ? d[field] != null && ms(d[field]) >= ms(value)
              : d[field] === value));
        return {
          async get() { return snapOf(matching()); },
          onSnapshot(onNext, onError) {
            const listener = { collection: name, field, value, onNext, onError };
            self.listeners.push(listener);
            // Initial snapshot: existing matches arrive as 'added'.
            const changes = matching().map(([id, data]) => ({
              type: 'added',
              doc: {
                id, exists: true, data: () => structuredClone(data),
                ref: self.collection(name).doc(id),
              },
            }));
            queueMicrotask(() => onNext({ docChanges: () => changes }));
            return () => {
              self.listeners = self.listeners.filter((l) => l !== listener);
            };
          },
        };
      },
    };
  }
  batch() {
    const self = this;
    const pending = [];
    return {
      set(ref, data) { pending.push(['set', ref, data]); },
      delete(ref) { pending.push(['delete', ref]); },
      async commit() {
        for (const [kind, ref, data] of pending) {
          // ref.id only: recover collection from the op label we stored.
          self.ops.push(`batch-${kind}:${ref.id}`);
          for (const [, docs] of self.store) {
            if (kind === 'delete' && docs.has(ref.id)) docs.delete(ref.id);
          }
          if (kind === 'set') {
            // Chunk docs are the only batched sets in the adapter.
            self.col('customer_catalogue_chunks')
              .set(ref.id, structuredClone(data));
          }
        }
      },
    };
  }
}

function orderDoc(overrides = {}) {
  return {
    doc_id: 'doc-1',
    v: 1,
    uid: 'anon-uid-1',
    relay_status: 'pending',
    idempotency_key: 'uuid-relay-0001',
    customer: { name: 'Relay Patient', phone: '0300 1234567', address: 'House 1, Street 2', area: 'Johar Town' },
    fulfilment: 'delivery',
    payment_method: 'cod',
    lines: [{ product_id: 1, sell_kind: 'unit', qty: 1, price_seen: 500 }],
    prescription_refs: [],
    note: null,
    catalogue_version_seen: 'cat-test',
    created_at: '2026-12-16T07:00:00.000Z',
    ...overrides,
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  // All medicines list (Malik policy): OTC + controlled + Rx + narcotic.
  dbq(`
    INSERT INTO categories (id, name) VALUES (1, 'General');
    INSERT INTO brands (id, name) VALUES (1, 'BrandA');
    INSERT INTO products
      (id, product_code, name, image, formulation, pack_size, quantity,
       unit_sale_price, pack_sale_price, unit_purchase_price,
       whole_sale_pack_price, narcotic, drug_schedule, category_id,
       brand_id, supplier_id, rack, barcode)
    VALUES
      (1,'R1','OTC Relay Med',NULL,NULL,1,50,500,NULL,300,400,'no','otc',1,1,NULL,'A1','RB1'),
      (2,'R2','Controlled Relay Med',NULL,NULL,1,50,600,NULL,300,400,'no','schedule_b',1,1,NULL,'A2','RB2'),
      (3,'R3','Rx Relay Med',NULL,NULL,1,50,700,NULL,300,400,'no','schedule_h',1,1,NULL,'A3','RB3'),
      (4,'R4','Narcotic Relay Med',NULL,NULL,1,50,800,NULL,300,400,'yes','narcotic',1,1,NULL,'A4','RB4');
    UPDATE customer_app_settings SET ordering_enabled = 1 WHERE id = 1;
  `);
  // relay_uid column arrived with the Phase 2 migration.
  assert.match(dbq("SELECT sql FROM sqlite_master WHERE name='order_requests';"),
    /relay_uid/);

  relayMod = require('../src/services/customerAppRelay.js');
  watcher = require('../src/services/customerAppWatcher.js');
  statusSvc = require('../src/services/customerAppStatus.js');
  publisher = require('../src/services/customerAppPublisher.js');
  ordersSvc = require('../src/services/customerAppOrders.js');
  pool = require('../src/db.js').pool;

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await api(null, '/api/login', {
    method: 'POST', body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;
  const bcrypt = (await import('bcryptjs')).default;
  dbq(`INSERT INTO users (name, email, password, status)
       VALUES ('Plain User', 'plain@example.com', '${bcrypt.hashSync('password', 10)}', 'active');`);
  const plain = await api(null, '/api/login', {
    method: 'POST', body: { email: 'plain@example.com', password: 'password' },
  });
  plainToken = plain.json.token;
});

after(async () => {
  try { watcher?.stopCustomerAppWatcher(); } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('relay mode: explicit env wins, file is the safe fallback', () => {
  assert.equal(relayMod.resolveRelayMode({ CUSTOMER_APP_RELAY: 'firebase' }), 'firebase');
  assert.equal(relayMod.resolveRelayMode({ CUSTOMER_APP_RELAY: 'file' }), 'file');
  assert.equal(relayMod.resolveRelayMode({ CUSTOMER_APP_RELAY: 'off' }), 'file');
  // Unset = auto (firebase iff shop Firebase configured); either is
  // valid here depending on the machine, but never anything else.
  assert.ok(['firebase', 'file'].includes(relayMod.resolveRelayMode({})));
  // Explicit missing key file refuses loudly, never falls back.
  const adapter = new relayMod.FirebaseRelayAdapter({
    keyPath: path.join(scratchDir, 'no-such-key.json'),
  });
  assert.equal(adapter.configured, false);
  return assert.rejects(adapter.readOrderQueue(), /live relay not configured/);
});

test('publish: batched chunks, manifest last, stale chunks cleaned, all medicines listed', async () => {
  const mock = new MockFirestore();
  mock.seed('customer_catalogue_chunks', 'chunk-000', { stale: true });
  mock.seed('customer_catalogue_chunks', 'chunk-005', { stale: true });
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });

  const { manifest } = await publisher.publishCatalogue(pool, relay, {});
  assert.equal(manifest.product_count, 4);
  assert.equal(manifest.chunk_count, 1);

  // Order proof: chunk batch commits before the manifest set, stale
  // delete after it.
  const chunkIdx = mock.ops.indexOf('batch-set:chunk-000');
  const manifestIdx = mock.ops.indexOf('set:customer_catalogue_manifest/current');
  const deleteIdx = mock.ops.indexOf('batch-delete:chunk-005');
  assert.ok(chunkIdx >= 0 && manifestIdx > chunkIdx, mock.ops.join(','));
  assert.ok(deleteIdx > manifestIdx, mock.ops.join(','));
  assert.equal(mock.docData('customer_catalogue_chunks', 'chunk-005'), null);

  const manifestDoc = mock.docData('customer_catalogue_manifest', 'current');
  assert.equal(manifestDoc.version, manifest.version);
  assert.equal(manifestDoc.profile.catalogue_version, manifest.version);
  assert.equal(manifestDoc.profile.ordering_enabled, true);

  const chunk = mock.docData('customer_catalogue_chunks', 'chunk-000');
  assert.equal(chunk.products.length, 4, 'OTC+controlled+Rx+narcotic all listed');
  const byName = Object.fromEntries(chunk.products.map((p) => [p.name, p]));
  assert.equal(byName['Narcotic Relay Med'].requires_prescription, true,
    'only narcotic requires prescription');
  assert.equal(byName['Controlled Relay Med'].requires_prescription, false);
  assert.equal(byName['Rx Relay Med'].requires_prescription, false);
  assert.equal(byName['OTC Relay Med'].requires_prescription, false);
  assert.deepEqual(publisher.scanSnapshot(chunk), [], 'no banned fields reach Firebase');
});

test('watcher import: pending order lands on desk, status + stamp written, replay idempotent', async () => {
  const mock = new MockFirestore();
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });
  const data = orderDoc();
  const { doc_id, ...body } = data;
  mock.seed('customer_orders', doc_id, body);

  const outcome = await watcher.handleOrderData(data, relay);
  assert.equal(outcome.outcome, 'imported');
  assert.match(outcome.reference, /^CP-\d{4}-\d{4}$/);

  const stamped = mock.docData('customer_orders', 'doc-1');
  assert.equal(stamped.relay_status, 'imported');
  assert.equal(stamped.reference, outcome.reference);

  const status = mock.docData('customer_order_status', 'uuid-relay-0001');
  assert.equal(status.uid, 'anon-uid-1');
  assert.equal(status.status, 'received');
  assert.equal(status.reference, outcome.reference);
  assert.equal(status.confirmed_total, 650); // 500 + 150 delivery
  assert.equal(status.lines[0].product_name, 'OTC Relay Med');

  const row = dbq(`SELECT reference || '|' || relay_uid || '|' || status
                   FROM order_requests WHERE idempotency_key = 'uuid-relay-0001';`);
  assert.equal(row, `${outcome.reference}|anon-uid-1|received`);

  // Replay (doc redelivered as pending): same order, no duplicate.
  const replay = await watcher.handleOrderData(data, relay);
  assert.equal(replay.outcome, 'imported');
  assert.equal(replay.already_submitted, true);
  assert.equal(replay.reference, outcome.reference);
  assert.equal(dbq(`SELECT COUNT(*) FROM order_requests
                    WHERE idempotency_key = 'uuid-relay-0001';`), '1');

  // Queue read only returns pending docs.
  mock.seed('customer_orders', 'doc-2', { ...body, relay_status: 'pending', idempotency_key: 'uuid-relay-0002' });
  const queue = await relay.readOrderQueue();
  assert.deepEqual(queue.map((d) => d.doc_id), ['doc-2']);
});

test('watcher: Android nested-payload doc imports (uid + payload shape)', async () => {
  const mock = new MockFirestore();
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });
  const flat = orderDoc({ doc_id: 'doc-nested', idempotency_key: 'uuid-relay-nested' });
  const { doc_id, uid, relay_status, ...order } = flat;
  // Exact Android CityPharmacyRepository.submitOrder shape.
  const data = { doc_id, uid, relay_status, payload: order };
  mock.seed('customer_orders', doc_id, { uid, relay_status, payload: order });
  const outcome = await watcher.handleOrderData(data, relay);
  assert.equal(outcome.outcome, 'imported');
  const status = mock.docData('customer_order_status', 'uuid-relay-nested');
  assert.equal(status.uid, 'anon-uid-1');
  assert.equal(status.status, 'received');
});

test('watcher: narcotic without prescription imports HELD, status says so', async () => {
  const mock = new MockFirestore();
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });
  const data = orderDoc({
    doc_id: 'doc-narc',
    idempotency_key: 'uuid-relay-narc',
    lines: [{ product_id: 4, sell_kind: 'unit', qty: 1, price_seen: 800 }],
  });
  const { doc_id, ...body } = data;
  mock.seed('customer_orders', doc_id, body);
  const outcome = await watcher.handleOrderData(data, relay);
  assert.equal(outcome.outcome, 'imported');
  const status = mock.docData('customer_order_status', 'uuid-relay-narc');
  assert.equal(status.prescription_hold, true);
  assert.match(status.prescription_hold_reason, /narcotic/i);
  assert.equal(status.lines[0].requires_prescription, true);
});

test('watcher: invalid order stamped failed with customer-readable error; ordering-off holds pending', async () => {
  const mock = new MockFirestore();
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });
  const bad = orderDoc({
    doc_id: 'doc-bad',
    idempotency_key: 'uuid-relay-bad1',
    customer: { name: 'Bad Phone', phone: '123', address: 'x', area: null },
  });
  const { doc_id, ...body } = bad;
  mock.seed('customer_orders', doc_id, body);
  const outcome = await watcher.handleOrderData(bad, relay);
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.code, 'phone_invalid');
  assert.equal(mock.docData('customer_orders', 'doc-bad').relay_status, 'failed');
  const status = mock.docData('customer_order_status', 'uuid-relay-bad1');
  assert.equal(status.status, 'failed');
  assert.equal(status.error_code, 'phone_invalid');
  assert.equal(status.uid, 'anon-uid-1');

  // Kill switch: held pending, never failed, no status doc.
  const held = orderDoc({ doc_id: 'doc-held', idempotency_key: 'uuid-relay-held' });
  const heldOutcome = await watcher.handleOrderData(held, relay, {
    getSettings: async () => ({ ordering_enabled: 0 }),
  });
  assert.deepEqual(heldOutcome, { outcome: 'held', reason: 'ordering_disabled' });
  assert.equal(mock.docData('customer_order_status', 'uuid-relay-held'), null);
  // Held orders must be VISIBLE in watcher health (desk/settings
  // banners) — never a silent pending pile (2026-12-18).
  const health = watcher.getWatcherHealth();
  assert.equal(health.held_reasons['doc-held'], 'ordering_disabled');
  assert.ok(health.held_count >= 1);
  assert.match(health.last_error, /phone_invalid/);
  watcher.stopCustomerAppWatcher(); // clears the retry timer
});

test('status writeback: desk transition updates doc, relay failure never throws', async () => {
  const mock = new MockFirestore();
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });
  const id = Number(dbq(`SELECT id FROM order_requests
                         WHERE idempotency_key = 'uuid-relay-0001';`));
  dbq(`UPDATE order_requests SET status = 'accepted', accepted_at = CURRENT_TIMESTAMP WHERE id = ${id};`);
  const loaded = await ordersSvc.loadCustomerOrder(pool, id);
  const res = await statusSvc.syncOrderStatus(loaded, { relay });
  assert.equal(res.ok, true);
  const status = mock.docData('customer_order_status', 'uuid-relay-0001');
  assert.equal(status.status, 'accepted');
  assert.equal(status.uid, 'anon-uid-1', 'uid preserved for read-own rules');
  assert.ok(status.accepted_at);

  const broken = { writeOrderStatus: async () => { throw new Error('firebase down'); } };
  const failed = await statusSvc.syncOrderStatus(loaded, { relay: broken });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /firebase down/);

  // File-relay mode without injection is a no-op (Phase 1 behaviour).
  const skipped = await statusSvc.syncOrderStatus(loaded);
  assert.deepEqual(skipped, { ok: false, skipped: 'file-relay' });
});

test('watcher start: onSnapshot pending docs import sequentially', async () => {
  const mock = new MockFirestore();
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });
  const data = orderDoc({
    doc_id: 'doc-live', idempotency_key: 'uuid-relay-live',
    customer: { name: 'Live Patient', phone: '0321 7654321', address: 'House 9', area: null },
  });
  const { doc_id, ...body } = data;
  mock.seed('customer_orders', doc_id, body);
  assert.equal(await watcher.startCustomerAppWatcher({ relay }), true);
  assert.equal(watcher.isWatcherStarted(), true);
  await waitFor(
    () => mock.docData('customer_orders', 'doc-live')?.relay_status === 'imported',
    'live watcher import');
  assert.equal(
    mock.docData('customer_order_status', 'uuid-relay-live').status, 'received');
  watcher.stopCustomerAppWatcher();
  assert.equal(watcher.isWatcherStarted(), false);
});

test('watcher ensure: config-after-boot starts watcher and drains stuck pending order; concurrent ensure = one listener', async () => {
  watcher.stopCustomerAppWatcher();
  const mock = new MockFirestore();
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });
  const data = orderDoc({
    doc_id: 'doc-stuck', idempotency_key: 'uuid-relay-stuck',
    customer: { name: 'Stuck Patient', phone: '0321 1112223', address: 'House 1', area: null },
  });
  const { doc_id, ...body } = data;
  mock.seed('customer_orders', doc_id, body);
  // Boot happened with no config (watcher down, order pending).
  assert.equal(watcher.isWatcherStarted(), false);
  const results = await Promise.all([
    watcher.ensureCustomerAppWatcher({ relay }, 'config-saved'),
    watcher.ensureCustomerAppWatcher({ relay }, 'ordering-enabled'),
    watcher.ensureCustomerAppWatcher({ relay }, 'supervisor'),
  ]);
  assert.deepEqual(results, [true, true, true]);
  assert.equal(mock.listeners.length, 4,
    'orders + feedback + received + prescription-reupload listeners, no doubles');
  await waitFor(
    () => mock.docData('customer_orders', 'doc-stuck')?.relay_status === 'imported',
    'stuck order drained on ensure');
  assert.equal(watcher.getWatcherHealth().last_start_reason, 'config-saved');
  watcher.stopCustomerAppWatcher();
});

test('watcher restart: manual restart imports pending; ordering-off hold releases when ordering opens', async () => {
  const mock = new MockFirestore();
  const relay = new relayMod.FirebaseRelayAdapter({ db: mock });
  const data = orderDoc({
    doc_id: 'doc-restart', idempotency_key: 'uuid-relay-restart',
    customer: { name: 'Restart Patient', phone: '0321 4445556', address: 'House 2', area: null },
  });
  const { doc_id, ...body } = data;
  mock.seed('customer_orders', doc_id, body);
  // Ordering OFF: watcher runs, order held pending (not failed).
  dbq('UPDATE customer_app_settings SET ordering_enabled = 0 WHERE id = 1;');
  try {
    assert.equal(await watcher.restartCustomerAppWatcher({ relay }), true);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(mock.docData('customer_orders', 'doc-restart').relay_status, 'pending');
    assert.ok(watcher.getWatcherHealth().held_count >= 1);
    // Ordering ON + ensure (settings-save trigger): held order imports.
    dbq('UPDATE customer_app_settings SET ordering_enabled = 1 WHERE id = 1;');
    watcher.stopCustomerAppWatcher();
    assert.equal(
      await watcher.ensureCustomerAppWatcher({ relay }, 'ordering-enabled'), true);
    await waitFor(
      () => mock.docData('customer_orders', 'doc-restart')?.relay_status === 'imported',
      'held order imports after ordering on');
  } finally {
    dbq('UPDATE customer_app_settings SET ordering_enabled = 1 WHERE id = 1;');
    watcher.stopCustomerAppWatcher();
  }
});

test('watcher restart endpoint: permission-gated, returns status shape', async () => {
  assert.equal(
    (await api(plainToken, '/api/customer-app/watcher/restart', { method: 'POST' })).status,
    403);
  const r = await api(adminToken, '/api/customer-app/watcher/restart', { method: 'POST' });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.relay_mode, 'file'); // pinned test server: no config
  assert.equal(r.json.watcher_state, 'no_config');
  assert.equal(r.json.watcher_running, false);
  assert.ok(r.json.watcher_health);
});

test('connect-info: permission-gated, public config only, no secrets', async () => {
  assert.equal((await api(null, '/api/customer-app/connect-info')).status, 401);
  assert.equal((await api(plainToken, '/api/customer-app/connect-info')).status, 403);
  const r = await api(adminToken, '/api/customer-app/connect-info');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.relay_mode, 'file'); // pinned for the test server
  assert.deepEqual(r.json.collections, {
    manifest: 'customer_catalogue_manifest',
    chunks: 'customer_catalogue_chunks',
    orders: 'customer_orders',
    status: 'customer_order_status',
    feedback: 'customer_feedback',
    prescriptionReuploads: 'customer_prescription_reuploads',
  });
  assert.equal(r.json.manifest_doc_id, 'current');
  assert.equal(r.json.auth, 'anonymous');
  assert.ok('web_config' in r.json && 'shop' in r.json);
  assert.doesNotMatch(r.text, /private_key|client_email|service_account/i);
  assert.match(r.json.firestore_rules, /customer_orders/);
});

test('firestore.rules: catalogue read, registered phone-verified orders, profile own, status read-own + received stamp only, rest denied', () => {
  const rules = fs.readFileSync(path.join(REPO_ROOT, 'server', 'firestore.rules'), 'utf8');
  assert.match(rules, /rules_version = '2'/);
  assert.match(rules, /MERGE/); // never replace the Booker rules
  assert.match(rules, /match \/customer_catalogue_manifest\/\{docId\} \{\s+allow read: if signedIn\(\);\s+allow write: if false;/);
  assert.match(rules, /match \/customer_catalogue_chunks\/\{docId\} \{\s+allow read: if signedIn\(\);\s+allow write: if false;/);
  assert.match(rules, /match \/customer_orders\/\{orderId\}/);
  assert.match(rules, /request\.resource\.data\.uid == request\.auth\.uid/);
  assert.match(rules, /request\.resource\.data\.relay_status == 'pending'/);
  assert.match(rules, /allow update, delete: if false;/);
  // Registered accounts: orders need a verified phone matching the
  // payload — WhatsApp OTP wa_phone claim OR legacy phone_number.
  assert.match(rules, /allow create: if anyPhoneVerified\(\)/);
  assert.match(rules, /verifiedPhoneIs\(request\.resource\.data\.payload\.customer\.phone\)/);
  assert.match(rules, /match \/customer_otp_requests\/\{requestId\}/);
  assert.match(rules, /match \/customer_otp_secrets\/\{requestId\} \{\s+allow read, write: if false;/);
  assert.match(rules, /payload\.idempotency_key == orderId/);
  assert.match(rules, /match \/customer_profiles\/\{uid\}/);
  // Status: read-own; the ONE client write is customer_received_at
  // (server timestamp, exactly that field) at dispatched/delivered/
  // collected, only if not already stamped. Create/delete denied.
  assert.match(rules, /match \/customer_order_status\/\{statusId\} \{\s+allow read: if signedIn\(\)\s+&& resource\.data\.uid == request\.auth\.uid;/);
  assert.match(rules, /hasOnly\(\['customer_received_at'\]\)/);
  assert.match(rules, /\['dispatched', 'on_the_way', 'delivered', 'collected'\]/);
  assert.match(rules, /customer_received_at is timestamp/);
  assert.match(rules, /match \/\{document=\*\*\} \{\s+allow read, write: if false;/);
});
