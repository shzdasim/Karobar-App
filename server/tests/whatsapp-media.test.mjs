// WhatsApp media reception (2026-12-11) — server integration tests (node:test).
//
// Boots the REAL server on a scratch SQLite DB (migrate + seed, which applies
// the media_name migration) and talks to the sidecar endpoints with a known
// agent key. No real WhatsApp account, no sidecar binary: events are POSTed
// directly, and media files are written into the scratch agent storage dir
// that /media/:id serves from. Covers: GIF type, expanded mime allow-list,
// document filename (media_name) storage + download disposition, history
// sync still refusing media, /media/:id 404/410 behaviour, and Content-Length
// coming from the file on disk rather than a (possibly wrong) stored size.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3403; // unique: documentShare owns 3401/3400
const AGENT_KEY = 'wa-media-test-key-0123456789abcdef';
const TEST_RUN = `wa-media-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const AGENT_STORAGE = path.join(scratchDir, 'agent-storage');
process.env.KAROBAR_STORAGE_DIR = AGENT_STORAGE;
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const A = '923001111111';
const MEDIA_DAY = '2026-12-11';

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
  return { status: resp.status, json, headers: resp.headers };
}

async function apiRaw(pathname, { token = null } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, { headers });
  const buf = Buffer.from(await resp.arrayBuffer());
  return { status: resp.status, buf, headers: resp.headers };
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

function mediaEvent(overrides = {}) {
  return {
    event_type: 'message',
    provider_message_id: `MEDIA-${Math.random().toString(36).slice(2, 10)}`,
    remote_jid: `${A}@s.whatsapp.net`,
    phone: A,
    message_type: 'text',
    body: 'hello',
    message_timestamp: Math.floor(Date.now() / 1000),
    ...overrides,
  };
}

function writeMediaFile(name, content) {
  const dir = path.join(AGENT_STORAGE, 'app', 'whatsapp-agent', 'media', MEDIA_DAY);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), content);
  return `media/${MEDIA_DAY}/${name}`;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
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
  assert.equal(login.status, 200, `login must succeed, got ${login.status}`);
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
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// --- Live events: GIF, expanded mimes, media_name --------------------------
test('events: a GIF (videoMessage gifPlayback) stores as type gif', async () => {
  const mediaPath = writeMediaFile('test-gif.mp4', Buffer.from('fake-gif-bytes'));
  const ev = mediaEvent({
    message_type: 'gif', body: 'lol', media_path: mediaPath,
    media_mime: 'video/mp4', media_size: 13,
  });
  const res = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: ev });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.stored, true);
  const list = await api(`/api/whatsapp/messages?phone=${A}`, { token: bearer });
  const row = (list.json.data || []).find((m) => m.provider_message_id === ev.provider_message_id);
  assert.ok(row, 'stored GIF row must be readable via /messages');
  assert.equal(row.message_type, 'gif');
  assert.equal(row.media_mime, 'video/mp4');
  assert.equal(row.media_path, mediaPath);
});

test('events: expanded mime allow-list accepts gif image, aac audio, docx document', async () => {
  const cases = [
    { message_type: 'image', media_mime: 'image/gif', file: 't.gif', bytes: 'GIF89a' },
    { message_type: 'audio', media_mime: 'audio/aac', file: 't.aac', bytes: 'aac-bytes' },
    { message_type: 'document', media_mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', file: 't.docx', bytes: 'docx-bytes' },
  ];
  for (const c of cases) {
    const mediaPath = writeMediaFile(c.file, Buffer.from(c.bytes));
    const ev = mediaEvent({
      message_type: c.message_type, body: null, media_path: mediaPath,
      media_mime: c.media_mime, media_size: c.bytes.length,
    });
    const res = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: ev });
    assert.equal(res.status, 200, `${c.media_mime}: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.stored, true);
  }
});

