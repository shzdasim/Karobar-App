// Multi-terminal Phase 1A (2026-12-12): identity/licensing foundation.
//   - terminal registry, canonical statuses pending/authorized/blocked/revoked
//   - server PC first-class registry row (seat 1, protected)
//   - atomic seat allocation; Platinum finite seats enforced,
//     legacy Platinum (seats unset/0) grandfathered unlimited
//   - server_mode setting: Platinum-gated, refused on MySQL (unit gate)
//   - mandatory idempotency keys in server mode; standalone unchanged
//   - permanent idempotency tombstones after 72h body expiry
//   - atomic critical audit (forced audit failure rolls money back)
//   - positive attribution stamping with a real authorized credential
// Disposable scratch DB only; TEST parties only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3425;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `phase1a-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.KAROBAR_TLS_PORT = '3426'; // unique: default 3443 is loyalty test's server port
process.env.KAROBAR_DISCOVERY_PORT = '15354';
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let adminToken;
let adminId;
let customerId;
let productId;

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
async function api(token, pathname, { method = 'GET', body = null, headers = {}, key = false } = {}) {
  const h = { Authorization: `Bearer ${token}`, ...headers };
  if (key) h['Idempotency-Key'] = crypto.randomUUID();
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
function saleBody(amount, extra = {}) {
  return {
    invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
    customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
    gross_amount: amount, total: amount, total_receive: amount,
    items: [{ product_id: productId, pack_size: 10, quantity: amount / 10, price: 10, sub_total: amount }],
    ...extra,
  };
}
function expenseBody(amount, description) {
  return {
    expense_category_id: 1, amount, date: '2026-12-12',
    payment_method: 'cash', description,
  };
}
function setLicense(payload, { status = 'valid', expiresAt = '2027-12-01 00:00:00' } = {}) {
  const json = JSON.stringify(payload).replace(/'/g, "''");
  dbq(`DELETE FROM licenses;
       INSERT INTO licenses (license_key, payload, valid, status, expires_at)
       VALUES ('KRBL.testkey', '${json}', ${status === 'valid' ? 1 : 0}, '${status}', '${expiresAt}');`);
}
const FUTURE_EXP = Math.floor(new Date('2027-12-01T00:00:00Z').getTime() / 1000);
const cashBalance = () => Number(dbq("SELECT current_balance FROM accounts WHERE type='cash' AND is_default=1 LIMIT 1;"));

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok, 'server boot');
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password' }),
  });
  adminToken = (await login.json()).token;
  adminId = Number(dbq("SELECT id FROM users WHERE email='admin@example.com';"));
  dbq(`INSERT INTO categories (name) VALUES ('TEST PHASE1A CAT');
       INSERT INTO brands (name) VALUES ('TEST PHASE1A BRAND');
       INSERT INTO customers (name, phone) VALUES ('TEST PHASE1A CUSTOMER','03005555555');`);
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST PHASE1A CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PHASE1A CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PHASE1A BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('PHASE1A-A','TEST PHASE1A PRODUCT',10,100000,100,150,10,15,${catId},${brandId},'997');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='PHASE1A-A';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  const open = await api(adminToken, '/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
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

test('entitlement policy: finite seats enforced, legacy Platinum grandfathered unlimited, non-Platinum refused', async () => {
  const { resolveSeatEntitlement } = await import('../src/services/licenseVerifier.js');
  const finite = resolveSeatEntitlement({ tier: 'platinum', seats: 3 }, true);
  assert.deepEqual([finite.allowed, finite.unlimited, finite.seats], [true, false, 3]);
  const addon = resolveSeatEntitlement({ tier: 'platinum', seats: 5 }, true);
  assert.equal(addon.seats, 5, 'add-on seats from signed payload');
  for (const payload of [{ tier: 'platinum' }, { tier: 'platinum', seats: 0 }, { tier: 'platinum', seats: 'many' }]) {
    const legacy = resolveSeatEntitlement(payload, true);
    assert.deepEqual([legacy.allowed, legacy.unlimited, legacy.seats], [true, true, null],
      `legacy grandfathered: ${JSON.stringify(payload)}`);
    assert.equal(legacy.source, 'legacy-grandfathered');
  }
  assert.equal(resolveSeatEntitlement({ tier: 'gold', seats: 3 }, true).allowed, false, 'gold has no server_terminals');
  assert.equal(resolveSeatEntitlement({ tier: 'basic' }, true).allowed, false);
  assert.equal(resolveSeatEntitlement({ tier: 'platinum', seats: 3 }, false).allowed, false, 'invalid/expired licence');
  assert.equal(resolveSeatEntitlement(null, false).allowed, false, 'no licence');
});

test('server-mode gate: MySQL refused explicitly, SQLite + Platinum allowed', async () => {
  const { assertCanEnableServerMode } = await import('../src/services/terminals.js');
  const { resolveSeatEntitlement } = await import('../src/services/licenseVerifier.js');
  const platinum = resolveSeatEntitlement({ tier: 'platinum', seats: 3 }, true);
  const mysql = assertCanEnableServerMode({ driver: 'mysql', entitlement: platinum });
  assert.equal(mysql.ok, false);
  assert.equal(mysql.status, 422);
  assert.match(mysql.message, /MySQL/);
  assert.match(mysql.message, /SQLite/);
  assert.equal(assertCanEnableServerMode({ driver: 'sqlite', entitlement: platinum }).ok, true);
  const gold = assertCanEnableServerMode({
    driver: 'sqlite',
    entitlement: resolveSeatEntitlement({ tier: 'gold' }, true),
  });
  assert.equal(gold.ok, false);
  assert.match(gold.message, /Platinum/);
});

test('enabling server mode requires Platinum; server row is seat 1 and protected', async () => {
  dbq('DELETE FROM licenses;');
  let r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 422, `no licence refused: ${JSON.stringify(r.json)}`);
  setLicense({ tier: 'gold', seats: 3, exp: FUTURE_EXP });
  r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 422, 'gold refused');
  assert.match(r.json.message, /Platinum/);

  setLicense({ tier: 'platinum', seats: 3, exp: FUTURE_EXP });
  r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.server_mode, true);
  assert.equal(r.json.server_terminal.kind, 'server');
  assert.equal(r.json.server_terminal.status, 'authorized');
  assert.equal(dbq('SELECT server_mode FROM settings WHERE id=1;'), '1');

  const list = await api(adminToken, '/api/terminals');
  assert.equal(list.status, 200);
  assert.equal(list.json.server_mode, true);
  assert.deepEqual([list.json.seats.used, list.json.seats.allowed, list.json.seats.unlimited], [1, 3, false],
    'server row consumes seat 1 of 3');
  assert.equal(list.json.terminals[0].is_server, true, 'server row first');
  assert.ok(!JSON.stringify(list.json).includes('credential_hash'), 'hash never returned');

  // Re-enable is idempotent: still exactly one server row.
  r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 200);
  assert.equal(dbq("SELECT COUNT(*) FROM terminals WHERE kind='server';"), '1');

  const serverId = list.json.terminals[0].id;
  for (const action of ['block', 'revoke']) {
    const t = await api(adminToken, `/api/terminals/${serverId}/${action}`, { method: 'POST' });
    assert.equal(t.status, 422, `server ${action} refused`);
    assert.match(t.json.message, /cannot be blocked or revoked/);
  }
});

