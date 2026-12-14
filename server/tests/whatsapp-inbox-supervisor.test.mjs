// WhatsApp Inbox (minimal) + sidecar supervisor fixes — server tests.
// Boots the REAL server on a scratch SQLite DB (migrate + seed) and talks to
// a STUB sidecar HTTP server for the send path, plus the REAL sidecar binary
// for the zombie-recovery and single-flight supervisor tests. No real
// WhatsApp account is needed anywhere here.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3495; // unique: history-sync owns 3499/3498
const STUB_PORT = 3494;
const AGENT_KEY = 'wa-inbox-test-key-0123456789abcdef';
const ZOMBIE_KEY = 'wa-zombie-old-key-0123456789abcdef';
const TEST_RUN = `wa-inbox-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const KAROBAR_STORAGE_DIR = path.join(scratchDir, 'karobar-storage');
const SERVER_STORAGE_DIR = path.join(KAROBAR_STORAGE_DIR, 'app', 'whatsapp-agent');
const LOG_FILE = path.join(SERVER_STORAGE_DIR, 'whatsapp-agent.log');

// Env for THIS process (the server is imported dynamically in before(), so
// these must be set at module load).
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.KAROBAR_STORAGE_DIR = KAROBAR_STORAGE_DIR;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const stub = { server: null, sendCalls: 0 };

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
      ok: true, status: 'connected', running: true,
      user: { phone: '923000000001', name: 'Test Shop' },
      qr_data_url: null, pairing_code: null, last_error: null,
      outbox_pending: 0, outbox_dead: 0,
    });
  }
  if (req.method === 'POST' && (req.url === '/send-text' || req.url === '/send-document')) {
    stub.sendCalls += 1;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      sendJson(200, { ok: true, sent: true, message_id: `STUB-MSG-${stub.sendCalls}`, recipient: '923001234567@s.whatsapp.net' });
    });
    return;
  }
  if (req.method === 'POST' && req.url === '/shutdown') return sendJson(200, { ok: true, stopped: true });
  if (req.method === 'POST' && req.url === '/restart') return sendJson(200, { ok: true, status: 'connected' });
  sendJson(404, { ok: false, message: 'Not found' });
}

let server;
let agent;
let bearer;
let zombieChild = null;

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

async function waitFor(fn, { timeoutMs = 20000, label = 'condition' } = {}) {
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
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  // Stop the supervisor's interval for this file: its passes would race the
  // direct startAgent() calls below (and with whatsapp_enabled=0 in the
  // seed it would STOP a running sidecar). The supervisor is exercised
  // through ensureAgent/startAgent directly instead.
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
  try { await agent?.stopAgent(); } catch { /* ignore */ }
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  if (zombieChild && !zombieChild.killed) {
    try { zombieChild.kill('SIGKILL'); } catch { /* ignore */ }
  }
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
  try { stub.server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => stub.server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

function inboundEvent({ id, phone, body, ts, name = 'Test Customer' }) {
  return {
    event_type: 'message',
    provider_message_id: id,
    remote_jid: `${phone}@s.whatsapp.net`,
    phone,
    account_phone: '923000000001',
    direction: 'inbound',
    message_type: 'text',
    body,
    push_name: name,
    message_timestamp: ts,
    status: 'received',
  };
}

// --- Inbox: conversations list -------------------------------------------
test('inbox: inbound events build a conversations list with last message', async () => {
  const e1 = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: inboundEvent({ id: 'INBOX-MSG-001', phone: '923001111111', body: 'Do you have Panadol?', ts: 1796000000 }),
  });
  assert.equal(e1.status, 200, JSON.stringify(e1.json));
  assert.equal(e1.json.stored, true);
  const e2 = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: inboundEvent({ id: 'INBOX-MSG-002', phone: '923002222222', body: 'What time do you close?', ts: 1796000060, name: 'Second Customer' }),
  });
  assert.equal(e2.status, 200);

  const convs = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(convs.status, 200, JSON.stringify(convs.json));
  assert.equal(convs.json.data.length, 2, 'two contacts with messages');
  // Newest first.
  assert.equal(convs.json.data[0].phone, '923002222222');
  assert.equal(convs.json.data[0].last_body, 'What time do you close?');
  assert.equal(convs.json.data[0].last_direction, 'inbound');
  assert.equal(convs.json.data[0].inbound_count, 1);
  assert.equal(convs.json.data[0].message_count, 1);
  assert.equal(convs.json.data[0].display_name, 'Second Customer');
  assert.equal(convs.json.data[1].phone, '923001111111');
  assert.equal(convs.json.data[1].last_body, 'Do you have Panadol?');

  // The thread read path shows the same message.
  const thread = await api('/api/whatsapp/messages?phone=923001111111', { token: bearer });
  assert.equal(thread.status, 200);
  assert.equal(thread.json.data.length, 1);
  assert.equal(thread.json.data[0].provider_message_id, 'INBOX-MSG-001');
  assert.equal(thread.json.data[0].body, 'Do you have Panadol?');
});

// --- Inbox: reply through the stub sidecar --------------------------------
test('inbox: reply via /send records a sent outbound row in the thread', async () => {
  const sent = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer,
    body: { phone: '923001111111', message: 'Yes, Panadol is in stock.' },
  });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  assert.equal(sent.json.ok, true);
  assert.equal(sent.json.channel, 'local_agent');
  assert.ok(sent.json.provider_message_id, 'provider id must be returned');

  const thread = await api('/api/whatsapp/messages?phone=923001111111', { token: bearer });
  assert.equal(thread.json.data.length, 2, 'inbound + outbound reply');
  const out = thread.json.data.find((m) => m.direction === 'outbound');
  assert.ok(out, 'outbound reply must be in the thread');
  assert.equal(out.status, 'sent');
  assert.equal(out.body, 'Yes, Panadol is in stock.');
  assert.equal(out.provider_message_id, sent.json.provider_message_id);

  // The conversation's last message is now the outbound reply.
  const convs = await api('/api/whatsapp/conversations', { token: bearer });
  const conv = convs.json.data.find((c) => c.phone === '923001111111');
  assert.equal(conv.last_direction, 'outbound');
  assert.equal(conv.last_body, 'Yes, Panadol is in stock.');
  assert.equal(conv.message_count, 2);
});

// --- Supervisor: zombie sidecar recovery (F4) ------------------------------
// A sidecar from an EARLIER boot (old API key) holds the agent port. The
// server must detect it (401 + stale), kill it by its recorded pid, and
// spawn its own sidecar — instead of reporting "did not start" forever.
test('supervisor: stale sidecar holding the port is killed and replaced', async () => {
  // Free the agent port: the stub served it until now.
  await new Promise((r) => stub.server.close(r));
  stub.server = null;

  fs.mkdirSync(SERVER_STORAGE_DIR, { recursive: true });
  zombieChild = spawn(process.execPath, [path.join(REPO_ROOT, 'scripts', 'whatsapp-agent.mjs')], {
    cwd: SERVER_STORAGE_DIR,
    env: {
      ...process.env,
      WHATSAPP_AGENT_PORT: String(STUB_PORT),
      WHATSAPP_AGENT_HOST: '127.0.0.1',
      WHATSAPP_AGENT_API_KEY: ZOMBIE_KEY,
      WHATSAPP_AGENT_STORAGE_DIR: SERVER_STORAGE_DIR,
      WHATSAPP_EVENTS_URL: `http://127.0.0.1:${SERVER_PORT}/api/whatsapp/agent/events`,
      WHATSAPP_MEDIA_RETENTION_DAYS: '90',
    },
    stdio: 'ignore',
  });
  const zombiePid = zombieChild.pid;
  // Wait until the zombie is listening: its /status answers 401 without a key.
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${STUB_PORT}/status`);
    return r.status === 401;
  }, { label: 'zombie sidecar listening (401 without key)', timeoutMs: 30000 });

  // The server sees a stale sidecar, not a live one.
  const stale = await agent.getStatus();
  assert.equal(stale.running, false, 'a 401 sidecar must not count as running');
  assert.equal(stale.stale_sidecar, true);

  // startAgent must recover: kill the zombie by its recorded pid, then bind.
  const started = await agent.startAgent();
  assert.equal(started.ok, true, `startAgent must recover the zombie: ${JSON.stringify(started)}`);
  assert.equal(started.running, true);

  // The zombie is actually dead.
  assert.throws(
    () => process.kill(zombiePid, 0),
    /ESRCH/,
    'zombie pid must be dead after recovery'
  );
  zombieChild = null;

  // The new sidecar answers with the CURRENT boot key.
  const live = await agent.getStatus();
  assert.equal(live.running, true);
  assert.equal(live.status === 'connected' || live.status === 'qr_ready' || live.status === 'connecting' || live.status === 'starting', true, `new sidecar status: ${live.status}`);

  // The log file proves the recovery happened (and exists at all).
  assert.ok(fs.existsSync(LOG_FILE), `log file must exist at ${LOG_FILE}`);
  const log = fs.readFileSync(LOG_FILE, 'utf8');
  assert.match(log, /killed stale sidecar pid/);
  assert.match(log, /sidecar ready/);
});

// --- Supervisor: single-flight start (F3) ----------------------------------
test('supervisor: concurrent startAgent calls spawn exactly one sidecar', async () => {
  // Stop the sidecar from the previous test so this one starts cold.
  await agent.stopAgent();
  const before = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8') : '';
  const spawnsBefore = (before.match(/spawning sidecar/g) || []).length;

  const [a, b] = await Promise.all([agent.startAgent(), agent.startAgent()]);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));

  const after = fs.readFileSync(LOG_FILE, 'utf8');
  const spawnsAfter = (after.match(/spawning sidecar/g) || []).length;
  assert.equal(spawnsAfter - spawnsBefore, 1, 'two concurrent starts must spawn once');

  const live = await agent.getStatus();
  assert.equal(live.running, true);
  await agent.stopAgent();
});
