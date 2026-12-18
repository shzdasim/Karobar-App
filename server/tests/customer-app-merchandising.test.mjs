// City Pharmacy customer app merchandising (DVAGO-matching Phase 1,
// 2026-12-18): Settings -> Customer App banners / promise_text /
// category_order storage, validation (caps, percent 0-90, HTML strip,
// unknown-key whitelist), safe empty defaults, and publication in the
// profile + manifest under `merchandising` with the banned-field scan
// still clean. Scratch SQLite only, file relay only.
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
const SERVER_PORT = 3973;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-merch-${process.pid}-`));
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
process.env.CUSTOMER_APP_RELAY = 'file';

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
const putSettings = (body) => api(adminToken, '/api/customer-app/settings',
  { method: 'PUT', body });

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  dbq(`
    INSERT INTO categories (id, name) VALUES
      (1, 'General'), (2, 'Vitamins'), (3, 'Baby Care');
    INSERT INTO brands (id, name) VALUES (1, 'BrandA');
    INSERT INTO products
      (id, product_code, name, pack_size, quantity, unit_sale_price,
       narcotic, drug_schedule, category_id, brand_id, barcode)
    VALUES
      (1,'M1','General Item',1,10,50,'no','otc',1,1,'BCM1'),
      (2,'M2','Vitamin Item',1,10,60,'no','otc',2,1,'BCM2'),
      (3,'M3','Baby Item',1,10,70,'no','otc',3,1,'BCM3');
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

test('defaults: empty merchandising, NULL column, natural category order', async () => {
  const cols = dbq("SELECT name FROM pragma_table_info('customer_app_settings');")
    .split('\n');
  assert.ok(cols.includes('merchandising_json'), 'migration added the column');
  assert.equal(dbq('SELECT merchandising_json IS NULL FROM customer_app_settings WHERE id = 1;'), '1');
  const r = await api(adminToken, '/api/customer-app/settings');
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.merchandising,
    { banners: [], promise_text: '', category_order: [],
      google_review_url: '', pharmacist_hours: '' });
  const snapshot = await publisher.buildSnapshot(pool, await settingsSvc.getSettings());
  assert.deepEqual(snapshot.profile.merchandising,
    { banners: [], promise_text: '', category_order: [],
      google_review_url: '', pharmacist_hours: '' });
  assert.deepEqual(snapshot.manifest.merchandising, snapshot.profile.merchandising);
  assert.deepEqual(snapshot.manifest.categories,
    ['Baby Care', 'General', 'Vitamins'], 'empty order = plain A-Z');
  assert.deepEqual(publisher.scanSnapshot(snapshot), []);
});

test('save: HTML stripped, unknown/stock keys dropped, shape exact', async () => {
  const r = await putSettings({
    merchandising: {
      banners: [
        {
          title: '<b>Vitamins</b> Week',
          subtitle: 'On <script>alert(1)</script>selected multivitamins',
          percent_off: 10,
          category: 'Vitamins',
          active: true,
          quantity: 999,
          available_units: 42,
          wholesale_price: 1,
        },
        { title: 'Free delivery Friday', percent_off: null, active: false },
        { title: 'Boundary zero', percent_off: 0 },
        { title: 'Boundary ninety', percent_off: 90, category: '' },
      ],
      promise_text: 'Delivery in <i>60-90 minutes</i> nearby',
      category_order: ['Vitamins', 'baby care', 'VITAMINS'],
    },
  });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.merchandising, {
    banners: [
      {
        title: 'Vitamins Week',
        subtitle: 'On alert(1) selected multivitamins',
        percent_off: 10,
        category: 'Vitamins',
        active: true,
      },
      {
        title: 'Free delivery Friday', subtitle: '', percent_off: null,
        category: null, active: false,
      },
      {
        title: 'Boundary zero', subtitle: '', percent_off: 0,
        category: null, active: true,
      },
      {
        title: 'Boundary ninety', subtitle: '', percent_off: 90,
        category: null, active: true,
      },
    ],
    promise_text: 'Delivery in 60-90 minutes nearby',
    category_order: ['Vitamins', 'baby care'],
    google_review_url: '',
    pharmacist_hours: '',
  });
  const stored = dbq('SELECT merchandising_json FROM customer_app_settings WHERE id = 1;');
  assert.ok(!/quantity|available_units|wholesale|<b>|<script>/.test(stored),
    'stored JSON carries no stock keys and no markup');
  const audit = dbq(`SELECT COUNT(*) FROM document_histories
                      WHERE entity_type = 'customer_app_setting';`);
  assert.ok(Number(audit) >= 1, 'merchandising save is audited like other settings');
});

