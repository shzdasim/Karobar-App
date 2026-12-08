// WhatsApp LID addressing — outbound "sent" but never delivered (2026-12-08).
// Root cause: Baileys delivers LID-addressed senders as remoteJid
// `<lid>@lid` with the real phone in remoteJidAlt. The old sidecar stored
// the LID digits as the phone and the send went to
// `<lid-digits>@s.whatsapp.net` — a JID that does not exist, which Baileys
// still acks with an ID (sendMessage resolves on socket write), so the
// message showed a false ✓ sent and was never delivered.
//
// These tests boot the REAL server on a scratch SQLite DB (migrate + seed)
// and talk to a STUB sidecar HTTP server for the send path. The stub echoes
// the JID the server asked for, so the tests prove the server sends LID
// chats to their @lid JID. The sidecar's own onWhatsApp exists-check and
// its ERROR-ack forwarding cannot be exercised without a linked socket —
// those are covered by the lib unit tests (extractPhoneFromKey) and the
// Baileys source behaviour documented in the report.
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
const SERVER_PORT = 3699;
const STUB_PORT = 3698;
const AGENT_KEY = 'wa-lid-test-key-0123456789abcdef';
const TEST_RUN = `wa-lid-${process.pid}`;

// Test numbers only. The LID digits are from Malik's live screenshot
// (a LID, not a real phone number); the "true" phones are test numbers.
const LID_A = '28110661619765';
const PHONE_A = '923041234567';
const LID_B = '28110661619888';
const PHONE_B = '923041234568';
const NORMAL_PHONE = '923001234567';

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const KAROBAR_STORAGE_DIR = path.join(scratchDir, 'karobar-storage');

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

const stub = { server: null, sendCalls: 0, sendBodies: [] };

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
    return sendJson(200, { ok: true, status: 'connected', running: true });
  }
  if (req.method === 'POST' && (req.url === '/send-text' || req.url === '/send-document')) {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      stub.sendCalls += 1;
      stub.sendBodies.push(body);
      // The real sidecar 422s when the number is not on WhatsApp; the
      // server must turn that into an honest 'failed', never a ✓ sent.
      if (body.message === 'trigger-422') {
        return sendJson(422, { ok: false, message: `+${body.phone} is not on WhatsApp. Check the number and try again.` });
      }
      // Echo the JID the server asked for, exactly like the real sidecar
      // returns `recipient: targetJid`.
      return sendJson(200, {
        ok: true, sent: true, message_id: `STUB-LID-MSG-${stub.sendCalls}`,
        recipient: body.jid || `${body.phone}@s.whatsapp.net`,
      });
    });
    return;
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

// An inbound event exactly as the FIXED sidecar produces it: the real phone
// (resolved from remoteJidAlt) with the @lid remote_jid.
function lidEvent({ id, lid, phone, body, ts, name = 'Malik' }) {
  return {
    event_type: 'message',
    provider_message_id: id,
    remote_jid: `${lid}@lid`,
    phone,
    account_phone: '923435062036',
    direction: 'inbound',
    message_type: 'text',
    body,
    push_name: name,
    message_timestamp: ts,
    status: 'received',
  };
}

function normalEvent({ id, phone, body, ts, name = 'Test Customer' }) {
  return {
    event_type: 'message',
    provider_message_id: id,
    remote_jid: `${phone}@s.whatsapp.net`,
    phone,
    account_phone: '923435062036',
    direction: 'inbound',
    message_type: 'text',
    body,
    push_name: name,
    message_timestamp: ts,
    status: 'received',
  };
}

async function postEvent(body) {
  const r = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body });
  assert.equal(r.status, 200, `event must be accepted, got ${r.status}: ${JSON.stringify(r.json)}`);
  return r.json;
}

async function conversations() {
  const r = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.data || [];
}

async function thread(phone) {
  const r = await api(`/api/whatsapp/messages?phone=${phone}`, { token: bearer });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.data || [];
}

// --- LID inbound: the true phone is stored, not the LID digits -----------
test('lid: inbound stores the true phone (no phantom +28... conversation)', async () => {
  await postEvent(lidEvent({ id: 'LID-IN-001', lid: LID_A, phone: PHONE_A, body: 'Hi', ts: 1796000000 }));
  const convs = await conversations();
  assert.ok(convs.some((c) => c.phone === PHONE_A), `conversations must include ${PHONE_A}: ${JSON.stringify(convs.map((c) => c.phone))}`);
  assert.ok(!convs.some((c) => c.phone === LID_A), `conversations must NOT include the LID digits ${LID_A}`);
  const msgs = await thread(PHONE_A);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].remote_jid, `${LID_A}@lid`);
  assert.equal(msgs[0].direction, 'inbound');
  assert.equal(msgs[0].body, 'Hi');
});