let counter2; let counter2Cred;
let counter3; let counter3Cred;

test('registry flow: pending uses no seat and cannot move money; authorize consumes seat; positive attribution stamps', async () => {
  let r = await api(adminToken, '/api/terminals', { method: 'POST', body: { name: 'Counter 2', uuid: 'phase1a-device-2' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  counter2 = r.json.terminal;
  assert.equal(counter2.status, 'pending');
  assert.equal(r.json.credential, undefined, 'correction 3: pending terminal receives NO credential');
  assert.equal(counter2.has_credential, false, 'pending row holds no credential');
  assert.equal(dbq(`SELECT credential_hash IS NULL FROM terminals WHERE id=${counter2.id};`), '1');
  assert.ok(!('credential_hash' in counter2));
  let list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.seats.used, 1, 'pending consumes no seat');

  // Duplicate device identity refused.
  r = await api(adminToken, '/api/terminals', { method: 'POST', body: { name: 'Counter 2 clone', uuid: 'phase1a-device-2' } });
  assert.equal(r.status, 409, 'duplicate uuid refused');

  // Pending terminal has no credential to present: any presented
  // secret is invalid identity, and server mode rejects it (401),
  // never downgraded to unattributed.
  const refused = await api(adminToken, '/api/sale-invoices', {
    method: 'POST', key: true,
    headers: { 'X-Terminal-Credential': `${counter2.id}|${'0'.repeat(64)}` },
    body: saleBody(100, { idempotency_key: crypto.randomUUID() }),
  });
  assert.equal(refused.status, 401, JSON.stringify(refused.json));
  assert.equal(refused.json.code, 'terminal_identity_invalid');

  r = await api(adminToken, `/api/terminals/${counter2.id}/authorize`, { method: 'POST' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  counter2Cred = r.json.credential;
  assert.ok(counter2Cred && counter2Cred.startsWith(`${counter2.id}|`),
    'correction 3: authorization issues the credential, shown once');
  assert.equal(r.json.terminal.has_credential, true);
  assert.equal(r.json.terminal.status, 'authorized');
  assert.ok(r.json.terminal.authorized_at, 'authorized_at stamped');
  list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.seats.used, 2, 'authorized consumes a seat');

  // Positive attribution: real authorized credential stamps sale + token.
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    headers: { 'X-Terminal-Credential': counter2Cred },
    body: saleBody(200, { idempotency_key: crypto.randomUUID() }),
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json).slice(0, 300));
  assert.equal(dbq(`SELECT terminal_id || '|' || user_id FROM sale_invoices WHERE id=${sale.json.id};`),
    `${counter2.id}|${adminId}`, 'sale stamped with authorized terminal + user');
  assert.equal(dbq('SELECT terminal_id FROM cash_drawer_transactions ORDER BY id DESC LIMIT 1;'),
    String(counter2.id), 'drawer mirror stamped terminal');
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Terminal-Credential': counter2Cred },
    body: JSON.stringify({ email: 'admin@example.com', password: 'password', device_label: 'TEST Counter 2' }),
  });
  assert.equal(login.status, 200);
  assert.equal(dbq("SELECT terminal_id FROM personal_access_tokens WHERE device_label='TEST Counter 2' ORDER BY id DESC LIMIT 1;"),
    String(counter2.id), 'login token records authorized terminal');
});

