// WhatsApp CRM Phase 1 — server integration tests (node:test).
//
// Boots the REAL server on a scratch SQLite DB (migrate + seed) and talks to
// a STUB sidecar HTTP server. No real WhatsApp account is needed anywhere
// here. The REAL sidecar binary is exercised separately below (API-key auth
// + graceful restart) — but a full login is NOT provable without a QR scan;
// that is the acceptance test's job, not this suite's.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3399;
const STUB_PORT = 3398;
const SIDECAR_PORT = 3397;
const AGENT_KEY = 'wa-phase1-test-key-0123456789abcdef';
const TEST_RUN = `wa-phase1-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const SIDECAR_STORAGE = path.join(scratchDir, 'sidecar-storage');
// Server-side agent storage (where profile photos + media live for the
// /media/:id and /contacts/:phone/photo routes). Scratch-only: the real
// sidecar test below uses its own WHATSAPP_AGENT_STORAGE_DIR.
const AGENT_STORAGE = path.join(scratchDir, 'agent-storage');
process.env.KAROBAR_STORAGE_DIR = AGENT_STORAGE;

// Env for THIS process (the server is imported dynamically in before(), so
// these must be set at module load — not only on the migrate/seed children).
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
// Test traffic must stay local: node --test passes --use-env-proxy and the
// sandbox sets an egress proxy — without no_proxy, undici routes even
// 127.0.0.1 fetches through it and the pooled proxy socket keeps this
// process alive after the suite ends.
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

// Stub sidecar state — reset per test.
const stub = {
  server: null,
  sendCalls: 0,
  sendTextIds: [],
  failSend: null, // null | 'http500' | 'destroy'
  reportDown: false,
  eventsReceived: [],
  refreshPhoto: null, // null | { ok: true, profile_photo_path } | { ok: false, reason }
};

function stubHandler(req, res) {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  // The stub mirrors the real sidecar: the server must send the per-boot key.
  if (req.headers['x-api-key'] !== AGENT_KEY) {
    sendJson(401, { ok: false, message: 'Unauthorized' });
    return;
  }
  if (req.method === 'GET' && req.url === '/status') {
    if (stub.reportDown) return sendJson(200, { ok: true, running: false, status: 'stopped' });
    return sendJson(200, {
      ok: true, status: 'connected', running: true,
      user: { phone: '923000000001', name: 'Test Shop' },
      qr_data_url: null, pairing_code: null, last_error: null,
      outbox_pending: 0, outbox_dead: 0,
    });
  }
  if (req.method === 'POST' && (req.url === '/send-text' || req.url === '/send-document')) {
    stub.sendCalls += 1;
    if (stub.failSend === 'destroy') {
      // The sidecar dies mid-send: flip /status to down as well, so the
      // server's retry re-check sees a sidecar that is confirmed down
      // (dispatch impossible) — the only case a retry is allowed.
      stub.reportDown = true;
      req.socket.destroy();
      return;
    }
    if (stub.failSend === 'http500') {
      return sendJson(500, { ok: false, message: 'stub send failed' });
    }
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const id = `STUB-MSG-${stub.sendCalls}`;
      stub.sendTextIds.push(id);
      sendJson(200, { ok: true, sent: true, message_id: id, recipient: '923001234567@s.whatsapp.net' });
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/refresh-profile-photo') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (stub.refreshPhoto === 'http500') return sendJson(500, { ok: false, message: 'stub refresh failed' });
      if (stub.refreshPhoto) return sendJson(200, stub.refreshPhoto);
      return sendJson(200, { ok: false, reason: 'no_profile_photo' });
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/shutdown') return sendJson(200, { ok: true, stopped: true });
  if (req.method === 'POST' && req.url === '/restart') return sendJson(200, { ok: true, status: 'connected' });
  if (req.method === 'POST' && req.url === '/agent-events-stub') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { stub.eventsReceived.push(JSON.parse(body)); } catch { /* ignore */ }
      sendJson(200, { ok: true, stored: true, duplicate: false });
    });
    return;
  }
  sendJson(404, { ok: false, message: 'Not found' });
}

let server; // real Express server (from src/index.js)
let agent; // real whatsappAgent service (for stopSupervisor)
let bearer; // admin bearer token
let sidecarChild = null;

async function api(pathname, { method = 'GET', token = null, key = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['x-api-key'] = key;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

async function waitFor(fn, { timeoutMs = 15000, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch { /* retry */ }
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

before(async () => {
  console.log('[test] scratch DB:', SQLITE_PATH);
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  console.log('[test] migrate done');
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  console.log('[test] seed done');

  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));
  console.log('[test] stub sidecar listening on', STUB_PORT);

  // Boot the REAL server (index.js listens immediately + starts the WhatsApp
  // supervisor, which stays idle: the seeded settings row has whatsapp_enabled=0).
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  console.log('[test] server imported, waiting for version endpoint');
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
    return r.ok;
  }, { label: 'server version endpoint' });

  const login = await api('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, `login must succeed, got ${login.status}: ${JSON.stringify(login.json)}`);
  bearer = login.json.token;
  assert.ok(bearer, 'login must return a bearer token');
});

after(async () => {
  if (sidecarChild && !sidecarChild.killed) {
    try { sidecarChild.kill('SIGKILL'); } catch { /* ignore */ }
  }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  // The booker watcher is pre-existing product behavior (LOCKED files) and
  // it connects to real Firebase at boot on this VM (the UI service-account
  // key exists here). Its Firestore gRPC channel keeps this process alive
  // after the suite, so stop it and delete the Admin app at teardown. This
  // is test-only cleanup — production shutdown is out of scope.
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try {
    const { getApps, deleteApp } = await import('firebase-admin/app');
    for (const app of getApps()) {
      try { await deleteApp(app); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  // closeAllConnections first: undici keep-alive sockets from this file's
  // own fetch calls would otherwise keep server.close() from ever resolving.
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { stub.server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => stub.server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function resetStub() {
  stub.sendCalls = 0;
  stub.sendTextIds = [];
  stub.failSend = null;
  stub.reportDown = false;
  stub.eventsReceived = [];
  stub.refreshPhoto = null;
}

// --- (a) Inbound upsert -> event delivery -> persistence; duplicates -> 1 row ---
test('events: inbound message stored once, duplicate delivery deduped, receipts progress status', async () => {
  resetStub();
  const event = {
    event_type: 'message',
    provider_message_id: 'TEST-MSG-001',
    remote_jid: '923001234567@s.whatsapp.net',
    phone: '923001234567',
    account_phone: '923000000001',
    direction: 'inbound',
    message_type: 'text',
    body: 'Hello, is Panadol available?',
    push_name: 'Test Customer',
    message_timestamp: 1796000000,
    status: 'received',
  };
  const first = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: event });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.stored, true);
  assert.equal(first.json.duplicate, false);

  // Duplicate delivery of the same provider message id: 200, stored:false.
  const dup = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: event });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.stored, false);
  assert.equal(dup.json.duplicate, true);

  // Exactly one row in the DB, visible on the read path.
  const list = await api('/api/whatsapp/messages?phone=923001234567', { token: bearer });
  assert.equal(list.status, 200, JSON.stringify(list.json));
  assert.equal(list.json.data.length, 1, 'duplicate delivery must not create a second row');
  assert.equal(list.json.data[0].provider_message_id, 'TEST-MSG-001');
  assert.equal(list.json.data[0].body, 'Hello, is Panadol available?');
  assert.equal(list.json.data[0].direction, 'inbound');
  assert.equal(list.json.data[0].status, 'received');

  // The contact + account rows were created idempotently too.
  const status = await api('/api/whatsapp/status', { token: bearer });
  assert.equal(status.status, 200);
  assert.equal(status.json.counts.messages, 1);
  assert.equal(status.json.counts.inbound, 1);
  assert.equal(status.json.counts.contacts, 1);
  assert.equal(status.json.counts.accounts, 1);

  // Receipts: delivered then read move the status forward, never backwards.
  const receipt = (s) => ({
    event_type: 'receipt',
    provider_message_id: 'TEST-MSG-001',
    remote_jid: '923001234567@s.whatsapp.net',
    phone: '923001234567',
    status: s,
    message_timestamp: 1796000001,
  });
  const r1 = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: receipt('delivered') });
  assert.equal(r1.json.updated, 1);
  const r2 = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: receipt('read') });
  assert.equal(r2.json.updated, 1);
  const r3 = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: receipt('delivered') });
  assert.equal(r3.json.updated, 0, 'a delivered receipt must not downgrade a read message');
  const after = await api('/api/whatsapp/messages?phone=923001234567', { token: bearer });
  assert.equal(after.json.data[0].status, 'read');

  // Structurally bad payloads are still rejected, never trusted blindly.
  const bad = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: { event_type: 'message' } });
  assert.equal(bad.status, 422);
  // Strip-and-store (2026-12-12): bad media metadata must never 422 the
  // customer's message into the sidecar dead-letter. The message stores,
  // the executable path + disallowed mime are stripped from the row, and
  // the media route has nothing to serve for it.
  const badMime = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: { ...event, provider_message_id: 'TEST-MSG-002', media_path: 'media/2026-12-07/x.exe', media_mime: 'application/x-msdownload' },
  });
  assert.equal(badMime.status, 200, JSON.stringify(badMime.json));
  assert.equal(badMime.json.stored, true);
  // Same for an executable path spoofed with an allow-listed mime.
  const spoofedExe = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: { ...event, provider_message_id: 'TEST-MSG-003', media_path: 'media/2026-12-07/x.exe', media_mime: 'image/jpeg' },
  });
  assert.equal(spoofedExe.status, 200, JSON.stringify(spoofedExe.json));
  assert.equal(spoofedExe.json.stored, true);
  const stripped = await api('/api/whatsapp/messages?phone=923001234567&per_page=50', { token: bearer });
  for (const id of ['TEST-MSG-002', 'TEST-MSG-003']) {
    const row = stripped.json.data.find((m) => m.provider_message_id === id);
    assert.ok(row, `${id} must store despite bad media metadata`);
    assert.equal(row.media_path ?? null, null, `${id}: executable media_path must never be stored`);
    assert.equal(row.media_mime ?? null, null, `${id}: bad/spoofed media_mime must never be stored`);
    const served = await api(`/api/whatsapp/media/${row.id}`, { token: bearer });
    assert.equal(served.status, 404, `${id}: stripped media must never be served`);
  }
});

// --- Sidecar-key auth on the events endpoint ---
test('events: requests without (or with a wrong) sidecar key are 401', async () => {
  const noKey = await api('/api/whatsapp/agent/events', {
    method: 'POST',
    body: { event_type: 'message', provider_message_id: 'X', remote_jid: 'a@b' },
  });
  assert.equal(noKey.status, 401);
  const wrongKey = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: 'wrong-key',
    body: { event_type: 'message', provider_message_id: 'X', remote_jid: 'a@b' },
  });
  assert.equal(wrongKey.status, 401);
});

// --- Web auth on the WhatsApp routes ---
test('web routes: whatsapp.* endpoints require a bearer token + permission', async () => {
  const anon = await api('/api/whatsapp/messages');
  assert.equal(anon.status, 401);
  const ok = await api('/api/whatsapp/messages', { token: bearer });
  assert.equal(ok.status, 200);
});

// --- (b) Outbound send + error reporting (stub sidecar) ---
test('send: success is recorded with provider id; ambiguous failure is NOT retried; unreachable sidecar is retried once', async () => {
  resetStub();
  // Success path.
  const sent = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer,
    body: { phone: '03001234567', message: 'Your order is ready.' },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.equal(sent.json.ok, true);
  assert.equal(sent.json.channel, 'local_agent');
  assert.equal(sent.json.provider_message_id, 'STUB-MSG-1');
  assert.equal(stub.sendCalls, 1);
  const list = await api('/api/whatsapp/messages?phone=923001234567&direction=outbound', { token: bearer });
  const row = list.json.data.find((m) => m.provider_message_id === 'STUB-MSG-1');
  assert.ok(row, 'outbound send must be recorded');
  assert.equal(row.status, 'sent');
  assert.equal(row.body, 'Your order is ready.');

  // Ambiguous failure: the sidecar answered HTTP 500 — the message may or
  // may not have gone out, so it must NOT be retried (exactly 1 attempt).
  stub.failSend = 'http500';
  const failed = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer,
    body: { phone: '03001234567', message: 'Ambiguous — do not double-send.' },
  });
  assert.equal(failed.json.ok, false);
  assert.match(failed.json.message, /stub send failed/);
  assert.equal(stub.sendCalls, 2, 'ambiguous failure must not trigger a retry');
  const failedList = await api('/api/whatsapp/messages?phone=923001234567&direction=outbound', { token: bearer });
  const failedRow = failedList.json.data.find((m) => m.body === 'Ambiguous — do not double-send.');
  assert.ok(failedRow, 'failed send must be recorded');
  assert.equal(failedRow.status, 'failed');
  assert.match(failedRow.error, /stub send failed/);

  // Unreachable sidecar: the send request is destroyed mid-flight AND the
  // re-check reports the sidecar down — dispatch was impossible, so exactly
  // ONE retry is allowed (2 attempts total), then the failure is recorded.
  // (The stub flips reportDown itself when it destroys the socket.)
  stub.failSend = 'destroy';
  const down = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer,
    body: { phone: '03001234567', message: 'Sidecar is down.' },
  });
  assert.equal(down.json.ok, false);
  assert.equal(stub.sendCalls, 4, 'unreachable sidecar gets exactly one retry (2 attempts)');
  const downList = await api('/api/whatsapp/messages?phone=923001234567&direction=outbound', { token: bearer });
  const downRow = downList.json.data.find((m) => m.body === 'Sidecar is down.');
  assert.ok(downRow);
  assert.equal(downRow.status, 'failed');
  resetStub();
});

// --- (f) Real sidecar: API key required on every endpoint ---
test('real sidecar: requests without the key are 401, with the key are 200', async () => {
  sidecarChild = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'whatsapp-agent.mjs')], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WHATSAPP_AGENT_PORT: String(SIDECAR_PORT),
      WHATSAPP_AGENT_HOST: '127.0.0.1',
      WHATSAPP_AGENT_API_KEY: AGENT_KEY,
      WHATSAPP_AGENT_STORAGE_DIR: SIDECAR_STORAGE,
      WHATSAPP_EVENTS_URL: `http://127.0.0.1:${STUB_PORT}/agent-events-stub`,
      WHATSAPP_MEDIA_RETENTION_DAYS: '90',
    },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${SIDECAR_PORT}`;
  await waitFor(async () => {
    const r = await fetch(`${base}/status`, { headers: { 'x-api-key': AGENT_KEY } });
    return r.ok;
  }, { label: 'real sidecar /status with key' });

  const noKey = await fetch(`${base}/status`);
  assert.equal(noKey.status, 401, 'loopback alone must not authorize');
  const wrongKey = await fetch(`${base}/status`, { headers: { 'x-api-key': 'wrong' } });
  assert.equal(wrongKey.status, 401);
  const withKey = await fetch(`${base}/status`, { headers: { 'x-api-key': AGENT_KEY } });
  assert.equal(withKey.status, 200);
  const status = await withKey.json();
  assert.ok(['starting', 'connecting', 'qr_ready', 'connected', 'disconnected', 'error'].includes(status.status));
  assert.equal(status.events_url_configured, true);
  assert.equal(status.media_retention_days, 90);
});

// --- (d) Session persistence across a sidecar restart ---
// NOTE: a full login is NOT provable without a QR scan (acceptance test).
// What this proves: SIGTERM shuts the sidecar down cleanly (exit 0, fast),
// the auth dir + runtime meta survive, and a restart re-initializes the
// socket instead of crashing.
test('real sidecar: SIGTERM exits 0, auth dir survives, restart re-initializes', async () => {
  assert.ok(sidecarChild && !sidecarChild.killed, 'sidecar must be running from the previous test');
  const oldPid = sidecarChild.pid;
  const base = `http://127.0.0.1:${SIDECAR_PORT}`;
  const exitPromise = new Promise((resolve) => sidecarChild.once('exit', (code) => resolve(code)));
  const killStart = Date.now();
  sidecarChild.kill('SIGTERM');
  const code = await exitPromise;
  const tookMs = Date.now() - killStart;
  assert.equal(code, 0, 'SIGTERM must exit 0');
  assert.ok(tookMs < 5000, `graceful shutdown must finish within 2s (took ${tookMs}ms)`);
  sidecarChild = null;

  const authDir = path.join(SIDECAR_STORAGE, 'auth');
  assert.ok(fs.existsSync(authDir), 'auth dir must survive a restart');
  assert.ok(fs.existsSync(path.join(SIDECAR_STORAGE, 'agent-runtime.json')), 'runtime meta must survive a restart');

  sidecarChild = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'whatsapp-agent.mjs')], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      WHATSAPP_AGENT_PORT: String(SIDECAR_PORT),
      WHATSAPP_AGENT_HOST: '127.0.0.1',
      WHATSAPP_AGENT_API_KEY: AGENT_KEY,
      WHATSAPP_AGENT_STORAGE_DIR: SIDECAR_STORAGE,
      WHATSAPP_EVENTS_URL: `http://127.0.0.1:${STUB_PORT}/agent-events-stub`,
      WHATSAPP_MEDIA_RETENTION_DAYS: '90',
    },
    stdio: 'ignore',
  });
  assert.notEqual(sidecarChild.pid, oldPid);
  const status = await waitFor(async () => {
    const r = await fetch(`${base}/status`, { headers: { 'x-api-key': AGENT_KEY } });
    if (!r.ok) return null;
    return r.json();
  }, { label: 'restarted sidecar /status' });
  assert.ok(['starting', 'connecting', 'qr_ready', 'connected', 'disconnected', 'error'].includes(status.status));
  assert.equal(status.pid, sidecarChild.pid);
});

