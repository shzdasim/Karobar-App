// City Pharmacy customer app Phase 1 Slice A (2026-12-15): twin-migration
// safety on a scratch SQLite DB seeded with booker order_requests rows,
// settings defaults (ordering OFF, 150/2500/300), permission gating and
// the settings audit event. MySQL is not available in this environment —
// the MySQL migration mirrors the SQLite one and is untested on MySQL.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3931;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `customer-app-${process.pid}-`));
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

// Apply a migration file with migrate.js's SQLite semantics: statement by
// statement, ignoring "already exists" / "duplicate column name". (The
// files applied here contain no triggers/DELIMITER blocks, so the simple
// line-end splitter matches migrate.js's for them.)
function applyMigration(db, relPath) {
  const raw = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
  const stmts = [];
  let buf = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('--') || trimmed === '') continue;
    buf += line + '\n';
    if (trimmed.endsWith(';')) { stmts.push(buf.trim().slice(0, -1)); buf = ''; }
  }
  if (buf.trim()) stmts.push(buf.trim());
  for (const stmt of stmts) {
    try { db.exec(stmt); } catch (err) {
      if (/already exists|duplicate column name/i.test(err.message)) continue;
      throw new Error(`${relPath} failed: ${err.message}\n${stmt}`);
    }
  }
}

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
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const text = await resp.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: resp.status, json, text };
}