test('seat limit: 4th terminal refused plainly; concurrent authorizations cannot overshoot', async () => {
  let r = await api(adminToken, '/api/terminals', { method: 'POST', body: { name: 'Counter 3', uuid: 'phase1a-device-3' } });
  counter3 = r.json.terminal;
  assert.equal(r.json.credential, undefined, 'pending: no credential');
  r = await api(adminToken, `/api/terminals/${counter3.id}/authorize`, { method: 'POST' });
  assert.equal(r.status, 200);
  counter3Cred = r.json.credential;
  assert.ok(counter3Cred, 'authorize issues credential');
  let list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.seats.used, 3, 'all 3 seats used (server + 2 counters)');

  r = await api(adminToken, '/api/terminals', { method: 'POST', body: { name: 'Counter 4', uuid: 'phase1a-device-4' } });
  const counter4 = r.json.terminal;
  r = await api(adminToken, `/api/terminals/${counter4.id}/authorize`, { method: 'POST' });
  assert.equal(r.status, 422, 'seat limit refused');
  assert.match(r.json.message, /includes 3 terminals/);
  assert.match(r.json.message, /Add seats/);

  // Free one seat, then race two authorizations for it: exactly one wins.
  r = await api(adminToken, `/api/terminals/${counter3.id}/revoke`, { method: 'POST' });
  assert.equal(r.status, 200);
  list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.seats.used, 2, 'revoked releases its seat');
  r = await api(adminToken, '/api/terminals', { method: 'POST', body: { name: 'Counter 5', uuid: 'phase1a-device-5' } });
  const counter5 = r.json.terminal;
  const [a, b] = await Promise.all([
    api(adminToken, `/api/terminals/${counter4.id}/authorize`, { method: 'POST' }),
    api(adminToken, `/api/terminals/${counter5.id}/authorize`, { method: 'POST' }),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [200, 422], `exactly one authorization wins: ${a.status}/${b.status}`);
  list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.seats.used, 3, 'never overshoots');

  // Revoked credential is refused for money, and revoked cannot re-authorize.
  const refused = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    headers: { 'X-Terminal-Credential': counter3Cred },
    body: saleBody(100, { idempotency_key: crypto.randomUUID() }),
  });
  assert.equal(refused.status, 403, 'revoked credential refused');
  assert.equal(refused.json.terminal_status, 'revoked');
  r = await api(adminToken, `/api/terminals/${counter3.id}/authorize`, { method: 'POST' });
  assert.equal(r.status, 422, 'revoked must re-pair, never re-authorize');
});

