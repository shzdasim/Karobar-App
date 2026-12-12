// Multi-terminal Phase 1B (2026-12-12): secure pairing + TLS transport.
//   - server identity: self-signed cert, fingerprint stability/rotation,
//     identity files outside the DB (restore = new trust event)
//   - TLS listener follows server mode; standalone opens nothing extra
//   - mDNS discovery payload (shop + uuid + fingerprint; human picks,
//     never first-responder) + responder answers PTR queries
//   - pairing: 6-digit single-use code, expiry, wrong-code attempts,
//     pending holds no credential, admin approval gates delivery,
//     credential only post-approval over TLS, delivered exactly once,
//     seat enforcement at approval, revoked device flagged on re-pair
//   - credential rotation confirm-transition (old works until confirm)
// Disposable scratch DB only; TEST parties only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3431;
const TLS_PORT = 3432;
const DISCOVERY_PORT = 15353;
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `phase1b-${process.pid}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'storage');
process.env.KAROBAR_IDENTITY_DIR = path.join(scratchDir, 'identity');
process.env.KAROBAR_TLS_PORT = String(TLS_PORT);
process.env.KAROBAR_DISCOVERY_PORT = String(DISCOVERY_PORT);
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let adminToken;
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
async function api(pathname, { method = 'GET', body = null, token = adminToken, headers = {}, key = false, https = false } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (key) h['Idempotency-Key'] = crypto.randomUUID();
  let payload;
  if (body !== null) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body); }
  if (!https) {
    const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { method, headers: h, body: payload });
    return { status: resp.status, json: await resp.json().catch(() => ({})) };
  }
  // Raw HTTPS with pinned-fingerprint verification done by the test.
  const { default: httpsMod } = await import('node:https');
  return new Promise((resolve, reject) => {
    const req = httpsMod.request({
      host: '127.0.0.1', port: TLS_PORT, path: pathname, method, headers: h,
      rejectUnauthorized: false, servername: 'karobar.local',
    }, (res) => {
      const peerFingerprint = res.socket.getPeerCertificate().fingerprint256;
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({
        status: res.statusCode,
        json: JSON.parse(data || '{}'),
        peerFingerprint,
      }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
function setLicense(payload) {
  const json = JSON.stringify(payload).replace(/'/g, "''");
  dbq(`DELETE FROM licenses;
       INSERT INTO licenses (license_key, payload, valid, status, expires_at)
       VALUES ('KRBL.testkey', '${json}', 1, 'valid', '2027-12-01 00:00:00');`);
}
const FUTURE_EXP = Math.floor(new Date('2027-12-01T00:00:00Z').getTime() / 1000);
const platinum = (seats) => ({
  tier: 'platinum', modules: ['server_terminals'], seats, exp: FUTURE_EXP,
});
async function enableServerMode() {
  const r = await api('/api/server-mode', { method: 'POST', body: { enabled: true } });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r;
}
async function openPairingCode() {
  const r = await api('/api/pairing/code', { method: 'POST', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.match(r.json.code, /^\d{6}$/);
  return r.json.code;
}
async function join(code, name, uuid) {
  return api('/api/pairing/join', {
    method: 'POST', token: null, https: true,
    body: { code, name, uuid, hostname: 'counter-pc', shell_version: '3.0.55' },
  });
}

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
  dbq(`INSERT INTO categories (name) VALUES ('TEST PHASE1B CAT');
       INSERT INTO brands (name) VALUES ('TEST PHASE1B BRAND');
       INSERT INTO customers (name, phone) VALUES ('TEST PHASE1B CUSTOMER','03005555556');`);
  customerId = Number(dbq("SELECT id FROM customers WHERE name='TEST PHASE1B CUSTOMER';"));
  const catId = Number(dbq("SELECT id FROM categories WHERE name='TEST PHASE1B CAT';"));
  const brandId = Number(dbq("SELECT id FROM brands WHERE name='TEST PHASE1B BRAND';"));
  dbq(`INSERT INTO products (product_code, name, pack_size, quantity, pack_purchase_price, pack_sale_price, unit_purchase_price, unit_sale_price, category_id, brand_id, barcode)
       VALUES ('PHASE1B-A','TEST PHASE1B PRODUCT',10,100000,100,150,10,15,${catId},${brandId},'998');`);
  productId = Number(dbq("SELECT id FROM products WHERE product_code='PHASE1B-A';"));
  dbq("UPDATE accounts SET current_balance = 100000, opening_balance = 100000 WHERE type='cash' AND is_default=1;");
  const open = await api('/api/cash-drawer/open', { method: 'POST', body: { opening_balance: 100000 } });
  assert.equal(open.status, 201, JSON.stringify(open.json));
  setLicense(platinum(3));
});

after(async () => {
  try {
    const discovery = (await import('../src/services/discovery.js')).default;
    const identity = (await import('../src/services/serverIdentity.js')).default;
    await discovery.stopDiscovery();
    await identity.stopTlsListener();
  } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
});

test('standalone: no TLS listener, identity stable, pairing refused', async () => {
  const id1 = await api('/api/server-identity');
  assert.equal(id1.status, 200, JSON.stringify(id1.json));
  assert.equal(id1.json.server_mode, false);
  assert.equal(id1.json.tls.listening, false);
  assert.equal(id1.json.discovery.advertising, false);
  assert.match(id1.json.identity.fingerprint, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  const id2 = await api('/api/server-identity');
  assert.equal(id2.json.identity.fingerprint, id1.json.identity.fingerprint);
  assert.equal(id2.json.identity.server_uuid, id1.json.identity.server_uuid);
  // Identity files exist outside the DB, key is 0600.
  const keyPath = path.join(scratchDir, 'identity', 'server-tls-key.pem');
  assert.ok(fs.existsSync(keyPath));
  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  // Pairing code cannot open while standalone.
  const code = await api('/api/pairing/code', { method: 'POST', body: {} });
  assert.equal(code.status, 422);
});

test('server mode on: TLS listener serves pinned cert, discovery payload complete', async () => {
  await enableServerMode();
  const status = await waitFor(async () => {
    const r = await api('/api/server-identity');
    return r.json.tls.listening && r.json.discovery.advertising ? r.json : null;
  }, 'tls+discovery up');
  // TLS handshake presents exactly the advertised fingerprint.
  const sock = tls.connect({
    host: '127.0.0.1', port: TLS_PORT, rejectUnauthorized: false, servername: 'karobar.local',
  });
  await new Promise((resolve, reject) => {
    sock.once('secureConnect', resolve);
    sock.once('error', reject);
  });
  assert.equal(sock.getPeerCertificate().fingerprint256, status.identity.fingerprint);
  sock.end();
  // Discovery payload: shop + uuid + fingerprint always present
  // (human selection contract), no secret material.
  const discovery = (await import('../src/services/discovery.js')).default;
  const payload = discovery.discoveryPayload(status.identity, { pairingOpen: true });
  assert.equal(payload.txt.uuid, status.identity.server_uuid);
  assert.equal(payload.txt.fp, status.identity.fingerprint);
  assert.ok(payload.txt.shop);
  assert.equal(payload.port, TLS_PORT);
  assert.ok(!JSON.stringify(payload).includes('PRIVATE'));
  // Responder packet: PTR query parses, response carries instance +
  // fingerprint TXT. (Live UDP send is EPERM-blocked in this sandbox;
  // the responder binds + advertises, proven above, and packet
  // encode/decode is pinned here. Real-network proof is 1F.)
  const query = Buffer.concat([
    Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0]),
    discovery.encodeName('_karobar._tcp.local'),
    Buffer.from([0, 12, 0x80, 0x01]), // PTR, unicast-response bit + IN
  ]);
  const questions = discovery.parseQuestions(query);
  assert.equal(questions[0].name, '_karobar._tcp.local');
  assert.equal(questions[0].type, 12);
  const answer = discovery.buildResponse(status.identity, { pairingOpen: true });
  assert.ok(answer.includes(Buffer.from(status.identity.server_uuid)));
  assert.ok(answer.includes(Buffer.from(status.identity.fingerprint)));
  assert.ok(answer.includes(Buffer.from('pairing=open')));
});

test('pairing lifecycle: code → pending (no credential) → approve → claim once', async () => {
  const code = await openPairingCode();
  const uuid = crypto.randomUUID();
  // Wrong code refused, attempt counted.
  const wrong = await join('000000' === code ? '111111' : '000000', 'Counter 2', uuid);
  assert.equal(wrong.status, 403);
  // Correct code over TLS: pending request, pairing secret, identity.
  const joined = await join(code, 'Counter 2', uuid);
  assert.equal(joined.status, 201, JSON.stringify(joined.json));
  assert.equal(joined.json.status, 'pending');
  assert.ok(joined.json.pairing_secret);
  assert.equal(joined.json.server.fingerprint, joined.peerFingerprint);
  assert.ok(!('credential' in joined.json));
  // Pending terminal holds NO credential in the DB.
  const hash = dbq(`SELECT COALESCE(credential_hash,'NULL') FROM terminals WHERE id=${joined.json.terminal_id};`);
  assert.equal(hash, 'NULL');
  // Code is single-use.
  const reuse = await join(code, 'Counter X', crypto.randomUUID());
  assert.equal(reuse.status, 403);
  // Claim before approval: pending, no credential.
  const early = await api('/api/pairing/claim', {
    method: 'POST', token: null, https: true,
    body: { request_id: joined.json.request_id, pairing_secret: joined.json.pairing_secret },
  });
  assert.equal(early.json.status, 'pending');
  assert.ok(!early.json.credential);
  // Wrong pairing secret refused.
  const badSecret = await api('/api/pairing/claim', {
    method: 'POST', token: null, https: true,
    body: { request_id: joined.json.request_id, pairing_secret: 'f'.repeat(64) },
  });
  assert.equal(badSecret.status, 403);
  // Admin approves: response contains NO credential.
  const approve = await api(`/api/pairing/requests/${joined.json.request_id}/approve`, { method: 'POST', body: {} });
  assert.equal(approve.status, 200, JSON.stringify(approve.json));
  assert.ok(!JSON.stringify(approve.json).includes('credential":"'));
  assert.equal(approve.json.terminal.status, 'authorized');
  // Claim delivers exactly once.
  const claim = await api('/api/pairing/claim', {
    method: 'POST', token: null, https: true,
    body: { request_id: joined.json.request_id, pairing_secret: joined.json.pairing_secret },
  });
  assert.equal(claim.json.status, 'approved');
  assert.match(claim.json.credential, new RegExp(`^${joined.json.terminal_id}\\|[0-9a-f]{64}$`));
  const claim2 = await api('/api/pairing/claim', {
    method: 'POST', token: null, https: true,
    body: { request_id: joined.json.request_id, pairing_secret: joined.json.pairing_secret },
  });
  assert.equal(claim2.status, 410);
  // The delivered credential sells + stamps attribution in server mode.
  const sale = await api('/api/sale-invoices', {
    method: 'POST', key: true,
    headers: { 'X-Terminal-Credential': claim.json.credential },
    body: {
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
      gross_amount: 100, total: 100, total_receive: 100,
      items: [{ product_id: productId, pack_size: 10, quantity: 10, price: 10, sub_total: 100 }],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
  const stamped = dbq(`SELECT terminal_id FROM sale_invoices WHERE id=${sale.json.id || sale.json.invoice?.id};`);
  assert.equal(Number(stamped), joined.json.terminal_id);
  // Stash for later tests.
  globalThis.__counter2 = { uuid, terminalId: joined.json.terminal_id, credential: claim.json.credential };
});

test('code expiry + attempt limit invalidate pairing', async () => {
  // Expired code.
  let code = await openPairingCode();
  dbq("UPDATE terminal_pairing_codes SET expires_at='2020-01-01T00:00:00.000Z' WHERE status='active';");
  const expired = await join(code, 'Counter Late', crypto.randomUUID());
  assert.equal(expired.status, 403);
  assert.match(expired.json.message, /expired/);
  // Five wrong attempts kill the code; even the right code then fails.
  code = await openPairingCode();
  const wrongCode = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    const r = await join(wrongCode, 'Counter Guess', crypto.randomUUID());
    assert.equal(r.status, 403);
  }
  const afterLimit = await join(code, 'Counter Guess', crypto.randomUUID());
  assert.equal(afterLimit.status, 403);
});

test('rejection: no credential, pending row closed, claim says rejected', async () => {
  const code = await openPairingCode();
  const joined = await join(code, 'Counter Nope', crypto.randomUUID());
  assert.equal(joined.status, 201);
  const reject = await api(`/api/pairing/requests/${joined.json.request_id}/reject`, { method: 'POST', body: {} });
  assert.equal(reject.status, 200);
  const claim = await api('/api/pairing/claim', {
    method: 'POST', token: null, https: true,
    body: { request_id: joined.json.request_id, pairing_secret: joined.json.pairing_secret },
  });
  assert.equal(claim.json.status, 'rejected');
  assert.ok(!claim.json.credential);
  assert.equal(dbq(`SELECT status FROM terminals WHERE id=${joined.json.terminal_id};`), 'revoked');
});

test('seat enforcement at pairing approval (3 seats: server + 2)', async () => {
  // Counter 2 already authorized (seat 2). Pair Counter 3 (seat 3 OK),
  // then Counter 4 approval must hit the seat wall.
  let code = await openPairingCode();
  const j3 = await join(code, 'Counter 3', crypto.randomUUID());
  assert.equal(j3.status, 201, JSON.stringify(j3.json));
  const a3 = await api(`/api/pairing/requests/${j3.json.request_id}/approve`, { method: 'POST', body: {} });
  assert.equal(a3.status, 200, JSON.stringify(a3.json));
  code = await openPairingCode();
  const j4 = await join(code, 'Counter 4', crypto.randomUUID());
  assert.equal(j4.status, 201);
  const a4 = await api(`/api/pairing/requests/${j4.json.request_id}/approve`, { method: 'POST', body: {} });
  assert.equal(a4.status, 422);
  assert.match(a4.json.message, /seats are in use/);
  // Still pending, still no credential.
  assert.equal(dbq(`SELECT status FROM terminals WHERE id=${j4.json.terminal_id};`), 'pending');
  globalThis.__counter4 = j4.json;
});

test('block/unblock/revoke + revoked device re-pair is flagged, not silent', async () => {
  const { terminalId, uuid } = globalThis.__counter2;
  const block = await api(`/api/terminals/${terminalId}/block`, { method: 'POST', body: {} });
  assert.equal(block.status, 200);
  const unblock = await api(`/api/terminals/${terminalId}/unblock`, { method: 'POST', body: {} });
  assert.equal(unblock.status, 200);
  const revoke = await api(`/api/terminals/${terminalId}/revoke`, { method: 'POST', body: {} });
  assert.equal(revoke.status, 200);
  // Same device pairs again: allowed to REQUEST, flagged, approval
  // still required (seat freed by revoke; Counter 4 still pending).
  const code = await openPairingCode();
  const rejoined = await join(code, 'Counter 2', uuid);
  assert.equal(rejoined.status, 201, JSON.stringify(rejoined.json));
  assert.notEqual(rejoined.json.terminal_id, terminalId);
  const list = await api('/api/pairing/requests');
  const req = list.json.requests.find((r) => r.id === rejoined.json.request_id);
  assert.equal(req.previously_revoked, true);
  assert.equal(req.status, 'pending');
  const claim = await api('/api/pairing/claim', {
    method: 'POST', token: null, https: true,
    body: { request_id: rejoined.json.request_id, pairing_secret: rejoined.json.pairing_secret },
  });
  assert.equal(claim.json.status, 'pending');
  assert.ok(!claim.json.credential);
});

test('credential rotation confirm-transition: old works until confirm', async () => {
  // Counter 3 is authorized; issue its credential via claim path data:
  // rotate immediately first to get a known current credential.
  const counter3Id = Number(dbq("SELECT id FROM terminals WHERE name='Counter 3' AND status='authorized';"));
  const immediate = await api(`/api/terminals/${counter3Id}/rotate-credential`, { method: 'POST', body: {} });
  assert.equal(immediate.status, 200);
  const oldCred = immediate.json.credential;
  const begin = await api(`/api/terminals/${counter3Id}/rotate-credential/confirm-transition`, { method: 'POST', body: {} });
  assert.equal(begin.status, 200, JSON.stringify(begin.json));
  const newCred = begin.json.credential;
  assert.notEqual(newCred, oldCred);
  const auth = (await import('../src/auth.js')).default;
  // Both authenticate during the window; new one is flagged.
  const oldResolved = await auth.resolveTerminalCredential(oldCred);
  assert.equal(oldResolved.status, 'authorized');
  const newResolved = await auth.resolveTerminalCredential(newCred);
  assert.equal(newResolved.status, 'authorized');
  assert.equal(newResolved.rotation_pending, true);
  // Confirm over TLS with the new credential.
  const confirm = await api('/api/terminals/credential/confirm', {
    method: 'POST', token: null, https: true, body: {},
    headers: { 'X-Terminal-Credential': newCred },
  });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.json));
  // Old is now dead, new is current.
  assert.equal((await auth.resolveTerminalCredential(oldCred)).invalid, true);
  const after = await auth.resolveTerminalCredential(newCred);
  assert.equal(after.status, 'authorized');
  assert.ok(!after.rotation_pending);
});

test('identity rotation: fingerprint changes, previous remembered, TLS serves new cert', async () => {
  const before = await api('/api/server-identity');
  const rotate = await api('/api/server-identity/rotate', { method: 'POST', body: {} });
  assert.equal(rotate.status, 200, JSON.stringify(rotate.json));
  assert.notEqual(rotate.json.identity.fingerprint, before.json.identity.fingerprint);
  assert.equal(rotate.json.identity.previous_fingerprint, before.json.identity.fingerprint);
  assert.equal(rotate.json.identity.server_uuid, before.json.identity.server_uuid);
  const status = await waitFor(async () => {
    const r = await api('/api/server-identity');
    return r.json.tls.listening ? r.json : null;
  }, 'tls back up after rotation');
  const sock = tls.connect({
    host: '127.0.0.1', port: TLS_PORT, rejectUnauthorized: false, servername: 'karobar.local',
  });
  await new Promise((resolve, reject) => {
    sock.once('secureConnect', resolve);
    sock.once('error', reject);
  });
  assert.equal(sock.getPeerCertificate().fingerprint256, status.identity.fingerprint);
  sock.end();
});

test('server mode off: TLS + discovery stop, standalone regression', async () => {
  const off = await api('/api/server-mode', { method: 'POST', body: { enabled: false } });
  assert.equal(off.status, 200);
  const status = await api('/api/server-identity');
  assert.equal(status.json.tls.listening, false);
  assert.equal(status.json.discovery.advertising, false);
  // Standalone sale without credential/key still works.
  const sale = await api('/api/sale-invoices', {
    method: 'POST',
    body: {
      invoice_type: 'debit', sale_type: 'retail', wholesale_type: 'unit',
      customer_id: customerId, date: '2026-12-12', payment_method: 'cash',
      gross_amount: 50, total: 50, total_receive: 50,
      items: [{ product_id: productId, pack_size: 10, quantity: 5, price: 10, sub_total: 50 }],
    },
  });
  assert.equal(sale.status, 201, JSON.stringify(sale.json));
});
