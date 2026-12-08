// WhatsApp "Live" pill — server data path (node:test).
//
// GET /api/whatsapp/status must be able to distinguish "linked" from
// "agent running", because the dropdown pill is Live only when BOTH hold:
//   * stub sidecar reports connected  -> running + connected + linked
//   * stub sidecar reports qr_ready   -> running + not connected + NOT linked
//   * stub sidecar down, no creds     -> not running + NOT linked
//   * stub sidecar down, creds.json with registered:true on disk
//     -> not running + LINKED (a session exists; only the agent is down)
//   * stub sidecar down, creds.json with registered:false
//     -> not running + NOT linked (pre-pairing creds are not a link)
//
// Boots the REAL server on a scratch SQLite DB (migrate + seed) and talks
// to a STUB sidecar HTTP server. No real WhatsApp account is needed.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3489;
const STUB_PORT = 3488;
const AGENT_KEY = 'wa-live-pill-test-key-0123456789abcdef';
const TEST_RUN = `wa-live-pill-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const KAROBAR_STORAGE_DIR = path.join(scratchDir, 'karobar-storage');
// Server-side agent storage: <KAROBAR_STORAGE_DIR>/app/whatsapp-agent —
// the auth creds live at <that>/auth/creds.json.
const AGENT_STORAGE_DIR = path.join(KAROBAR_STORAGE_DIR, 'app', 'whatsapp-agent');
const CREDS_FILE = path.join(AGENT_STORAGE_DIR, 'auth', 'creds.json');

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.KAROBAR_STORAGE_DIR = KAROBAR_STORAGE_DIR;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

// Stub sidecar state — reset per test.
const stub = { server: null, status: 'connected' };

function stubHandler(req, res) {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers['x-api-key'] !== AGENT_KEY) {
    sendJson(401, { ok: false, message: 'Unauthorized' });
    return;
  }
  if (req.method === 'GET' && req.url === '/status') {
    return sendJson(200, {
      ok: true, status: stub.status,
      user: stub.status === 'connected' ? { phone: '923000000001', name: 'Test Shop' } : null,
      qr_data_url: null, pairing_code: null, last_error: null,
      outbox_pending: 0, outbox_dead: 0,
    });
  }
  sendJson(404, { ok: false, message: 'Not found' });
}

let server;
let agent;
let bearer;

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

async function startStub() {
  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));
}

async function stopStub() {
  if (!stub.server) return;
  try { stub.server.closeAllConnections?.(); } catch { /* ignore */ }
  await new Promise((r) => stub.server.close(r));
  stub.server = null;
}

function writeCreds(registered) {
  fs.mkdirSync(path.dirname(CREDS_FILE), { recursive: true });
  fs.writeFileSync(CREDS_FILE, JSON.stringify({ registered, me: { id: '923000000001@s.whatsapp.net' } }));
}

function clearCreds() {
  try { fs.rmSync(path.dirname(CREDS_FILE), { recursive: true, force: true }); } catch { /* ignore */ }
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  await startStub();

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  // Stop the supervisor interval for this file: its passes would race the
  // stub up/down flips below. The supervisor itself is exercised through
  // ensureAgent in whatsapp-autostart.test.mjs.
  agent.stopSupervisor();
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
  assert.ok(bearer, 'login must return a bearer <redacted>');
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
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
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  await stopStub();
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('status: stub connected -> running + connected + linked', async () => {
  stub.status = 'connected';
  clearCreds();
  const res = await api('/api/whatsapp/status', { token: bearer });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.agent.running, true);
  assert.equal(res.json.agent.connected, true);
  assert.equal(res.json.agent.status, 'connected');
  assert.equal(res.json.agent.linked, true, 'a connected sidecar is linked by definition');
  // The flat settings route carries the same flags (the Settings panel
  // reads this one).
  const flat = await api('/api/settings/whatsapp-agent/status', { token: bearer });
  assert.equal(flat.status, 200);
  assert.equal(flat.json.running, true);
  assert.equal(flat.json.linked, true);
});

test('status: stub qr_ready -> running + NOT connected + NOT linked', async () => {
  stub.status = 'qr_ready';
  clearCreds();
  const res = await api('/api/whatsapp/status', { token: bearer });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.agent.running, true, 'the agent IS running — only the link is missing');
  assert.equal(res.json.agent.connected, false);
  assert.equal(res.json.agent.status, 'qr_ready');
  assert.equal(res.json.agent.linked, false, 'qr_ready means no session yet');
});

test('status: stub down, no creds -> NOT running + NOT linked', async () => {
  await stopStub();
  clearCreds();
  const res = await api('/api/whatsapp/status', { token: bearer });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.agent.running, false);
  assert.equal(res.json.agent.connected, false);
  assert.equal(res.json.agent.linked, false, 'never linked and agent down');
});

test('status: stub down, registered creds on disk -> NOT running + LINKED', async () => {
  writeCreds(true);
  const res = await api('/api/whatsapp/status', { token: bearer });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.agent.running, false, 'the agent is down');
  assert.equal(res.json.agent.linked, true, 'persisted creds prove a session was linked');
});

test('status: stub down, unregistered creds on disk -> NOT running + NOT linked', async () => {
  writeCreds(false);
  const res = await api('/api/whatsapp/status', { token: bearer });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.agent.running, false);
  assert.equal(res.json.agent.linked, false, 'pre-pairing creds are not a link');
  clearCreds();
  await startStub();
});