test('blocked keeps its seat and cannot move money; unblock restores the same credential', async () => {
  let r = await api(adminToken, `/api/terminals/${counter2.id}/block`, { method: 'POST' });
  assert.equal(r.status, 200);
  assert.equal(r.json.terminal.status, 'blocked');
  assert.ok(r.json.terminal.blocked_at);
  const list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.seats.used, 3, 'blocked still holds its seat');

  const refused = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    headers: { 'X-Terminal-Credential': counter2Cred },
    body: saleBody(100, { idempotency_key: crypto.randomUUID() }),
  });
  assert.equal(refused.status, 403, 'blocked credential refused for money');
  assert.equal(refused.json.terminal_status, 'blocked');
  // Reads still work so the cashier/admin can see why.
  const read = await api(adminToken, '/api/terminals', { headers: { 'X-Terminal-Credential': counter2Cred } });
  assert.equal(read.status, 200, 'reads unaffected');

  r = await api(adminToken, `/api/terminals/${counter2.id}/unblock`, { method: 'POST' });
  assert.equal(r.status, 200);
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    headers: { 'X-Terminal-Credential': counter2Cred },
    body: saleBody(100, { idempotency_key: crypto.randomUUID() }),
  });
  assert.equal(sale.status, 201, 'same credential sells again after unblock');
  assert.equal(dbq(`SELECT terminal_id FROM sale_invoices WHERE id=${sale.json.id};`), String(counter2.id));
});

