// WhatsApp history sync (2026-12-09) — server integration tests (node:test).
//
// Boots the REAL server on a scratch SQLite DB (migrate + seed) and POSTs
// synthetic Baileys-shaped history batches to POST /api/whatsapp/agent/events
// (live) and /agent/history-sync (sidecar-key auth), exactly as the sidecar
// would. No real WhatsApp account is needed anywhere here. The REAL
// sidecar's emission of these batches (Baileys `messaging-history.set`) is
// proven in the packaged-app verification with a stub sidecar (see
// ~/workspace/karobar-whatsapp-crm/history-sync/NOTES.md) — a real
// link-time sync from a real phone can only be proven on Malik's phone.
//
// Covered: batch storage with source='history', dedupe on re-post and on
// overlap with live upserts, contacts merge rule (fill-empty, photo
// untouched), per-chat unread set/clear, live-inbound unread increment
// (once, never on duplicate), group/no-content skips, media-only rows,
// fromMe-as-outbound, LID resolution, server-side caps, auth + validation.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3499;
const STUB_PORT = 3498;
const AGENT_KEY = 'wa-history-test-key-0123456789abcdef';
const TEST_RUN = `wa-history-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const AGENT_STORAGE = path.join(scratchDir, 'agent-storage');
process.env.KAROBAR_STORAGE_DIR = AGENT_STORAGE;

process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const stub = { server: null };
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
    return sendJson(200, { ok: true, status: 'connected', running: true, user: { phone: '923000000001', name: 'Test Shop' } });
  }
  if (req.method === 'POST' && req.url === '/shutdown') return sendJson(200, { ok: true, stopped: true });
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

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });

  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));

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

// --- Synthetic Baileys-shaped history batch (TEST phones only) --------------
const A = '923001111111';
const B = '923002222222';
const LID_PHONE = '923003333333';
const LID = '28110661619765';
const GROUP_JID = '120363111111111@g.us';

function historyBatch() {
  return {
    account_phone: '923000000001',
    sync_type: 3, // RECENT
    progress: 100,
    is_latest: true,
    chats: [
      { phone: A, name: 'Ayesha Khan', unread_count: 3, conversation_timestamp: 1700000000 },
      { phone: B, name: 'Bilal Store', unread_count: 0, conversation_timestamp: 1699990000 },
      { phone: LID_PHONE, name: 'LID Customer', unread_count: 1, conversation_timestamp: 1699980000 },
    ],
    contacts: [
      { phone: A, display_name: 'Ayesha Khan' },
      { phone: B, display_name: 'Bilal Store' },
      { phone: LID_PHONE, display_name: 'LID Customer' },
    ],
    messages: [
      { provider_message_id: 'HIST-A-1', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'inbound', message_type: 'text', body: 'Hello, do you have Panadol?', message_timestamp: 1699999000 },
      // fromMe history: the shop's own message sent from the phone.
      { provider_message_id: 'HIST-A-2', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'outbound', message_type: 'text', body: 'Yes, in stock.', message_timestamp: 1699999100 },
      // Media-only history row: no text, no download — body null + type.
      { provider_message_id: 'HIST-A-3', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'inbound', message_type: 'image', body: null, message_timestamp: 1699999200 },
      { provider_message_id: 'HIST-B-1', remote_jid: `${B}@s.whatsapp.net`, phone: B, direction: 'inbound', message_type: 'text', body: 'What time do you close?', message_timestamp: 1699989000 },
      // LID-addressed message: remote is the @lid JID, phone is resolved.
      { provider_message_id: 'HIST-L-1', remote_jid: `${LID}@lid`, phone: LID_PHONE, direction: 'inbound', message_type: 'text', body: 'LID hello', message_timestamp: 1699979000 },
      // Group message: must be skipped, never stored.
      { provider_message_id: 'HIST-G-1', remote_jid: GROUP_JID, phone: '120363111111111', direction: 'inbound', message_type: 'text', body: 'group chat', message_timestamp: 1699978000 },
      // Bare protocol frame: no text, no meaningful type — skipped.
      { provider_message_id: 'HIST-X-1', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'inbound', message_type: 'other', body: null, message_timestamp: 1699977000 },
    ],
  };
}

async function syncHistory(body, key = AGENT_KEY) {
  return api('/api/whatsapp/agent/history-sync', { method: 'POST', key, body });
}

async function liveEvent(body, key = AGENT_KEY) {
  return api('/api/whatsapp/agent/events', { method: 'POST', key, body });
}

async function conversations() {
  const r = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(r.status, 200, `conversations must answer 200: ${JSON.stringify(r.json)}`);
  return r.json.data;
}

async function threadMessages(phone, extra = '') {
  const r = await api(`/api/whatsapp/messages?phone=${phone}&per_page=500${extra}`, { token: bearer });
  assert.equal(r.status, 200, `messages must answer 200: ${JSON.stringify(r.json)}`);
  return r.json.data;
}

// 1. First sync stores the batch with source='history' + unread counts.
test('history sync stores chats/contacts/messages with source=history and unread counts', async () => {
  const r = await syncHistory(historyBatch());
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.deepEqual(r.json.stored, { messages: 5, duplicates: 0, contacts: 3, chats: 3 });
  assert.equal(r.json.skipped.group, 1);
  assert.equal(r.json.skipped.no_content, 1);

  const convs = await conversations();
  const a = convs.find((c) => c.phone === A);
  assert.ok(a, 'chat A must appear in conversations');
  assert.equal(a.display_name, 'Ayesha Khan');
  assert.equal(a.unread_count, 3);
  assert.equal(a.message_count, 3);
  const lid = convs.find((c) => c.phone === LID_PHONE);
  assert.ok(lid, 'LID chat must appear under the real phone, not the LID digits');
  assert.equal(lid.unread_count, 1);
  assert.equal(convs.find((c) => c.phone === LID), undefined, 'no phantom LID conversation');

  const rows = await threadMessages(A);
  assert.equal(rows.length, 3);
  assert.ok(rows.every((m) => m.source === 'history'));
  const media = rows.find((m) => m.provider_message_id === 'HIST-A-3');
  assert.equal(media.message_type, 'image');
  assert.equal(media.body, null);
  const own = rows.find((m) => m.provider_message_id === 'HIST-A-2');
  assert.equal(own.direction, 'outbound');
  assert.equal(own.status, 'sent');
});

// 2. The source filter: history rows never appear under source=live.
test('GET /messages source filter: live excludes history, history returns only history', async () => {
  const live = await threadMessages(A, '&source=live');
  assert.equal(live.length, 0);
  const hist = await threadMessages(A, '&source=history');
  assert.equal(hist.length, 3);
  const bogus = await threadMessages(A, '&source=bogus');
  assert.equal(bogus.length, 3, 'unknown source is lenient — ignored, never a 400');
});

// 3. Re-posting the same batch is a no-op (dedupe on provider_message_id).
test('re-posting the same batch stores nothing twice', async () => {
  const r = await syncHistory(historyBatch());
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.stored, { messages: 0, duplicates: 5, contacts: 3, chats: 3 });
  const rows = await threadMessages(A);
  assert.equal(rows.length, 3);
});

// 4. Overlap with live upserts: the same provider id is one row, either way round.
test('history/live overlap dedupes on provider_message_id in both directions', async () => {
  // Live first, then history carrying the same id.
  const live = await liveEvent({
    event_type: 'message', provider_message_id: 'OVERLAP-1', remote_jid: `${B}@s.whatsapp.net`,
    phone: B, message_timestamp: 1700001000, message_type: 'text', body: 'live first',
  });
  assert.equal(live.status, 200);
  assert.equal(live.json.duplicate, false);
  const batch = historyBatch();
  batch.messages = [
    { provider_message_id: 'OVERLAP-1', remote_jid: `${B}@s.whatsapp.net`, phone: B, direction: 'inbound', message_type: 'text', body: 'live first', message_timestamp: 1700001000 },
    { provider_message_id: 'OVERLAP-2', remote_jid: `${B}@s.whatsapp.net`, phone: B, direction: 'inbound', message_type: 'text', body: 'history only', message_timestamp: 1700001100 },
  ];
  batch.chats = [{ phone: B, name: 'Bilal Store', unread_count: 0, conversation_timestamp: 1700001100 }];
  batch.contacts = [{ phone: B, display_name: 'Bilal Store' }];
  const r = await syncHistory(batch);
  assert.equal(r.status, 200);
  assert.equal(r.json.stored.messages, 1, 'only OVERLAP-2 is new');
  assert.equal(r.json.stored.duplicates, 1, 'OVERLAP-1 dedupes against the live row');
  const rows = await threadMessages(B);
  assert.equal(rows.filter((m) => m.provider_message_id === 'OVERLAP-1').length, 1);
  assert.equal(rows.find((m) => m.provider_message_id === 'OVERLAP-1').source, 'live');

  // History first, then the same id arriving live.
  const dup = await liveEvent({
    event_type: 'message', provider_message_id: 'HIST-B-1', remote_jid: `${B}@s.whatsapp.net`,
    phone: B, message_timestamp: 1699989000, message_type: 'text', body: 'What time do you close?',
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
});

// 5. Contacts merge rule: fill-empty only, never overwrite, photo untouched.
test('contacts merge: stored name is never overwritten, empty name is filled, photo untouched', async () => {
  const NAMED = '923004444444';
  const UNNAMED = '923005555555';
  const WITH_PHOTO = '923006666666';
  // NAMED: live event with a name first.
  await liveEvent({
    event_type: 'message', provider_message_id: 'MERGE-NAMED-1', remote_jid: `${NAMED}@s.whatsapp.net`,
    phone: NAMED, message_timestamp: 1700002000, message_type: 'text', body: 'hi', push_name: 'Old Name',
  });
  // UNNAMED: live event with no push_name.
  await liveEvent({
    event_type: 'message', provider_message_id: 'MERGE-UNNAMED-1', remote_jid: `${UNNAMED}@s.whatsapp.net`,
    phone: UNNAMED, message_timestamp: 1700002000, message_type: 'text', body: 'hi',
  });
  // WITH_PHOTO: live event carrying a profile photo path.
  await liveEvent({
    event_type: 'message', provider_message_id: 'MERGE-PHOTO-1', remote_jid: `${WITH_PHOTO}@s.whatsapp.net`,
    phone: WITH_PHOTO, message_timestamp: 1700002000, message_type: 'text', body: 'hi',
    push_name: 'Photo Person', profile_photo_path: `media/profiles/${WITH_PHOTO}.jpg`,
  });
  const r = await syncHistory({
    account_phone: '923000000001',
    chats: [],
    contacts: [
      { phone: NAMED, display_name: 'New Name From Sync' },
      { phone: UNNAMED, display_name: 'Filled By Sync' },
      { phone: WITH_PHOTO, display_name: 'Renamed By Sync' },
    ],
    messages: [],
  });
  assert.equal(r.status, 200);
  const convs = await conversations();
  assert.equal(convs.find((c) => c.phone === NAMED).display_name, 'Old Name');
  assert.equal(convs.find((c) => c.phone === UNNAMED).display_name, 'Filled By Sync');
  assert.equal(convs.find((c) => c.phone === WITH_PHOTO).display_name, 'Photo Person');
  assert.equal(convs.find((c) => c.phone === WITH_PHOTO).photo_url, `/api/whatsapp/contacts/${WITH_PHOTO}/photo`);
});

// 6. Per-chat unread: set by sync, cleared by /read.
test('unread set by sync, cleared by POST /conversations/:phone/read', async () => {
  const convs = await conversations();
  assert.equal(convs.find((c) => c.phone === A).unread_count, 3);
  const r = await api(`/api/whatsapp/conversations/${A}/read`, { method: 'POST', token: bearer });
  assert.equal(r.status, 200);
  // receipt_sent:false — this stub sidecar has no /read-messages route
  // (404), and a lost receipt must never fail the read (2026-12-12).
  assert.equal(r.json.ok, true); assert.equal(r.json.phone, A);
  assert.equal(r.json.unread_count, 0); assert.equal(r.json.receipt_sent, false);
  assert.ok(Number(r.json.last_read_at) > 0, 'verified-read watermark returned (3.0.65)');
  const after = await conversations();
  assert.equal(after.find((c) => c.phone === A).unread_count, 0);
  // Idempotent: reading again is still 200 + 0.
  const r2 = await api(`/api/whatsapp/conversations/${A}/read`, { method: 'POST', token: bearer });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.unread_count, 0);
  // Unknown phone: still 200 (nothing to clear), never a 404.
  const r3 = await api('/api/whatsapp/conversations/923009999999/read', { method: 'POST', token: bearer });
  assert.equal(r3.status, 200);
});

// 7. Live inbound increments unread by 1 — once, never on duplicate delivery.
test('live inbound increments unread once; duplicate delivery does not double-count', async () => {
  const before = (await conversations()).find((c) => c.phone === B).unread_count;
  const first = await liveEvent({
    event_type: 'message', provider_message_id: 'UNREAD-LIVE-1', remote_jid: `${B}@s.whatsapp.net`,
    phone: B, message_timestamp: 1700003000, message_type: 'text', body: 'live ping',
  });
  assert.equal(first.json.duplicate, false);
  const mid = (await conversations()).find((c) => c.phone === B).unread_count;
  assert.equal(mid, before + 1);
  const dup = await liveEvent({
    event_type: 'message', provider_message_id: 'UNREAD-LIVE-1', remote_jid: `${B}@s.whatsapp.net`,
    phone: B, message_timestamp: 1700003000, message_type: 'text', body: 'live ping',
  });
  assert.equal(dup.json.duplicate, true);
  const after = (await conversations()).find((c) => c.phone === B).unread_count;
  assert.equal(after, before + 1);
});

// 8. Auth + validation discipline.
test('history-sync requires the sidecar key and rejects bad payloads', async () => {
  const noKey = await syncHistory(historyBatch(), null);
  assert.equal(noKey.status, 401);
  const badKey = await api('/api/whatsapp/agent/history-sync', {
    method: 'POST', key: 'wrong-key', body: historyBatch(),
  });
  assert.equal(badKey.status, 401);

  // History media (2026-12-11): valid media fields are accepted and
  // stored; a traversal media_path is stripped (2026-12-12) — the
  // message stores, the batch never fails over media metadata.
  const withMedia = historyBatch();
  withMedia.messages = [
    { provider_message_id: 'HIST-MEDIA-1', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'inbound', message_type: 'image', body: null, message_timestamp: 1700004000, media_path: 'media/2026-12-09/x.jpg', media_mime: 'image/jpeg', media_size: 100 },
  ];
  const good = await syncHistory(withMedia);
  assert.equal(good.status, 200, JSON.stringify(good.json));
  const rows = await threadMessages(A);
  assert.equal(rows.find((m) => m.provider_message_id === 'HIST-MEDIA-1')?.media_path, 'media/2026-12-09/x.jpg');
  const traversal = historyBatch();
  traversal.messages = [
    { provider_message_id: 'HIST-MEDIA-2', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'inbound', message_type: 'image', body: null, message_timestamp: 1700004001, media_path: '../x.jpg', media_mime: 'image/jpeg' },
  ];
  const bad = await syncHistory(traversal);
  assert.equal(bad.status, 200, JSON.stringify(bad.json));
  const rows2 = await threadMessages(A);
  assert.equal(rows2.find((m) => m.provider_message_id === 'HIST-MEDIA-2')?.media_path ?? null, null);

  // Bad phone shape: row skipped, batch still stores (2026-12-12 —
  // one bad row must never 422 the whole history batch).
  const badPhone = historyBatch();
  badPhone.chats = [{ phone: 'not-a-phone', name: 'Bad', unread_count: 0, conversation_timestamp: 1 }];
  badPhone.messages = [];
  const bad2 = await syncHistory(badPhone);
  assert.equal(bad2.status, 200, JSON.stringify(bad2.json));
  assert.equal(bad2.json.stored.chats, 0);
});

// 9. Server-side caps (raised 2026-12-11): 505 chats -> 500 stored; 210 messages in one chat -> 200 stored.
test('server-side caps bound an oversized batch (defence in depth)', async () => {
  const chats = Array.from({ length: 505 }, (_, i) => ({
    phone: `92301000${String(100 + i).padStart(3, '0')}`,
    name: `Cap Chat ${i}`,
    unread_count: 0,
    conversation_timestamp: 1700010000 + i,
  }));
  const r = await syncHistory({ account_phone: '923000000001', chats, contacts: [], messages: [] });
  assert.equal(r.status, 200);
  assert.equal(r.json.stored.chats, 500);
  assert.equal(r.json.stored.contacts, 500);

  const many = Array.from({ length: 210 }, (_, i) => ({
    provider_message_id: `HIST-CAP-${i}`, remote_jid: '923019999999@s.whatsapp.net',
    phone: '923019999999', direction: 'inbound', message_type: 'text',
    body: `msg ${i}`, message_timestamp: 1700020000 + i,
  }));
  const r2 = await syncHistory({
    account_phone: '923000000001',
    chats: [{ phone: '923019999999', name: 'Cap Messages', unread_count: 0, conversation_timestamp: 1700020000 }],
    contacts: [{ phone: '923019999999', display_name: 'Cap Messages' }],
    messages: many,
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.json.stored.messages, 200);
  assert.equal(r2.json.stored.duplicates, 0);
  const rows = await threadMessages('923019999999');
  assert.equal(rows.length, 200);
});