test('events: a document stores media_name and /media/:id downloads it with that name', async () => {
  const mediaPath = writeMediaFile('test-doc.pdf', Buffer.from('%PDF-1.4 fake'));
  const ev = mediaEvent({
    message_type: 'document', body: 'price list', media_path: mediaPath,
    media_mime: 'application/pdf', media_size: 13, media_name: 'Price List Dec 2026.pdf',
  });
  const res = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: ev });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const id = res.json.id;
  assert.ok(id, 'event must return the stored row id');
  const list = await api(`/api/whatsapp/messages?phone=${A}`, { token: bearer });
  const row = (list.json.data || []).find((m) => m.id === id);
  assert.equal(row.media_name, 'Price List Dec 2026.pdf');
  const got = await apiRaw(`/api/whatsapp/media/${id}`, { token: bearer });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'application/pdf');
  assert.match(got.headers.get('content-disposition') || '', /attachment/);
  assert.match(got.headers.get('content-disposition') || '', /Price List Dec 2026\.pdf/);
  assert.equal(got.buf.toString(), '%PDF-1.4 fake');
});

test('events: /media/:id serves images inline', async () => {
  const mediaPath = writeMediaFile('test-img.jpg', Buffer.from('fake-jpeg-bytes'));
  const ev = mediaEvent({
    message_type: 'image', body: 'pic', media_path: mediaPath,
    media_mime: 'image/jpeg', media_size: 15,
  });
  const res = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: ev });
  assert.equal(res.status, 200);
  const got = await apiRaw(`/api/whatsapp/media/${res.json.id}`, { token: bearer });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/jpeg');
  assert.match(got.headers.get('content-disposition') || '', /inline/);
});

test('events: /media/:id uses the real file size, not a wrong stored media_size', async () => {
  // A stored media_size larger than the file must NOT hang the download:
  // Content-Length has to be the bytes actually on disk. Found 2026-12-11,
  // when seeded rows with a wrong media_size hung the inbox blob fetch for
  // image/video/GIF/document (the server sent 200, the client waited for
  // bytes that never arrived). The stored size is display-only.
  const mediaPath = writeMediaFile('wrong-size.jpg', Buffer.from('hello'));
  const ev = mediaEvent({
    message_type: 'image', body: 'pic', media_path: mediaPath,
    media_mime: 'image/jpeg', media_size: 9999,
  });
  const res = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: ev });
  assert.equal(res.status, 200);
  const got = await apiRaw(`/api/whatsapp/media/${res.json.id}`, { token: bearer });
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-length'), '5');
  assert.equal(got.buf.toString(), 'hello');
});

test('events: path-traversal media_name / executable mime are stripped, message stores, bad fields never stored', async () => {
  const mediaPath = writeMediaFile('evil.pdf', Buffer.from('%PDF-1.4 fake'));
  const bad = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: mediaEvent({
      message_type: 'document', media_path: mediaPath, media_mime: 'application/pdf',
      media_size: 13, media_name: '../evil.pdf',
    }),
  });
  assert.equal(bad.status, 200, JSON.stringify(bad.json));
  assert.equal(bad.json.stored, true);
  const exe = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: mediaEvent({
      message_type: 'document', media_path: mediaPath,
      media_mime: 'application/x-msdownload', media_size: 13,
    }),
  });
  assert.equal(exe.status, 200, JSON.stringify(exe.json));
  assert.equal(exe.json.stored, true);
  const list = await api(`/api/whatsapp/messages?phone=${A}`, { token: bearer });
  const rows = list.json.data || [];
  assert.ok(!rows.some((m) => m.media_name === '../evil.pdf'), 'traversal name never stored');
  assert.ok(!rows.some((m) => m.media_mime === 'application/x-msdownload'), 'executable mime never stored');
});

test('events: /media/:id is 404 without media and 410 when the file is gone', async () => {
  const text = mediaEvent({ message_type: 'text', body: 'no media here' });
  const res = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: text });
  assert.equal(res.status, 200);
  const missing = await apiRaw(`/api/whatsapp/media/${res.json.id}`, { token: bearer });
  assert.equal(missing.status, 404);
  const gone = mediaEvent({
    message_type: 'image', body: 'swept', media_path: `media/${MEDIA_DAY}/not-on-disk.jpg`,
    media_mime: 'image/jpeg', media_size: 10,
  });
  const res2 = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: gone });
  assert.equal(res2.status, 200);
  const swept = await apiRaw(`/api/whatsapp/media/${res2.json.id}`, { token: bearer });
  assert.equal(swept.status, 410);
});