test('mandatory idempotency in server mode; standalone behaviour unchanged when off', async () => {
  // Server mode is ON. Correction 1: identity gate fires first —
  // no credential at all is 401 terminal_identity_missing.
  let r = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(10, 'TEST 1A NOKEY EXPENSE') });
  assert.equal(r.status, 401, `expense without identity refused: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.code, 'terminal_identity_missing');
  // With an authorized identity, the mandatory-key gate applies.
  const cred = { 'X-Terminal-Credential': counter2Cred };
  r = await api(adminToken, '/api/expenses', { method: 'POST', headers: cred, body: expenseBody(10, 'TEST 1A NOKEY EXPENSE') });
  assert.equal(r.status, 422, `expense without key refused: ${JSON.stringify(r.json)}`);
  assert.match(r.json.message, /idempotency key/i);
  r = await api(adminToken, '/api/sale-invoices', { method: 'POST', headers: cred, body: saleBody(100) });
  assert.equal(r.status, 422, 'sale without key refused (entity-column endpoint, presence enforced)');
  r = await api(adminToken, '/api/payments', {
    method: 'POST', headers: cred,
    body: { party_type: 'customer', party_id: customerId, amount: 10, payment_date: '2026-12-12', payment_method: 'cash' },
  });
  assert.equal(r.status, 422, 'payment without key refused');
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST 1A NOKEY EXPENSE';"), '0', 'nothing posted');

  r = await api(adminToken, '/api/expenses', { method: 'POST', key: true, headers: cred, body: expenseBody(10, 'TEST 1A KEYED EXPENSE') });
  assert.equal(r.status, 201, 'with identity + key succeeds');

  // Turn server mode off: no-key each-POST-creates preserved exactly.
  r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: false } });
  assert.equal(r.status, 200);
  r = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(10, 'TEST 1A STANDALONE EXPENSE') });
  assert.equal(r.status, 201, 'standalone no-key expense creates');
  r = await api(adminToken, '/api/expenses', { method: 'POST', body: expenseBody(10, 'TEST 1A STANDALONE EXPENSE') });
  assert.equal(r.status, 201, 'standalone repeat creates again (documented)');
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST 1A STANDALONE EXPENSE';"), '2');
  // Registry retained across disable (downgrade path).
  const list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.server_mode, false);
  assert.ok(list.json.terminals.length >= 4, 'registry retained while off');
  assert.equal(list.json.seats.used, 3, 'seats still counted while off');

  r = await api(adminToken, '/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 200, 're-enable restores server mode');
  assert.equal(dbq("SELECT COUNT(*) FROM terminals WHERE kind='server';"), '1', 'same server row, no duplicate');
});

test('tombstone: replay after forced body expiry returns already_posted + entity ref, mismatch 409, never re-executes', async () => {
  const headers = { 'Idempotency-Key': 'phase1a-tombstone-1', 'X-Terminal-Credential': counter2Cred };
  const body = expenseBody(15, 'TEST 1A TOMBSTONE');
  const first = await api(adminToken, '/api/expenses', { method: 'POST', headers, body });
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const cashAfter = cashBalance();
  dbq(`UPDATE idempotency_records SET expires_at = ${Date.now() - 1000} WHERE idempotency_key='phase1a-tombstone-1';`);
  const replay = await api(adminToken, '/api/expenses', { method: 'POST', headers, body });
  assert.equal(replay.status, 200, JSON.stringify(replay.json));
  assert.equal(replay.json.already_posted, true);
  assert.equal(replay.json.tombstone, true);
  assert.equal(replay.json.result_entity_id, first.json.expense.id);
  assert.equal(dbq("SELECT COUNT(*) FROM expenses WHERE description='TEST 1A TOMBSTONE';"), '1');
  assert.equal(cashBalance(), cashAfter, 'money moved once');
  const mismatch = await api(adminToken, '/api/expenses', {
    method: 'POST', headers, body: expenseBody(16, 'TEST 1A TOMBSTONE'),
  });
  assert.equal(mismatch.status, 409, 'mismatch after expiry still 409');
  assert.equal(dbq("SELECT COUNT(*) FROM idempotency_records WHERE idempotency_key='phase1a-tombstone-1' AND tombstoned_at IS NOT NULL AND response_body IS NULL;"), '1',
    'row converted to tombstone');
});

test('atomic critical audit: forced audit failure rolls the drawer payout back', async () => {
  const cashBefore = cashBalance();
  const txnBefore = Number(dbq('SELECT COUNT(*) FROM cash_drawer_transactions;'));
  dbq(`CREATE TRIGGER phase1a_fail_audit BEFORE INSERT ON actor_events
       WHEN NEW.action = 'drawer_payout'
       BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END;`);
  try {
    const r = await api(adminToken, '/api/cash-drawer/transaction', {
      method: 'POST', key: true, headers: { 'X-Terminal-Credential': counter2Cred },
      body: { type: 'cash_out', amount: 25, notes: 'TEST 1A atomic audit' },
    });
    assert.equal(r.status, 500, `payout fails when audit fails: ${JSON.stringify(r.json)}`);
  } finally {
    dbq('DROP TRIGGER phase1a_fail_audit;');
  }
  assert.equal(cashBalance(), cashBefore, 'Cash in Hand unchanged — money action rolled back');
  assert.equal(Number(dbq('SELECT COUNT(*) FROM cash_drawer_transactions;')), txnBefore, 'no drawer transaction left behind');
  assert.equal(dbq("SELECT COUNT(*) FROM actor_events WHERE action='drawer_payout' AND detail LIKE '%atomic audit%';"), '0');

  // With the fault removed the same payout succeeds and audits atomically.
  const ok = await api(adminToken, '/api/cash-drawer/transaction', {
    method: 'POST', key: true, headers: { 'X-Terminal-Credential': counter2Cred },
    body: { type: 'cash_out', amount: 25, notes: 'TEST 1A atomic audit ok' },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(cashBalance(), cashBefore - 25);
  assert.equal(dbq("SELECT COUNT(*) FROM actor_events WHERE action='drawer_payout' AND detail LIKE '%atomic audit ok%';"), '1',
    'audit row committed with the payout');
});

test('legacy grandfathering integration: seats unset/0 Platinum authorizes beyond 3; expired licence blocks new authorizations, not existing counters', async () => {
  setLicense({ tier: 'platinum', exp: FUTURE_EXP }); // no seats = legacy unlimited
  let list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.seats.unlimited, true);
  assert.equal(list.json.seats.allowed, null);
  assert.equal(list.json.entitlement.source, 'legacy-grandfathered');
  for (const n of [6, 7]) {
    const created = await api(adminToken, '/api/terminals', { method: 'POST', body: { name: `Counter ${n}`, uuid: `phase1a-device-${n}` } });
    const auth = await api(adminToken, `/api/terminals/${created.json.terminal.id}/authorize`, { method: 'POST' });
    assert.equal(auth.status, 200, `legacy unlimited authorizes counter ${n} beyond 3 seats`);
  }
  list = await api(adminToken, '/api/terminals');
  assert.ok(list.json.seats.used > 3, `used ${list.json.seats.used} > 3 under grandfathering`);

  setLicense({ tier: 'platinum', seats: 0, exp: FUTURE_EXP });
  list = await api(adminToken, '/api/terminals');
  assert.equal(list.json.seats.unlimited, true, 'seats:0 also grandfathered');

  // Expired licence: no NEW authorizations, existing counter still sells.
  const created = await api(adminToken, '/api/terminals', { method: 'POST', body: { name: 'Counter 8', uuid: 'phase1a-device-8' } });
  setLicense({ tier: 'platinum', seats: 3, exp: Math.floor(Date.now() / 1000) - 3600 },
    { status: 'valid', expiresAt: '2020-01-01 00:00:00' });
  const auth = await api(adminToken, `/api/terminals/${created.json.terminal.id}/authorize`, { method: 'POST' });
  assert.equal(auth.status, 422, 'expired licence cannot authorize new terminals');
  const sale = await api(adminToken, '/api/sale-invoices', {
    method: 'POST',
    headers: { 'X-Terminal-Credential': counter2Cred },
    body: saleBody(100, { idempotency_key: crypto.randomUUID() }),
  });
  assert.equal(sale.status, 201, 'already-authorized counter never locked out mid-shift by expiry');
  setLicense({ tier: 'platinum', seats: 3, exp: FUTURE_EXP });
});

test('registry API permission: non-admin without server.manage cannot manage terminals', async () => {
  const created = await api(adminToken, '/api/users', {
    method: 'POST',
    body: { name: 'TEST PHASE1A CASHIER', email: 'phase1a-cashier@karobar.test', password: 'cashier-pass-1' },
  });
  assert.ok([200, 201].includes(created.status), JSON.stringify(created.json).slice(0, 200));
  const login = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'phase1a-cashier@karobar.test', password: 'cashier-pass-1' }),
  });
  const cashierToken = (await login.json()).token;
  assert.ok(cashierToken);
  assert.equal((await api(cashierToken, '/api/terminals')).status, 403, 'no server.view');
  assert.equal((await api(cashierToken, '/api/terminals', { method: 'POST', body: { name: 'Rogue' } })).status, 403, 'no server.manage');
  assert.equal((await api(cashierToken, '/api/server-mode', { method: 'POST', body: { enabled: false } })).status, 403);
  assert.equal((await api(cashierToken, `/api/terminals/${counter2.id}/revoke`, { method: 'POST' })).status, 403);
});