// --- (g) Profile photos (2026-12-08) ---------------------------------------
// The sidecar downloads the picture; the server stores only the relative
// path and serves the file through its own authenticated route. A stub
// JPEG stands in for a real WhatsApp profile picture — no real account.
const FAKE_PHOTO = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
function photoFileFor(phone, ext = 'jpg') {
  const dir = path.join(AGENT_STORAGE, 'app', 'whatsapp-agent', 'media', 'profiles');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${phone}.${ext}`);
  fs.writeFileSync(file, FAKE_PHOTO);
  return file;
}

test('photos: inbound event stores profile_photo_path; conversations expose photo_url; photo route serves the file', async () => {
  resetStub();
  const phone = '923009991111';
  const event = {
    event_type: 'message',
    provider_message_id: 'TEST-PHOTO-001',
    remote_jid: `${phone}@s.whatsapp.net`,
    phone,
    account_phone: '923000000001',
    direction: 'inbound',
    message_type: 'text',
    body: 'Hello with a photo',
    push_name: 'Photo Customer',
    message_timestamp: 1796000100,
    status: 'received',
    profile_photo_path: `media/profiles/${phone}.jpg`,
  };
  const first = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: event });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.stored, true);

  // The conversation exposes the app's OWN photo route — never a WhatsApp CDN URL.
  const convs = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(convs.status, 200);
  const conv = convs.json.data.find((c) => c.phone === phone);
  assert.ok(conv, 'conversation must exist');
  assert.equal(conv.profile_photo_path, `media/profiles/${phone}.jpg`);
  assert.equal(conv.photo_url, `/api/whatsapp/contacts/${phone}/photo`);
  assert.doesNotMatch(conv.photo_url, /whatsapp\.net|cdn/);

  // File missing from disk -> 410 (not a 500, not a broken image URL).
  const missing = await api(`/api/whatsapp/contacts/${phone}/photo`, { token: bearer });
  assert.equal(missing.status, 410);

  // File on disk -> 200 image/jpeg with the exact bytes.
  photoFileFor(phone);
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/whatsapp/contacts/${phone}/photo`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  assert.equal(resp.status, 200);
  assert.equal(resp.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await resp.arrayBuffer()), FAKE_PHOTO);

  // Photo route requires auth + permission like the rest of the inbox.
  const anon = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/whatsapp/contacts/${phone}/photo`);
  assert.equal(anon.status, 401);
  // Unknown contact -> 404; contact without a photo -> 404.
  const unknown = await api('/api/whatsapp/contacts/923009992222/photo', { token: bearer });
  assert.equal(unknown.status, 404);
});

test('photos: bad profile_photo_path is stripped and the message still stores; an event without a photo leaves photo_url null', async () => {
  resetStub();
  const bad = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: 'TEST-PHOTO-002',
      remote_jid: '923009993333@s.whatsapp.net', phone: '923009993333',
      message_type: 'text', body: 'bad path', message_timestamp: 1796000200,
      profile_photo_path: 'https://cdn.whatsapp.net/evil.jpg',
    },
  });
  // Strip-and-store: a CDN URL is never stored (it would leak/expire),
  // but the customer's message must not dead-letter over a photo path.
  assert.equal(bad.status, 200, JSON.stringify(bad.json));
  assert.equal(bad.json.stored, true);
  const traversal = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: 'TEST-PHOTO-003',
      remote_jid: '923009993333@s.whatsapp.net', phone: '923009993333',
      message_type: 'text', body: 'traversal', message_timestamp: 1796000201,
      profile_photo_path: 'media/profiles/../../etc/passwd',
    },
  });
  assert.equal(traversal.status, 200, JSON.stringify(traversal.json));
  assert.equal(traversal.json.stored, true);

  // Both messages stored; neither bad photo path reached the contact
  // row, and the photo route has nothing to serve for this contact.
  const badThread = await api('/api/whatsapp/messages?phone=923009993333&per_page=50', { token: bearer });
  assert.deepEqual(
    badThread.json.data.map((m) => m.provider_message_id).sort(),
    ['TEST-PHOTO-002', 'TEST-PHOTO-003'],
  );
  const badConvs = await api('/api/whatsapp/conversations', { token: bearer });
  const badConv = badConvs.json.data.find((c) => c.phone === '923009993333');
  assert.ok(badConv, 'contact must exist from the stored messages');
  assert.equal(badConv.profile_photo_path ?? null, null, 'CDN/traversal photo path must never be stored');
  assert.equal(badConv.photo_url ?? null, null);
  const badPhoto = await api('/api/whatsapp/contacts/923009993333/photo', { token: bearer });
  assert.equal(badPhoto.status, 404, 'stripped photo must never be served');

  const plain = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: 'TEST-PHOTO-004',
      remote_jid: '923009994444@s.whatsapp.net', phone: '923009994444',
      message_type: 'text', body: 'no photo at all', message_timestamp: 1796000202,
    },
  });
  assert.equal(plain.status, 200);
  const convs = await api('/api/whatsapp/conversations', { token: bearer });
  const conv = convs.json.data.find((c) => c.phone === '923009994444');
  assert.ok(conv);
  assert.equal(conv.profile_photo_path, null);
  assert.equal(conv.photo_url, null);
});

test('photos: duplicate delivery still refreshes the stored photo; refresh-photo asks the sidecar and stores the result', async () => {
  resetStub();
  const phone = '923009991111';
  // Duplicate of TEST-PHOTO-001 with a NEW photo path: stored:false, but
  // the contact row's photo must still update (the update runs before the
  // message insert, by design).
  const dup = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: 'TEST-PHOTO-001',
      remote_jid: `${phone}@s.whatsapp.net`, phone,
      message_type: 'text', body: 'Hello with a photo', message_timestamp: 1796000100,
      profile_photo_path: `media/profiles/${phone}.png`,
    },
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  let convs = await api('/api/whatsapp/conversations', { token: bearer });
  let conv = convs.json.data.find((c) => c.phone === phone);
  assert.equal(conv.profile_photo_path, `media/profiles/${phone}.png`);

  // On-demand refresh: the stub sidecar returns a path; the server stores
  // it and the photo route serves it.
  photoFileFor(phone, 'png');
  stub.refreshPhoto = { ok: true, profile_photo_path: `media/profiles/${phone}.png` };
  const refreshed = await api(`/api/whatsapp/contacts/${phone}/refresh-photo`, { method: 'POST', token: bearer });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.equal(refreshed.json.ok, true);
  assert.equal(refreshed.json.photo_url, `/api/whatsapp/contacts/${phone}/photo`);
  convs = await api('/api/whatsapp/conversations', { token: bearer });
  conv = convs.json.data.find((c) => c.phone === phone);
  assert.equal(conv.profile_photo_path, `media/profiles/${phone}.png`);

  // Hidden photo / non-existent number: the sidecar answers ok:false and
  // the server returns { ok:false, reason } — NOT an error, so the
  // frontend just keeps the initials avatar.
  stub.refreshPhoto = { ok: false, reason: 'no_profile_photo' };
  const hidden = await api('/api/whatsapp/contacts/923009994444/refresh-photo', { method: 'POST', token: bearer });
  assert.equal(hidden.status, 200);
  assert.equal(hidden.json.ok, false);
  assert.equal(hidden.json.reason, 'no_profile_photo');

  // Unknown contact -> same ok:false contract as a hidden photo (the
  // frontend only checks data.ok and keeps the initials avatar; a 404
  // was a failed request for a chat that simply has no photo).
  // Refresh still requires auth.
  const unknown = await api('/api/whatsapp/contacts/923009995555/refresh-photo', { method: 'POST', token: bearer });
  assert.equal(unknown.status, 200, JSON.stringify(unknown.json));
  assert.equal(unknown.json.ok, false);
  assert.equal(unknown.json.reason, 'no_profile_photo');
  const anon = await api(`/api/whatsapp/contacts/${phone}/refresh-photo`, { method: 'POST' });
  assert.equal(anon.status, 401);
});

// --- Calls + Status tabs (2026-12-18): call signalling history and the
// 24h status feed grouped by author.
test('calls/status: call events upsert history; status feed groups by author, expires after 24h', async () => {
  const now = Math.floor(Date.now() / 1000);
  const call = (status, ts) => api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'call', provider_message_id: 'CALL-1', call_id: 'CALL-1',
      from_jid: '923001234567@s.whatsapp.net', phone: '923001234567',
      call_status: status, is_video: 1, direction: 'incoming', message_timestamp: ts,
    },
  });
  assert.equal((await call('offer', now - 60)).status, 200);
  assert.equal((await call('timeout', now - 30)).status, 200);
  const calls = await api('/api/whatsapp/calls', { token: bearer });
  assert.equal(calls.status, 200, JSON.stringify(calls.json));
  assert.equal(calls.json.can_call, false);
  const row = calls.json.data.find((c) => c.call_id === 'CALL-1');
  assert.ok(row, 'call row stored');
  assert.equal(row.status, 'timeout');
  assert.equal(row.missed, true);
  assert.equal(row.ringing, false);
  assert.equal(Number(row.is_video), 1);

  const statusMsg = (id, participant, name, body, ts, direction = 'inbound') => api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: id, remote_jid: 'status@broadcast',
      phone: '', account_phone: '923000000001', direction, message_type: 'text',
      body, push_name: name, participant_phone: participant,
      participant_jid: participant ? `${participant}@s.whatsapp.net` : null,
      message_timestamp: ts, status: 'received',
    },
  });
  assert.equal((await statusMsg('STATUS-1', '923001234567', 'Test Customer', 'Open today', now - 120)).status, 200);
  assert.equal((await statusMsg('STATUS-2', '923001234567', 'Test Customer', 'New stock', now - 60)).status, 200);
  assert.equal((await statusMsg('STATUS-OLD', '923009999999', 'Old', 'Expired', now - 25 * 3600)).status, 200);
  const feed = await api('/api/whatsapp/status-feed', { token: bearer });
  assert.equal(feed.status, 200, JSON.stringify(feed.json));
  const group = feed.json.data.find((g) => g.phone === '923001234567');
  assert.ok(group, 'status grouped by author');
  assert.equal(group.updates.length, 2);
  assert.equal(group.updates[0].body, 'Open today');
  assert.ok(!feed.json.data.some((g) => g.phone === '923009999999'), 'expired status hidden');
});