// --- LID merge: legacy rows stored under the LID digits get re-keyed -----
test('lid: a later inbound with the true phone re-keys legacy LID rows', async () => {
  // Old sidecar shape: the LID digits stored as the phone.
  await postEvent(lidEvent({ id: 'LID-LEGACY-001', lid: LID_B, phone: LID_B, body: 'legacy hi', ts: 1796000100 }));
  let convs = await conversations();
  assert.ok(convs.some((c) => c.phone === LID_B), 'legacy LID conversation exists before the merge');
  // New sidecar shape: same @lid remote, true phone from the alt.
  await postEvent(lidEvent({ id: 'LID-LEGACY-002', lid: LID_B, phone: PHONE_B, body: 'new hi', ts: 1796000200 }));
  const msgs = await thread(PHONE_B);
  assert.equal(msgs.length, 2, 'both the legacy and the new message live under the true phone');
  assert.ok(msgs.some((m) => m.provider_message_id === 'LID-LEGACY-001'), 'legacy message was re-keyed');
  assert.ok(msgs.some((m) => m.provider_message_id === 'LID-LEGACY-002'), 'new message stored under the true phone');
  const legacy = await thread(LID_B);
  assert.equal(legacy.length, 0, 'nothing is left under the LID digits');
  convs = await conversations();
  assert.ok(!convs.some((c) => c.phone === LID_B), 'the phantom LID conversation is gone');
  assert.equal(convs.filter((c) => c.phone === PHONE_B).length, 1, 'exactly one thread under the true phone');
});

// --- LID send: the server passes the @lid JID to the sidecar --------------
test('lid: reply to a LID conversation goes to the @lid JID, not the digits', async () => {
  const send = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer,
    body: { phone: PHONE_A, message: 'hello lid' },
  });
  assert.equal(send.status, 200, JSON.stringify(send.json));
  assert.equal(send.json.ok, true, JSON.stringify(send.json));
  assert.equal(send.json.status, 'sent');
  assert.equal(send.json.provider_message_id, 'STUB-LID-MSG-1');
  const lastBody = stub.sendBodies[stub.sendBodies.length - 1];
  assert.equal(lastBody.jid, `${LID_A}@lid`, `sidecar must be asked to send to the @lid JID, got ${JSON.stringify(lastBody)}`);
  assert.equal(lastBody.phone, PHONE_A);
  const msgs = await thread(PHONE_A);
  const outbound = msgs.find((m) => m.provider_message_id === 'STUB-LID-MSG-1');
  assert.ok(outbound, 'outbound row recorded');
  assert.equal(outbound.direction, 'outbound');
  assert.equal(outbound.remote_jid, `${LID_A}@lid`, 'outbound row keeps the actual target JID');
  assert.equal(outbound.status, 'sent');
});

// --- Normal send: no jid is passed (the phone path is unchanged) ----------
test('lid: reply to a normal conversation passes no jid', async () => {
  await postEvent(normalEvent({ id: 'LID-NORMAL-001', phone: NORMAL_PHONE, body: 'hello shop', ts: 1796000300 }));
  const send = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer,
    body: { phone: NORMAL_PHONE, message: 'hello normal' },
  });
  assert.equal(send.status, 200, JSON.stringify(send.json));
  assert.equal(send.json.ok, true);
  assert.equal(send.json.provider_message_id, 'STUB-LID-MSG-2');
  const lastBody = stub.sendBodies[stub.sendBodies.length - 1];
  assert.equal(lastBody.jid, undefined, `normal sends must not pass a jid, got ${JSON.stringify(lastBody)}`);
  assert.equal(lastBody.phone, NORMAL_PHONE);
});

// --- Receipt 'failed': a server rejection flips the row, with the error ---
test('lid: a failed receipt flips a sent row to failed with the error', async () => {
  const receipt = await postEvent({
    event_type: 'receipt',
    provider_message_id: 'STUB-LID-MSG-1',
    remote_jid: `${LID_A}@lid`,
    phone: PHONE_A,
    account_phone: '923435062036',
    status: 'failed',
    error: 'server_rejected:404',
    message_timestamp: Math.floor(Date.now() / 1000),
  });
  assert.equal(receipt.updated, 1, `receipt must flip the row: ${JSON.stringify(receipt)}`);
  const msgs = await thread(PHONE_A);
  const outbound = msgs.find((m) => m.provider_message_id === 'STUB-LID-MSG-1');
  assert.equal(outbound.status, 'failed');
  assert.equal(outbound.error, 'server_rejected:404');
  // Unknown receipt statuses are still rejected.
  const bad = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'receipt', provider_message_id: 'STUB-LID-MSG-1',
      remote_jid: `${LID_A}@lid`, status: 'bogus',
      message_timestamp: Math.floor(Date.now() / 1000),
    },
  });
  assert.equal(bad.status, 422, `unknown receipt status must be rejected, got ${bad.status}`);
});

// --- Sidecar 422: an honest failure, never a false ✓ sent -----------------
test('lid: a sidecar 422 (not on WhatsApp) records failed with the reason', async () => {
  const send = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer,
    body: { phone: NORMAL_PHONE, message: 'trigger-422' },
  });
  assert.equal(send.status, 200, JSON.stringify(send.json));
  assert.equal(send.json.ok, false, 'a 422 from the sidecar must not be reported as sent');
  assert.equal(send.json.status, 'failed');
  assert.match(send.json.message, /not on WhatsApp/);
  const msgs = await thread(NORMAL_PHONE);
  const failed = msgs.find((m) => m.direction === 'outbound' && m.status === 'failed');
  assert.ok(failed, 'the failed outbound row must be recorded');
  assert.match(failed.error, /not on WhatsApp/);
});
