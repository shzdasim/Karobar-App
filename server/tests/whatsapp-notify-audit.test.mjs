// WhatsApp notification reliability audit — API integration tests (node:test).
//
// Proves the API surface the notification fix relies on, against the REAL
// server on a scratch SQLite DB + a STUB sidecar (same pattern as
// whatsapp-phase1.test.mjs). No real WhatsApp account anywhere.
//
// The old notification detection read only each conversation's
// last_message_id, so (a) three messages from one contact between polls
// produced one notification and (b) an inbound followed by an outbound
// before the poll was hidden (last_direction flips to "outbound"). The fix
// fetches fresh inbound rows by stable id (?after_id=). These tests prove
// the endpoint returns every new inbound row by id — including the row the
// old logic would have missed — and that after_id is honoured.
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
const SERVER_PORT = 3799;
const STUB_PORT = 3798;
const AGENT_KEY = 'wa-audit-test-key-0123456789abcdef';
const TEST_RUN = `wa-audit-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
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

let seq = 0;
async function postInbound(phone, body, tsOffset = 0) {
  seq += 1;
  const providerId = `WA-AUDIT-${process.pid}-${seq}`;
  const r = await api('/api/whatsapp/agent/events', {
    method: 'POST',
    key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: providerId,
      remote_jid: `${phone}@s.whatsapp.net`, phone,
      account_phone: '923000000001',
      message_timestamp: Math.floor(Date.now() / 1000) + tsOffset,
      message_type: 'text', body, push_name: 'Audit Test',
    },
  });
  assert.equal(r.status, 200, `event post must succeed: ${JSON.stringify(r.json)}`);
  assert.equal(r.json.stored, true, `event must be stored: ${JSON.stringify(r.json)}`);
  return r.json.id;
}

async function inboundRows(params = '') {
  const r = await api(`/api/whatsapp/messages?direction=inbound${params}`, { token: bearer });
  assert.equal(r.status, 200, `messages fetch must succeed: ${JSON.stringify(r.json)}`);
  return r.json;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  stub.server = http.createServer(stubHandler);
  // Reject on listen errors (e.g. EADDRINUSE) — without an 'error'
  // handler the promise never settles and the file hangs forever.
  await new Promise((resolve, reject) => {
    stub.server.once('error', reject);
    stub.server.listen(STUB_PORT, '127.0.0.1', resolve);
  });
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
  assert.equal(login.status, 200, `login must succeed: ${JSON.stringify(login.json)}`);
  bearer = login.json.token;
  assert.ok(bearer, 'login must return a bearer token');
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
  try { stub.server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => stub.server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// The ?after_id= cursor is the fix's foundation: it must return exactly
// the rows with id > N, newest first. BEFORE the fix the parameter is
// ignored and the full list comes back — this test fails until the filter
// lands in server/src/routes/whatsapp.js.
test('messages: after_id returns only rows with id greater than the cursor', async () => {
  const phone = '923001111111';
  const id1 = await postInbound(phone, 'audit one');
  const id2 = await postInbound(phone, 'audit two');
  const id3 = await postInbound(phone, 'audit three');
  assert.ok(id1 && id2 && id3 && id1 < id2 && id2 < id3, 'ids must be increasing');

  const all = await inboundRows('&per_page=100');
  const mine = all.data.filter((m) => m.phone === phone);
  assert.equal(mine.length, 3, 'all three must be stored');
  assert.deepEqual(mine.map((m) => m.id), [id3, id2, id1], 'newest first');

  const afterFirst = await inboundRows(`&per_page=100&after_id=${id1}`);
  const afterFirstMine = afterFirst.data.filter((m) => m.phone === phone);
  assert.deepEqual(afterFirstMine.map((m) => m.id), [id3, id2], 'after_id must exclude id <= cursor');

  const afterLast = await inboundRows(`&per_page=100&after_id=${id3}`);
  assert.equal(afterLast.data.filter((m) => m.phone === phone).length, 0, 'nothing after the newest id');

  // Invalid after_id values are ignored (lenient filter, like the other
  // query params) — the full list comes back rather than a 400.
  const bad = await inboundRows('&per_page=100&after_id=not-a-number');
  assert.equal(bad.data.filter((m) => m.phone === phone).length, 3, 'invalid after_id is ignored');
  const negative = await inboundRows('&per_page=100&after_id=-5');
  assert.equal(negative.data.filter((m) => m.phone === phone).length, 3, 'negative after_id is ignored');
});

// Three inbound from one contact: the API must return all three, so the
// notification layer can process each one individually. (The old
// last_message_id detection saw only the latest of these.)
test('messages: three inbound from one contact are all retrievable by id', async () => {
  const phone = '923002222222';
  const ids = [];
  for (const body of ['burst one', 'burst two', 'burst three']) {
    ids.push(await postInbound(phone, body));
  }
  const res = await inboundRows(`&per_page=100&after_id=${ids[0] - 1}`);
  const mine = res.data.filter((m) => m.phone === phone);
  assert.equal(mine.length, 3, 'all three burst messages must come back');
  assert.deepEqual(mine.map((m) => m.id), [ids[2], ids[1], ids[0]]);
});

// Inbound followed by outbound: the conversation's last_direction flips to
// "outbound" (the old gate hid the inbound), yet the inbound row must still
// be retrievable by the id cursor.
test('messages: inbound stays retrievable after an outbound flips last_direction', async () => {
  const phone = '923003333333';
  const inboundId = await postInbound(phone, 'question before the reply');
  const send = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer,
    body: { phone, message: 'shop reply (TEST)' },
  });
  assert.equal(send.status, 200, `send must succeed against the stub sidecar: ${JSON.stringify(send.json)}`);
  assert.equal(send.json.ok, true);

  const convs = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(convs.status, 200);
  const conv = convs.json.data.find((c) => c.phone === phone);
  assert.ok(conv, 'conversation must exist');
  assert.equal(conv.last_direction, 'outbound', 'latest message is the outbound reply');
  assert.notEqual(conv.last_message_id, inboundId, 'last_message_id is the outbound, not the inbound');

  const rows = await inboundRows(`&per_page=100&after_id=${inboundId - 1}`);
  const mine = rows.data.filter((m) => m.phone === phone);
  assert.equal(mine.length, 1, 'the inbound must still be retrievable by id');
  assert.equal(mine[0].id, inboundId);
});

// Three different contacts: one row each, all retrievable.
test('messages: inbound from three contacts are all retrievable', async () => {
  const phones = ['923004444444', '923005555555', '923006666666'];
  const ids = [];
  for (const [i, phone] of phones.entries()) {
    ids.push(await postInbound(phone, `hello from contact ${i + 1}`));
  }
  const res = await inboundRows('&per_page=100');
  for (const [i, phone] of phones.entries()) {
    const row = res.data.find((m) => m.phone === phone);
    assert.ok(row, `message from ${phone} must be present`);
    assert.equal(row.id, ids[i]);
  }
});

// Duplicate provider_message_id: the second delivery stores nothing, so the
// inbound total does not grow and no phantom notification is possible.
test('events: duplicate provider_message_id stores nothing, total does not grow', async () => {
  const before = await inboundRows('&per_page=1');
  const totalBefore = Number(before.total || 0);
  const r1 = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: `WA-AUDIT-DUP-${process.pid}`,
      remote_jid: '923007777777@s.whatsapp.net', phone: '923007777777',
      account_phone: '923000000001', message_timestamp: Math.floor(Date.now() / 1000),
      message_type: 'text', body: 'dup test', push_name: 'Audit Test',
    },
  });
  assert.equal(r1.json.stored, true);
  const r2 = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: `WA-AUDIT-DUP-${process.pid}`,
      remote_jid: '923007777777@s.whatsapp.net', phone: '923007777777',
      account_phone: '923000000001', message_timestamp: Math.floor(Date.now() / 1000),
      message_type: 'text', body: 'dup test', push_name: 'Audit Test',
    },
  });
  assert.equal(r2.json.duplicate, true, 'second delivery must be flagged duplicate');
  const after = await inboundRows('&per_page=1');
  assert.equal(Number(after.total || 0), totalBefore + 1, 'total grows by exactly one');
});