test('migration safety: booker rows survive twice-applied migration, channel backfilled, nullable customer row inserts', () => {
  const migPath = path.join(scratchDir, 'mig.sqlite');
  const db = new DatabaseSync(migPath);
  // Minimal pre-existing schema the stage2 + customer-app migrations touch.
  db.exec(`
    CREATE TABLE roles (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      name VARCHAR(255) NOT NULL, guard_name VARCHAR(255) NOT NULL,
      created_at TEXT NULL, updated_at TEXT NULL);
    CREATE UNIQUE INDEX roles_name_guard_name_unique ON roles ("name", "guard_name");
    CREATE TABLE permissions (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
      name VARCHAR(255) NOT NULL, guard_name VARCHAR(255) NOT NULL,
      created_at TEXT NULL, updated_at TEXT NULL);
    CREATE UNIQUE INDEX permissions_name_guard_name_unique ON permissions ("name", "guard_name");
    CREATE TABLE role_has_permissions (permission_id INTEGER NOT NULL, role_id INTEGER NOT NULL,
      PRIMARY KEY (permission_id, role_id));
    CREATE TABLE sale_invoices (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL);
    INSERT INTO roles (name, guard_name) VALUES ('Admin', 'sanctum'), ('Booker', 'sanctum');
  `);
  applyMigration(db, 'server/migrations-sqlite/2026-12-04-booker-stage2.sql');
  db.exec(`
    INSERT INTO order_requests (id, reference, booker_user_id, customer_id, status,
      delivery_note, estimated_total, idempotency_key, payload_hash)
    VALUES (11, 'ORD-2026-0001', 7, 42, 'accepted', 'gate 2', 12500.50, 'uuid-booker-1', 'hash1'),
           (12, 'ORD-2026-0002', 7, 43, 'received', NULL, 3000, 'uuid-booker-2', 'hash2');
    INSERT INTO order_request_items (id, order_request_id, product_id, pack_size,
      pack_quantity, unit_quantity, pack_price, needs_stock_confirmation)
    VALUES (101, 11, 501, 10, 5, 0, 2400, 0),
           (102, 11, 502, 1, 0, 20, 55.50, 1),
           (103, 12, 501, 10, 1, 0, 2400, 0);
  `);

  applyMigration(db, 'server/migrations-sqlite/2026-12-15-customer-app-phase1.sql');
  applyMigration(db, 'server/migrations-sqlite/2026-12-15-customer-app-phase1.sql');

  const orders = db.prepare('SELECT * FROM order_requests ORDER BY id').all();
  assert.equal(orders.length, 2, 'row count preserved after two runs');
  assert.equal(orders[0].reference, 'ORD-2026-0001');
  assert.equal(orders[0].booker_user_id, 7);
  assert.equal(orders[0].customer_id, 42);
  assert.equal(orders[0].estimated_total, 12500.5);
  assert.equal(orders[0].delivery_note, 'gate 2');
  assert.equal(orders[0].channel, 'booker', 'channel backfilled');
  assert.equal(orders[1].channel, 'booker');
  const items = db.prepare('SELECT * FROM order_request_items ORDER BY id').all();
  assert.equal(items.length, 3, 'items preserved (FK cascade did not fire)');
  assert.equal(items[0].pack_price, 2400);
  assert.equal(items[0].line_state, 'pending');
  assert.equal(items[0].sell_kind, null);

  // FK still points at the rebuilt order_requests and is clean.
  const itemsSql = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='table' AND name='order_request_items'").get().sql;
  assert.match(itemsSql, /REFERENCES order_requests \(id\)/);
  db.exec('PRAGMA foreign_keys = ON');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // Nullable booker/customer: a customer-app order row inserts.
  db.prepare(`INSERT INTO order_requests (reference, channel, customer_name,
      customer_phone, fulfilment, payment_method, delivery_fee, idempotency_key)
    VALUES ('CP-2026-0001', 'customer_app', 'Test Patient', '+923001234567',
      'delivery', 'cod', 150, 'uuid-customer-1')`).run();
  const cust = db.prepare(
    "SELECT * FROM order_requests WHERE reference = 'CP-2026-0001'").get();
  assert.equal(cust.booker_user_id, null);
  assert.equal(cust.customer_id, null);
  assert.ok(cust.id > 12, 'autoincrement sequence survived the rebuild');

  // Settings defaults + publish log + blocklist exist; ordering OFF.
  const s = db.prepare('SELECT * FROM customer_app_settings WHERE id = 1').get();
  assert.equal(s.ordering_enabled, 0);
  assert.equal(s.delivery_fee, 150);
  assert.equal(s.free_delivery_above, 2500);
  assert.equal(s.min_order, 300);
  assert.equal(s.pickup_enabled, 1);
  assert.equal(s.delivery_enabled, 1);
  assert.equal(s.safety_buffer, 0);
  // Legacy rx_listed / strict_rx_pickup_only / excluded_category_ids
  // columns may exist in the schema for migration safety, but (below)
  // the API never exposes or honours them.
  // No controlled/narcotic listing toggle column exists.
  const cols = db.prepare('PRAGMA table_info(customer_app_settings)').all().map((c) => c.name);
  assert.ok(!cols.some((c) => /controlled|narcotic/i.test(c)),
    `no controlled toggle column in ${cols.join(',')}`);
  db.prepare("INSERT INTO customer_app_blocklist (phone, reason) VALUES ('+923009999999', 'test')").run();
  assert.throws(() => db.prepare(
    "INSERT INTO customer_app_blocklist (phone) VALUES ('+923009999999')").run(),
    /UNIQUE/i);

  // Permissions: rows exist, Admin granted, Booker granted none.
  const perms = db.prepare(
    "SELECT name FROM permissions WHERE name LIKE 'customer_app.%' ORDER BY name").all()
    .map((r) => r.name);
  assert.deepEqual(perms, [
    'customer_app.orders.manage', 'customer_app.orders.view', 'customer_app.settings']);
  const grants = db.prepare(`
    SELECT r.name AS role, COUNT(*) AS n FROM role_has_permissions rhp
    JOIN roles r ON r.id = rhp.role_id
    JOIN permissions p ON p.id = rhp.permission_id
    WHERE p.name LIKE 'customer_app.%' GROUP BY r.name`).all();
  assert.deepEqual(grants.map((g) => ({ role: g.role, n: g.n })),
    [{ role: 'Admin', n: 3 }]);
  db.close();
});

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  // Second run with --force: whole schema + every migration re-applies.
  execFileSync('node', ['server/src/migrate.js', '--force'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');

  const login = await api(null, '/api/login', {
    method: 'POST', body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  adminToken = login.json.token;

  // Plain user with no roles/permissions.
  const bcrypt = (await import('bcryptjs')).default;
  const hash = bcrypt.hashSync('password', 10);
  dbq(`INSERT INTO users (name, email, password, status)
       VALUES ('Plain User', 'plain@example.com', '${hash}', 'active');`);
  const plain = await api(null, '/api/login', {
    method: 'POST', body: { email: 'plain@example.com', password: 'password' },
  });
  assert.equal(plain.status, 200, JSON.stringify(plain.json));
  plainToken = plain.json.token;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try { const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js'); stopBookerWatcher(); } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('settings defaults via API: ordering OFF, 150/2500/300, branding fallback', async () => {
  const r = await api(adminToken, '/api/customer-app/settings');
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.ordering_enabled, 0);
  assert.equal(r.json.delivery_fee, 150);
  assert.equal(r.json.free_delivery_above, 2500);
  assert.equal(r.json.min_order, 300);
  assert.equal(r.json.pickup_enabled, 1);
  assert.equal(r.json.delivery_enabled, 1);
  assert.equal(r.json.accept_orders_24_7, 1);
  assert.equal(r.json.safety_buffer, 0);
  for (const legacy of ['rx_listed', 'strict_rx_pickup_only', 'excluded_category_ids']) {
    assert.ok(!(legacy in r.json), `${legacy} is no longer a setting`);
  }
  assert.ok('effective' in r.json, 'effective branding block present');
});

test('settings permission gate: plain user 403, unauthenticated 401', async () => {
  assert.equal((await api(plainToken, '/api/customer-app/settings')).status, 403);
  assert.equal((await api(plainToken, '/api/customer-app/settings',
    { method: 'PUT', body: { ordering_enabled: 1 } })).status, 403);
  assert.equal((await api(null, '/api/customer-app/settings')).status, 401);
  // The 403 PUT changed nothing.
  const r = await api(adminToken, '/api/customer-app/settings');
  assert.equal(r.json.ordering_enabled, 0);
});

test('settings update: validation, persistence, audit event', async () => {
  const bad = await api(adminToken, '/api/customer-app/settings', {
    method: 'PUT',
    body: { delivery_fee: -5, min_order: 'abc', shop_open_time: '25:99', per_phone_daily_cap: 0 },
  });
  assert.equal(bad.status, 422, bad.text);
  for (const f of ['delivery_fee', 'min_order', 'shop_open_time', 'per_phone_daily_cap']) {
    assert.ok(bad.json.errors?.[f], `validation error for ${f}`);
  }

  const ok = await api(adminToken, '/api/customer-app/settings', {
    method: 'PUT',
    body: {
      delivery_fee: 200, shop_open_time: '09:30',
      // Legacy exclusion fields are ignored, never stored or echoed.
      rx_listed: 0, strict_rx_pickup_only: 0, excluded_category_ids: [3, 7],
      display_name: 'City Pharmacy (Test)', last_published_count: 999,
    },
  });
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.json.delivery_fee, 200);
  assert.equal(ok.json.shop_open_time, '09:30');
  for (const legacy of ['rx_listed', 'strict_rx_pickup_only', 'excluded_category_ids']) {
    assert.ok(!(legacy in ok.json), `${legacy} ignored on update`);
  }
  assert.equal(ok.json.effective.name, 'City Pharmacy (Test)');
  assert.equal(ok.json.last_published_count, 0, 'read-only publish fields not writable');
  assert.equal(ok.json.ordering_enabled, 0, 'untouched fields keep defaults');

  const audit = dbq(`SELECT COUNT(*) FROM document_histories
    WHERE entity_type = 'customer_app_setting' AND entity_id = 1 AND action = 'updated';`);
  assert.ok(Number(audit) >= 1, 'settings change wrote an audit event');
  const summary = dbq(`SELECT summary FROM document_histories
    WHERE entity_type = 'customer_app_setting' ORDER BY id DESC LIMIT 1;`);
  assert.match(summary, /customer app setting updated/);

  // Restore defaults for any later slice sharing this scratch DB shape.
  const back = await api(adminToken, '/api/customer-app/settings', {
    method: 'PUT', body: { delivery_fee: 150, shop_open_time: '08:00', display_name: null },
  });
  assert.equal(back.status, 200, back.text);
  assert.equal(back.json.delivery_fee, 150);
});

test('blocklist CRUD: add normalizes phone, list, duplicate 409, invalid 422, remove, audit', async () => {
  const empty = await api(adminToken, '/api/customer-app/blocklist');
  assert.equal(empty.status, 200, empty.text);
  assert.ok(Array.isArray(empty.json.data), 'list returns data array');

  // Typed in local 03xx form; stored in the +92 form import checks.
  const add = await api(adminToken, '/api/customer-app/blocklist', {
    method: 'POST', body: { phone: '0300 1234567', reason: 'Fake COD orders' },
  });
  assert.equal(add.status, 201, add.text);
  assert.equal(add.json.data.phone, '+923001234567');
  assert.equal(add.json.data.reason, 'Fake COD orders');
  assert.ok(add.json.data.id > 0);
  const entryId = add.json.data.id;

  const list = await api(adminToken, '/api/customer-app/blocklist');
  assert.equal(list.status, 200, list.text);
  assert.ok(list.json.data.some((r) => r.id === entryId && r.phone === '+923001234567'),
    'added entry listed');

  // Same number in +92 form is a clear 409, not a silent duplicate.
  const dupe = await api(adminToken, '/api/customer-app/blocklist', {
    method: 'POST', body: { phone: '+923001234567' },
  });
  assert.equal(dupe.status, 409, dupe.text);
  assert.match(dupe.json.message, /already on the blocklist/);

  const bad = await api(adminToken, '/api/customer-app/blocklist', {
    method: 'POST', body: { phone: '12345' },
  });
  assert.equal(bad.status, 422, bad.text);
  assert.ok(bad.json.errors?.phone, 'validation error for phone');

  const created = dbq(`SELECT COUNT(*) FROM document_histories
    WHERE entity_type = 'customer_app_blocklist' AND entity_id = ${entryId} AND action = 'created';`);
  assert.equal(Number(created), 1, 'add wrote an audit event');

  const del = await api(adminToken, `/api/customer-app/blocklist/${entryId}`, { method: 'DELETE' });
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.deleted, true);
  assert.equal(del.json.data.phone, '+923001234567');

  const afterList = await api(adminToken, '/api/customer-app/blocklist');
  assert.ok(!afterList.json.data.some((r) => r.id === entryId), 'removed entry no longer listed');

  const deleted = dbq(`SELECT COUNT(*) FROM document_histories
    WHERE entity_type = 'customer_app_blocklist' AND entity_id = ${entryId} AND action = 'deleted';`);
  assert.equal(Number(deleted), 1, 'remove wrote an audit event');

  // Removing again (or a nonsense id) is a plain 404.
  assert.equal((await api(adminToken, `/api/customer-app/blocklist/${entryId}`,
    { method: 'DELETE' })).status, 404);
  assert.equal((await api(adminToken, '/api/customer-app/blocklist/abc',
    { method: 'DELETE' })).status, 404);
});

test('blocklist permission gate: plain user 403, unauthenticated 401', async () => {
  assert.equal((await api(plainToken, '/api/customer-app/blocklist')).status, 403);
  assert.equal((await api(plainToken, '/api/customer-app/blocklist',
    { method: 'POST', body: { phone: '03001234567' } })).status, 403);
  assert.equal((await api(plainToken, '/api/customer-app/blocklist/1',
    { method: 'DELETE' })).status, 403);
  assert.equal((await api(null, '/api/customer-app/blocklist')).status, 401);
  assert.equal((await api(null, '/api/customer-app/blocklist',
    { method: 'POST', body: { phone: '03001234567' } })).status, 401);
  // The 403 POST added nothing.
  const list = await api(adminToken, '/api/customer-app/blocklist');
  assert.ok(!list.json.data.some((r) => r.phone === '+923001234567'),
    'forbidden add changed nothing');
});
