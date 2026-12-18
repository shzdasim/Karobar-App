// City Pharmacy customer app Phase 1 Slice B (2026-12-15): whitelist
// catalogue publisher, classification, availability (expired batches +
// safety buffer), banned-field contract scan, file-relay publish,
// publish log/settings/audit, and the publish endpoints. Scratch SQLite
// only; no live Firebase (the Firebase adapter must refuse loudly).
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
const SERVER_PORT = 3941;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-pub-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const RELAY_DIR = path.join(scratchDir, 'relay');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.CUSTOMER_APP_RELAY_DIR = RELAY_DIR;
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;
delete process.env.CUSTOMER_APP_FIREBASE_KEY_PATH;
process.env.CUSTOMER_APP_RELAY = 'file'; // pin file relay: auto mode would use a configured shop Firebase

let server; let agent; let adminToken; let plainToken;
let publisher; let relayMod; let settingsSvc; let pool;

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
function snapshotRows(snapshot) {
  return snapshot.chunks.flatMap((c) => c.products);
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  // Seed catalogue fixtures (explicit ids; see test expectations).
  dbq(`
    INSERT INTO categories (id, name) VALUES (1, 'General'), (2, 'SensitiveCat');
    INSERT INTO brands (id, name) VALUES (1, 'BrandA');
    INSERT INTO products
      (id, product_code, name, image, formulation, pack_size, quantity,
       unit_sale_price, pack_sale_price, unit_purchase_price,
       whole_sale_pack_price, narcotic, drug_schedule, category_id,
       brand_id, supplier_id, rack, barcode)
    VALUES
      (1,'P1','OTC Available','https://cdn.example.com/p1.jpg','500mg',10,50,10,90,6,70,'no','otc',1,1,NULL,'A1','BC1'),
      (2,'P2','OTC Empty',NULL,NULL,1,0,25,NULL,10,NULL,'no','otc',1,1,NULL,'A2','BC2'),
      (3,'P3','Expired Only',NULL,NULL,1,10,25,NULL,10,NULL,'no','otc',1,1,NULL,'A3','BC3'),
      (4,'P4','Rx Schedule H',NULL,'250mg',1,20,100,NULL,60,NULL,'no','schedule_h',1,1,NULL,'A4','BC4'),
      (5,'P5','Rx Schedule G',NULL,NULL,1,20,80,NULL,40,NULL,'no','schedule_g',1,1,NULL,'A5','BC5'),
      (6,'P6','Unknown Schedule',NULL,NULL,1,20,80,NULL,40,NULL,'no','schedule_q',1,1,NULL,'A6','BC6'),
      (7,'P7','Narcotic Flag',NULL,NULL,1,20,80,NULL,40,NULL,'yes','otc',1,1,NULL,'A7','BC7'),
      (8,'P8','Schedule Narcotic',NULL,NULL,1,20,80,NULL,40,NULL,'no','narcotic',1,1,NULL,'A8','BC8'),
      (9,'P9','No Price',NULL,NULL,1,20,NULL,NULL,40,NULL,'no','otc',1,1,NULL,'A9','BC9'),
      (10,'P10','Sensitive Category Item',NULL,NULL,1,20,30,NULL,10,NULL,'no','otc',2,1,NULL,'B1','BC10'),
      (11,'P11','Low Stock Relative Image','products/p11.jpg',NULL,1,3,15,NULL,5,NULL,'no','otc',1,1,NULL,'B2','BC11'),
      (12,'P12','Partly Expired',NULL,NULL,1,10,15,NULL,5,NULL,'no','otc',1,1,NULL,'B3','BC12'),
      (13,'P13','Controlled Schedule B',NULL,NULL,1,20,70,NULL,35,NULL,'no','schedule_b',1,1,NULL,'B4','BC13'),
      (14,'P14','Controlled Schedule X',NULL,NULL,1,20,70,NULL,35,NULL,'no','schedule_x',2,1,NULL,'B5','BC14');
    INSERT INTO batches (product_id, batch_number, expiry_date, quantity) VALUES
      (3, 'EXP1', '2020-01-01', 10),
      (12, 'EXP2', '2020-06-01', 8),
      (1, 'OK1', '2099-01-01', 50);
    UPDATE customer_app_settings SET excluded_category_ids = '[2]',
      rx_listed = 0, strict_rx_pickup_only = 1 WHERE id = 1;
    UPDATE settings SET store_name = 'City Pharmacy', phone_number = '0300-1234567',
      address = 'Main Road', license_number = 'LIC-123' WHERE id = 1;
  `);

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(
    `http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');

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

  publisher = require('../src/services/customerAppPublisher.js');
  relayMod = require('../src/services/customerAppRelay.js');
  settingsSvc = require('../src/services/customerAppSettings.js');
  ({ pool } = require('../src/db.js'));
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

test('classification: narcotic / controlled / rx / otc; Rx gate is narcotics only', () => {
  const c = publisher.classifyProduct;
  assert.equal(c({ narcotic: 'yes', drug_schedule: 'otc' }), 'narcotic');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'narcotic' }), 'narcotic');
  assert.equal(c({ narcotic: 'yes', drug_schedule: 'schedule_h' }), 'narcotic');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'controlled' }), 'controlled');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'schedule_x' }), 'controlled');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'schedule_b' }), 'controlled');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'schedule_d' }), 'controlled');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'Schedule H' }), 'rx');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'schedule_g' }), 'rx');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'something_new' }), 'rx');
  assert.equal(c({ narcotic: 'no', drug_schedule: 'otc' }), 'otc');
  assert.equal(c({ narcotic: 'no', drug_schedule: '' }), 'otc');
  assert.equal(c({ narcotic: null, drug_schedule: null }), 'otc');
  // requires_prescription ONLY for narcotics.
  assert.equal(publisher.requiresPrescription({ narcotic: 'yes', drug_schedule: 'otc' }), true);
  assert.equal(publisher.requiresPrescription({ narcotic: 'no', drug_schedule: 'narcotic' }), true);
  for (const sched of ['controlled', 'schedule_x', 'schedule_b', 'schedule_d',
    'schedule_h', 'schedule_g', 'something_new', 'otc', '']) {
    assert.equal(publisher.requiresPrescription({ narcotic: 'no', drug_schedule: sched }),
      false, `${sched} must not require a prescription`);
    assert.equal(publisher.isNarcotic({ narcotic: 'no', drug_schedule: sched }), false);
  }
});

test('snapshot scope, availability, image and whitelist shape', async () => {
  const settings = await settingsSvc.getSettings();
  const snapshot = await publisher.buildSnapshot(pool, settings);
  const rows = snapshotRows(snapshot);
  const ids = rows.map((r) => r.id);
  // ALL medicines list (Malik policy 2026-12-16): narcotics 7,8, Rx
  // 4,5,6, controlled 13,14 and sensitive-category 10,14 are IN even
  // though the DB row still carries legacy rx_listed=0 /
  // excluded_category_ids=[2]. Only 9 (no price, hide_no_price) is out.
  assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14]);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(byId[1].availability, 'available');
  assert.equal(byId[2].availability, 'not_available', 'zero stock');
  assert.equal(byId[3].availability, 'not_available',
    'stock is entirely in an expired batch');
  assert.equal(byId[12].availability, 'available',
    'sellable = 10 - 8 expired = 2 > buffer 0');
  assert.equal(byId[7].requires_prescription, true, 'narcotic flag');
  assert.equal(byId[8].requires_prescription, true, 'schedule narcotic');
  for (const id of [1, 4, 5, 6, 10, 13, 14]) {
    assert.equal(byId[id].requires_prescription, false,
      `product ${id} (non-narcotic) must not require a prescription`);
  }
  assert.equal(byId[1].image_url, 'https://cdn.example.com/p1.jpg');
  assert.equal(byId[2].image_url, null, 'no image -> null placeholder');
  assert.equal(byId[11].image_url, null,
    'relative storage path is not a customer-reachable URL -> null');
  assert.equal(byId[1].price, 10);
  assert.deepEqual(byId[1].sell_options, [
    { kind: 'unit', label: '1 unit', price: 10 },
    { kind: 'pack', label: 'Full pack (10 units)', price: 90 },
  ]);
  assert.equal(byId[1].pack_label, 'Pack of 10');
  assert.equal(byId[1].brand, 'BrandA');
  assert.equal(byId[1].category, 'General');
  assert.ok(!('mrp' in byId[1]), 'no bare mrp key');
  // MRP = our sale price (Malik 2026-12-18): pack + unit both listed.
  assert.equal(byId[1].mrp_unit_price, 10);
  assert.equal(byId[1].mrp_pack_price, 90);
  assert.equal(byId[1].pack_units, 10);
  // Whitelist: exactly the allowed keys, nothing else.
  assert.deepEqual(Object.keys(byId[1]).sort(), [
    'availability', 'brand', 'category', 'formulation', 'id', 'image_url',
    'mrp_pack_price', 'mrp_unit_price', 'name', 'pack_label', 'pack_units',
    'price', 'price_unit_label', 'requires_prescription', 'sell_options',
  ]);
  // Deals array rides profile + manifest (empty when none built).
  assert.deepEqual(snapshot.profile.deals, []);
  assert.deepEqual(snapshot.manifest.deals, []);
  // Profile + manifest.
  assert.equal(snapshot.profile.name, 'City Pharmacy');
  assert.equal(snapshot.profile.license_number, 'LIC-123');
  assert.equal(snapshot.profile.ordering_enabled, false,
    'ordering defaults OFF and the profile says so');
  assert.deepEqual(snapshot.profile.payment_methods, ['cod', 'pay_at_pickup']);
  assert.equal(snapshot.profile.delivery_fee, 150);
  assert.equal(snapshot.manifest.product_count, 13);
  assert.equal(snapshot.manifest.chunk_count, 1);
  assert.deepEqual(snapshot.categories, ['General', 'SensitiveCat']);
  assert.deepEqual(snapshot.brands, ['BrandA']);
});

test('banned-field scan: 0 hits on the real snapshot, catches poison', async () => {
  const settings = await settingsSvc.getSettings();
  const snapshot = await publisher.buildSnapshot(pool, settings);
  assert.deepEqual(publisher.scanSnapshot(snapshot), [],
    'full snapshot JSON must contain zero banned keys');
  assert.deepEqual(
    publisher.scanSnapshot(JSON.parse(JSON.stringify(snapshot))), []);
  const poisoned = {
    products: [{ id: 1, quantity: 5, wholeSalePackPrice: 70,
      nested: { batch_number: 'X', expiryDate: '2030-01-01' },
      available_units: 3, drug_schedule: 'otc', supplier_id: 9 }],
  };
  const keys = publisher.scanSnapshot(poisoned).map((h) => h.key).sort();
  assert.deepEqual(keys, [
    'available_units', 'batch_number', 'drug_schedule', 'expiryDate',
    'quantity', 'supplier_id', 'wholeSalePackPrice',
  ]);
});

test('safety buffer, include_not_available; legacy exclusion settings ignored', async () => {
  const base = await settingsSvc.getSettings();
  const buffered = await publisher.buildSnapshot(
    pool, { ...base, safety_buffer: 3 });
  const byId = Object.fromEntries(snapshotRows(buffered).map((r) => [r.id, r]));
  assert.equal(byId[11].availability, 'not_available', 'sellable 3 > buffer 3 is false');
  assert.equal(byId[12].availability, 'not_available', 'sellable 2 <= buffer 3');
  assert.equal(byId[1].availability, 'available');

  const availOnly = await publisher.buildSnapshot(
    pool, { ...base, include_not_available: 0 });
  assert.deepEqual(snapshotRows(availOnly).map((r) => r.id),
    [1, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14]);

  // Legacy exclusion values passed by a stale caller change nothing.
  const legacy = await publisher.buildSnapshot(pool, {
    ...base, rx_listed: 0, strict_rx_pickup_only: 1,
    excluded_category_ids: [1, 2],
  });
  assert.deepEqual(snapshotRows(legacy).map((r) => r.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14],
    'rx_listed / excluded categories can no longer hide any medicine');

  const showNoPrice = await publisher.buildSnapshot(
    pool, { ...base, hide_no_price: 0 });
  assert.ok(snapshotRows(showNoPrice).some((r) => r.id === 9),
    'hide_no_price off lists the no-price product');
});

test('chunking: 200 per chunk, manifest counts, chunk byte cap', async () => {
  const values = [];
  for (let i = 0; i < 250; i += 1) {
    const id = 1000 + i;
    values.push(`(${id},'F${id}','Filler ${id}',1,10,5,'no','otc',1,1,'BCF${id}')`);
  }
  dbq(`INSERT INTO products
         (id, product_code, name, pack_size, quantity, unit_sale_price,
          narcotic, drug_schedule, category_id, brand_id, barcode)
       VALUES ${values.join(',')};`);
  const settings = await settingsSvc.getSettings();
  const snapshot = await publisher.buildSnapshot(pool, settings);
  assert.equal(snapshot.manifest.product_count, 263);
  assert.equal(snapshot.manifest.chunk_count, 2);
  assert.equal(snapshot.chunks[0].products.length, 200);
  assert.equal(snapshot.chunks[1].products.length, 63);
  for (const chunk of snapshot.chunks) {
    assert.ok(Buffer.byteLength(JSON.stringify(chunk), 'utf8')
      < publisher.MAX_CHUNK_BYTES, 'chunk well under 1 MiB');
  }
  assert.deepEqual(publisher.scanSnapshot(snapshot), []);
  dbq('DELETE FROM products WHERE id >= 1000;');
});

test('publish: file relay written, log + settings + audit updated', async () => {
  const relay = new relayMod.FileRelayAdapter({ dir: RELAY_DIR });
  const { manifest } = await publisher.publishCatalogue(pool, relay, { userId: 1 });
  assert.equal(manifest.product_count, 13);
  const onDiskManifest = JSON.parse(
    fs.readFileSync(path.join(RELAY_DIR, 'manifest.json'), 'utf8'));
  assert.equal(onDiskManifest.version, manifest.version);
  const chunk0 = JSON.parse(
    fs.readFileSync(path.join(RELAY_DIR, 'chunk-000.json'), 'utf8'));
  assert.equal(chunk0.products.length, 13);
  assert.deepEqual(publisher.scanSnapshot(chunk0), []);
  const profile = JSON.parse(
    fs.readFileSync(path.join(RELAY_DIR, 'profile.json'), 'utf8'));
  assert.equal(profile.catalogue_version, manifest.version);

  const log = dbq(`SELECT result || '|' || product_count || '|' || chunk_count
                     FROM customer_app_publish_log ORDER BY id DESC LIMIT 1;`);
  assert.equal(log, 'success|13|1');
  const settings = await settingsSvc.getSettings();
  assert.equal(settings.last_published_version, manifest.version);
  assert.equal(settings.last_published_count, 13);
  assert.ok(settings.last_published_at);
  const audit = dbq(`SELECT COUNT(*) FROM document_histories
                      WHERE entity_type = 'customer_app_publish';`);
  assert.ok(Number(audit) >= 1, 'publish audit event recorded');
});

test('publish failure is logged; Firebase stub refuses loudly', async () => {
  const failingRelay = {
    kind: 'failing',
    writeSnapshot: async () => { throw new Error('relay disk full (test)'); },
  };
  await assert.rejects(
    publisher.publishCatalogue(pool, failingRelay, {}), /relay disk full/);
  const log = dbq(`SELECT result FROM customer_app_publish_log
                    ORDER BY id DESC LIMIT 1;`);
  assert.equal(log, 'failed');

  const firebase = new relayMod.FirebaseRelayAdapter({
    keyPath: path.join(scratchDir, 'no-such-service-account.json'),
  });
  assert.equal(firebase.configured, false);
  await assert.rejects(firebase.writeSnapshot({}, [], {}),
    /live relay not configured/);
  await assert.rejects(firebase.readOrderQueue(), /live relay not configured/);
});

test('endpoints: publish + publish-status gated by customer_app.settings', async () => {
  assert.equal((await api(null, '/api/customer-app/publish', { method: 'POST' })).status, 401);
  assert.equal((await api(plainToken, '/api/customer-app/publish', { method: 'POST' })).status, 403);
  assert.equal((await api(plainToken, '/api/customer-app/publish-status')).status, 403);

  const pub = await api(adminToken, '/api/customer-app/publish', { method: 'POST' });
  assert.equal(pub.status, 200, pub.text);
  assert.equal(pub.json.product_count, 13);
  assert.equal(pub.json.chunk_count, 1);
  assert.equal(pub.json.relay, 'file');
  assert.ok(pub.json.version);

  const status = await api(adminToken, '/api/customer-app/publish-status');
  assert.equal(status.status, 200, status.text);
  assert.equal(status.json.last_publish.result, 'success');
  assert.equal(status.json.last_published_version, pub.json.version);
  assert.equal(status.json.last_published_count, 13);
  assert.equal(status.json.ordering_enabled, 0);
});