// --- History sync media (2026-12-11, Lane B): downloaded paced by the
// sidecar and backfilled — valid media fields are accepted now; a
// path-shaped media_name is stripped (2026-12-12), never stored.
test('history-sync: valid history media accepted; path media_name stripped, batch stores', async () => {
  const batch = {
    account_phone: '923000000001',
    sync_type: 3,
    progress: 100,
    is_latest: true,
    chats: [{ phone: A, name: 'Ayesha', unread_count: 0, conversation_timestamp: 1700000000 }],
    contacts: [{ phone: A, display_name: 'Ayesha' }],
    messages: [{
      provider_message_id: 'HIST-MEDIA-NAME-1', remote_jid: `${A}@s.whatsapp.net`, phone: A,
      direction: 'inbound', message_type: 'document', body: null,
      media_name: 'Price List.pdf', message_timestamp: 1699999200,
    }],
  };
  const res = await api('/api/whatsapp/agent/history-sync', { method: 'POST', key: AGENT_KEY, body: batch });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  batch.messages[0].provider_message_id = 'HIST-MEDIA-NAME-2';
  batch.messages[0].media_name = '../Price List.pdf';
  const bad = await api('/api/whatsapp/agent/history-sync', { method: 'POST', key: AGENT_KEY, body: batch });
  assert.equal(bad.status, 200, JSON.stringify(bad.json));
  const list = await api(`/api/whatsapp/messages?phone=${A}`, { token: bearer });
  assert.ok(!(list.json.data || []).some((m) => m.media_name === '../Price List.pdf'), 'traversal name never stored');
});

test('events: disallowed/parameterised media_mime strips media, message still stores', async () => {
  const ev = mediaEvent({
    message_type: 'audio', body: null, media_path: null,
    media_mime: 'audio/ogg; codecs=opus', media_size: null,
  });
  const res = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: ev });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.stored, true);
  const list = await api(`/api/whatsapp/messages?phone=${A}`, { token: bearer });
  const row = (list.json.data || []).find((m) => m.provider_message_id === ev.provider_message_id);
  assert.ok(row, 'message must store despite bad mime');
  assert.equal(row.media_mime ?? null, null);
});

test('events: receipt with empty remote_jid and message with unknown type still store (no dead-letter)', async () => {
  // Seed the outbound row first, so this proves the equivalent of
  // Malik's 1 dead receipt ('The given data was invalid.') now
  // DELIVERS on Retry — accepted AND applied — not merely 200s
  // against an unknown id.
  const seed = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: mediaEvent({
      provider_message_id: 'RECEIPT-NO-JID-1', direction: 'outbound',
      body: 'seeded outbound', message_timestamp: 1699999900,
    }),
  });
  assert.equal(seed.status, 200, JSON.stringify(seed.json));
  assert.equal(seed.json.stored, true);
  const receipt = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'receipt', provider_message_id: 'RECEIPT-NO-JID-1',
      remote_jid: '', phone: '', account_phone: '+92 300 0000001',
      status: 'delivered', message_timestamp: 1700000000,
    },
  });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.json));
  assert.equal(receipt.json.updated, 1, 'empty-jid receipt must flip the seeded row');
  const seededList = await api(`/api/whatsapp/messages?phone=${A}&per_page=100`, { token: bearer });
  const seededRow = (seededList.json.data || []).find((m) => m.provider_message_id === 'RECEIPT-NO-JID-1');
  assert.ok(seededRow);
  assert.equal(seededRow.status, 'delivered');
  const ev = mediaEvent({ message_type: 'hologramMessage', body: 'future type', phone: `+${A}` });
  const res = await api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body: ev });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.stored, true);
  const list = await api(`/api/whatsapp/messages?phone=${A}`, { token: bearer });
  const row = (list.json.data || []).find((m) => m.provider_message_id === ev.provider_message_id);
  assert.ok(row, 'unknown-type message must store');
  assert.equal(row.message_type, 'other');
});
