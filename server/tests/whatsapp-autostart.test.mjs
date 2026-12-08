// WhatsApp agent auto-start on boot (node:test).
//
// The exact gap (2026-12-08, whatsapp-live-autostart-split): the
// supervisor's boot pass only spawns the sidecar when whatsapp_enabled=1,
// and NOTHING persisted that flag — pressing Start only flipped the
// in-memory form and started the sidecar in-process, so a shop that
// linked WhatsApp but never pressed a separate Save had a linked session
// and a dead agent after every restart. The fix: a successful start
// persists enabled=1 (in startAgent), and Stop persists enabled=0 (in
// the stop route), so the supervisor's boot pass — exercised here through
// ensureAgent(), the same pass startSupervisor runs at boot — restarts
// the agent on its own, and a deliberate Stop sticks.
//
// Boots the REAL server on a scratch SQLite DB (migrate + seed, which
// leaves whatsapp_enabled=0) and spawns the REAL sidecar binary. No real
// WhatsApp account is needed: the sidecar only has to answer its HTTP
// /status (qr_ready), never to link. A true process restart is proven
// live in the packaged-app verification instead (see
// ~/workspace/karobar-whatsapp-crm/whatsapp-live-autostart-split/NOTES.md).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3487;
const AGENT_PORT = 3486;
const AGENT_KEY = 'wa-autostart-test-key-0123456789abcdef';
const TEST_RUN = `wa-autostart-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const KAROBAR_STORAGE_DIR = path.join(scratchDir, 'karobar-storage');

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(AGENT_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.KAROBAR_STORAGE_DIR = KAROBAR_STORAGE_DIR;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

let server;
let agent;
let bearer;

async function api(pathname, { method = 'GET', token = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}

async function waitFor(fn, { timeoutMs = 30000, label = 'condition' } = {}) {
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

// The settings row's whatsapp_enabled, read back through the real API.
async function enabledFlag() {
  const res = await api('/api/settings', { token: bearer });
  assert.equal(res.status, 200, `GET /api/settings must succeed: ${JSON.stringify(res.json)}`);
  return Number(res.json.whatsapp_enabled);
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  // Boot the REAL server. The supervisor starts with it; its first pass
  // sees the seeded whatsapp_enabled=0 and must NOT start anything.
  // (The supervisor interval is left running — it is part of the system
  // under test — but every test below drives ensureAgent/startAgent
  // directly, and the 30s interval cannot outrun the assertions.)
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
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
  try { await agent?.stopAgent(); } catch { /* ignore */ }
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
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('boot: seeded whatsapp_enabled=0 -> supervisor starts nothing', async () => {
  assert.equal(await enabledFlag(), 0, 'seed leaves WhatsApp disabled (fresh-install shape)');
  const ensured = await agent.ensureAgent();
  assert.equal(ensured.enabled, false);
  assert.equal(ensured.running, false);
  const status = await agent.getStatus();
  assert.equal(status.running, false, 'no sidecar may be running before any Start');
});

test('Start persists whatsapp_enabled=1 (the gap fix)', async () => {
  const started = await api('/api/settings/whatsapp-agent/start', { method: 'POST', token: bearer });
  assert.equal(started.status, 200, JSON.stringify(started.json));
  assert.equal(started.json.ok, true, `start must succeed: ${JSON.stringify(started.json)}`);
  assert.equal(started.json.running, true, 'the real sidecar must be up after Start');
  assert.equal(await enabledFlag(), 1, 'a successful Start must persist enabled=1');
});

test('auto-start: supervisor pass restarts the agent with NO Start call', async () => {
  // Simulate an app restart's aftermath WITHOUT touching the flag: stop
  // the sidecar in-process only (the internal stopAgent, like the
  // server's own shutdown path, never writes the setting).
  await agent.stopAgent();
  assert.equal(await enabledFlag(), 1, 'stopping in-process must not clear the flag');
  const statusDown = await agent.getStatus();
  assert.equal(statusDown.running, false, 'precondition: agent is down');

  // This is the exact pass startSupervisor runs on boot.
  const ensured = await agent.ensureAgent();
  assert.equal(ensured.enabled, true);
  assert.equal(ensured.running, true, 'the boot pass must start the agent on its own');
  const statusUp = await agent.getStatus();
  assert.equal(statusUp.running, true);
  assert.equal(await enabledFlag(), 1, 'the flag stays 1 across the auto-start');
});

test('Stop persists whatsapp_enabled=0 and the supervisor does NOT resurrect it', async () => {
  const stopped = await api('/api/settings/whatsapp-agent/stop', { method: 'POST', token: bearer });
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(await enabledFlag(), 0, 'Stop must persist enabled=0');
  const statusDown = await agent.getStatus();
  assert.equal(statusDown.running, false, 'precondition: agent is down after Stop');

  const ensured = await agent.ensureAgent();
  assert.equal(ensured.enabled, false);
  assert.equal(ensured.running, false, 'a deliberately stopped agent must stay stopped');
  const statusStillDown = await agent.getStatus();
  assert.equal(statusStillDown.running, false);
});