test('partial save merges: promise-only PUT keeps banners and order', async () => {
  const r = await putSettings({
    merchandising: { promise_text: 'Pickup ready in 30 minutes' },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.merchandising.promise_text, 'Pickup ready in 30 minutes');
  assert.equal(r.json.merchandising.banners.length, 4);
  assert.deepEqual(r.json.merchandising.category_order, ['Vitamins', 'baby care']);
});

test('validation: caps, percent range, shapes -> 422, nothing saved', async () => {
  const cases = [
    [{ merchandising: { banners: Array.from({ length: 6 }, (_, i) => ({ title: `B${i}` })) } },
      /at most 5 banners/],
    [{ merchandising: { banners: [{ title: 'X', percent_off: 91 }] } },
      /between 0 and 90/],
    [{ merchandising: { banners: [{ title: 'X', percent_off: -1 }] } },
      /between 0 and 90/],
    [{ merchandising: { banners: [{ title: 'X', percent_off: 'lots' }] } },
      /between 0 and 90/],
    [{ merchandising: { banners: [{ title: '   ' }] } }, /needs a title/],
    [{ merchandising: { banners: [{ title: '<b></b>' }] } }, /needs a title/],
    [{ merchandising: { banners: [{ title: 'x'.repeat(61) }] } },
      /title must not exceed 60/],
    [{ merchandising: { banners: [{ title: 'X', subtitle: 'y'.repeat(121) }] } },
      /subtitle must not exceed 120/],
    [{ merchandising: { banners: [{ title: 'X', category: 'z'.repeat(81) }] } },
      /category must not exceed 80/],
    [{ merchandising: { banners: [{ title: 'X', active: 'yes' }] } },
      /show\/hide must be true or false/],
    [{ merchandising: { promise_text: 'p'.repeat(121) } },
      /promise line must not exceed 120/],
    [{ merchandising: { category_order: ['Vitamins', 42] } },
      /must be a category name/],
    [{ merchandising: { category_order: Array.from({ length: 51 }, (_, i) => `C${i}`) } },
      /at most 50 categories/],
    [{ merchandising: 'banners please' }, /must be an object/],
    [{ merchandising: { banners: 'nope' } }, /Banners must be a list/],
  ];
  for (const [body, pattern] of cases) {
    const r = await putSettings(body);
    assert.equal(r.status, 422, `${JSON.stringify(body).slice(0, 80)} -> ${r.text}`);
    assert.match(JSON.stringify(r.json), pattern);
  }
  const after = await settingsSvc.getSettings();
  assert.equal(after.merchandising.banners.length, 4,
    'failed saves changed nothing');
  assert.equal(after.merchandising.promise_text, 'Pickup ready in 30 minutes');
});

test('publish: profile + manifest carry merchandising, categories reordered, scan clean', async () => {
  const snapshot = await publisher.buildSnapshot(pool, await settingsSvc.getSettings());
  const expected = {
    banners: [
      {
        title: 'Vitamins Week',
        subtitle: 'On alert(1) selected multivitamins',
        percent_off: 10,
        category: 'Vitamins',
        active: true,
      },
      // 'Free delivery Friday' (active: false) is NOT published: a
      // switched-off banner never reaches a phone.
      {
        title: 'Boundary zero', subtitle: '', percent_off: 0,
        category: null, active: true,
      },
      {
        title: 'Boundary ninety', subtitle: '', percent_off: 90,
        category: null, active: true,
      },
    ],
    promise_text: 'Pickup ready in 30 minutes',
    category_order: ['Vitamins', 'baby care'],
    google_review_url: '',
    pharmacist_hours: '',
  };
  assert.deepEqual(snapshot.profile.merchandising, expected);
  assert.deepEqual(snapshot.manifest.merchandising, expected);
  assert.deepEqual(snapshot.manifest.categories,
    ['Vitamins', 'Baby Care', 'General'],
    'ordered categories first (case-insensitive), rest A-Z');
  assert.deepEqual(publisher.scanSnapshot(snapshot), [],
    'merchandising introduces zero banned keys');
  assert.deepEqual(
    publisher.scanSnapshot(JSON.parse(JSON.stringify(snapshot))), []);

  const relay = new relayMod.FileRelayAdapter({ dir: RELAY_DIR });
  await publisher.publishCatalogue(pool, relay, { userId: 1 });
  const profile = JSON.parse(fs.readFileSync(path.join(RELAY_DIR, 'profile.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(RELAY_DIR, 'manifest.json'), 'utf8'));
  assert.deepEqual(profile.merchandising, expected);
  assert.deepEqual(manifest.merchandising, expected);
});

test('tolerant read: poisoned stored JSON is sanitized, never published raw', async () => {
  const poison = JSON.stringify({
    banners: [
      { title: '<img src=x onerror=alert(1)>Sale', quantity: 5, stock: 9 },
      { title: '' },
      'not-a-banner',
      { title: 'Two', percent_off: 500 },
      { title: 'Three' }, { title: 'Four' }, { title: 'Five' },
      { title: 'Six' }, { title: 'Seven' },
    ],
    promise_text: '<b>Fast</b>',
    category_order: ['Vitamins', 'vitamins', '', 7, 'General'],
  });
  dbq(`UPDATE customer_app_settings
          SET merchandising_json = '${poison.replace(/'/g, "''")}' WHERE id = 1;`);
  const settings = await settingsSvc.getSettings();
  assert.equal(settings.merchandising.banners.length, 5, 'capped at 5');
  assert.equal(settings.merchandising.banners[0].title, 'Sale');
  assert.deepEqual(Object.keys(settings.merchandising.banners[0]).sort(),
    ['active', 'category', 'percent_off', 'subtitle', 'title']);
  assert.equal(settings.merchandising.banners[1].percent_off, null,
    'out-of-range stored percent becomes null');
  assert.equal(settings.merchandising.promise_text, 'Fast');
  assert.deepEqual(settings.merchandising.category_order, ['Vitamins', 'General']);
  const snapshot = await publisher.buildSnapshot(pool, settings);
  assert.deepEqual(publisher.scanSnapshot(snapshot), []);

  dbq("UPDATE customer_app_settings SET merchandising_json = 'not json{' WHERE id = 1;");
  assert.deepEqual((await settingsSvc.getSettings()).merchandising,
    { banners: [], promise_text: '', category_order: [],
      google_review_url: '', pharmacist_hours: '' },
    'garbage JSON degrades to safe defaults');
});

test('reset + permission gate', async () => {
  assert.equal((await api(plainToken, '/api/customer-app/settings',
    { method: 'PUT', body: { merchandising: { promise_text: 'x' } } })).status, 403);
  const r = await putSettings({ merchandising: null });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json.merchandising,
    { banners: [], promise_text: '', category_order: [],
      google_review_url: '', pharmacist_hours: '' });
});
