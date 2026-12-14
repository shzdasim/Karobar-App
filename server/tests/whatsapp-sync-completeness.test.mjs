// WhatsApp sync completeness (2026-12-11, Lane B) — unit + integration.
//
// Unit: sidecar lib helpers (offline source, chat-state extraction,
// edit/revoke detection, history-media eligibility, on-demand clamp).
// Integration: real server on scratch SQLite + stub sidecar capturing
// /fetch-older and /resync-app-state. Covers fromMe live capture,
// offline catch-up source, edit/revoke/reaction events, app-state
// chat-state endpoint, history media backfill, fetch-older relay with
// the oldest stored message, and chat-state re-sync relay.
// A real phone answering fetchMessageHistory / app-state sync can only
// be proven on Malik's phone + PC — stated in the Lane B report.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  sourceForUpsertType,
  chatStateFromUpdate,
  extractEditedText,
  isRevokeUpdate,
  historyMediaEligible,
  clampOnDemandCount,
  buildLidPnMap,
} from '../../scripts/whatsapp-agent-lib.mjs';

// --- unit -------------------------------------------------------------------
test('sourceForUpsertType: append is offline (never toast), notify is live', () => {
  assert.equal(sourceForUpsertType('append'), 'offline');
  assert.equal(sourceForUpsertType('notify'), 'live');
  assert.equal(sourceForUpsertType(undefined), 'live');
});

test('chatStateFromUpdate extracts archive/pin/mute/read, skips groups and bare ids', () => {
  const st = chatStateFromUpdate({
    id: '923001234567@s.whatsapp.net', archived: true, pinned: 1700000000000,
    muteEndTime: 1700003600, unreadCount: 0,
  }, null);
  assert.equal(st.phone, '923001234567');
  assert.equal(st.archived, true);
  assert.equal(st.pinned_at, 1700000000); // ms normalized to s
  assert.equal(st.mute_end_time, 1700003600);
  assert.equal(st.unread_count, 0);
  assert.equal(chatStateFromUpdate({ id: '120363@g.us', archived: true }, null), null);
  assert.equal(chatStateFromUpdate({ id: '923001234567@s.whatsapp.net' }, null), null);
  const lidMap = buildLidPnMap([{ lid: '28110661619765@lid', pn: '923001234567@s.whatsapp.net' }]);
  assert.equal(chatStateFromUpdate({ id: '28110661619765@lid', unreadCount: -1 }, lidMap).phone, '923001234567');
  assert.equal(chatStateFromUpdate({ id: '28110661619765@lid', unreadCount: -1 }, null), null);
});

test('edit/revoke detection from messages.update shapes', () => {
  assert.equal(
    extractEditedText({ update: { message: { editedMessage: { message: { conversation: 'fixed text' } } } } }),
    'fixed text',
  );
  assert.equal(extractEditedText({ update: { status: 3 } }), null);
  assert.equal(isRevokeUpdate({ update: { message: null, messageStubType: 1 } }), true);
  assert.equal(isRevokeUpdate({ update: { status: 3 } }), false);
});

test('historyMediaEligible: recent only, future-skew tolerant', () => {
  const now = 1700000000000;
  assert.equal(historyMediaEligible(1700000000 - 3600, now), true);
  assert.equal(historyMediaEligible(1700000000 - 31 * 24 * 3600, now), false);
  assert.equal(historyMediaEligible(0, now), false);
});

test('clampOnDemandCount bounds one page to 1..50', () => {
  assert.equal(clampOnDemandCount(500), 50);
  assert.equal(clampOnDemandCount(0), 50);
  assert.equal(clampOnDemandCount(10), 10);
  assert.equal(clampOnDemandCount(-3), 1);
});

// --- integration ------------------------------------------------------------
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3597; // unique: exit0-recovery owns 3599/3598
const STUB_PORT = 3596;
const AGENT_KEY = 'wa-sync-test-key-0123456789abcdef';
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `wa-sync-${process.pid}-`));
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'agent-storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const stubCalls = [];
let stubServer;
let server;
let agent;
let bearer;
const PHONE = '923005551111';

async function api(pathname, { method = 'GET', token = null, key = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['x-api-key'] = key;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method, headers, body: body !== null ? JSON.stringify(body) : undefined,
  });
  return { status: resp.status, json: await resp.json().catch(() => ({})) };
}
const event = (body) => api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body });
async function thread(phone = PHONE) {
  const r = await api(`/api/whatsapp/messages?phone=${phone}&per_page=500`, { token: bearer });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.data;
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  stubServer = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers['x-api-key'] !== AGENT_KEY) return send(401, { ok: false });
      const body = raw ? JSON.parse(raw) : {};
      stubCalls.push({ url: req.url, body });
      if (req.url === '/status') return send(200, { ok: true, status: 'connected', running: true, user: { phone: '923000000001' } });
      if (req.url === '/fetch-older') return send(200, { ok: true, requested: body.count, message: 'Asked the phone.' });
      if (req.url === '/resync-app-state') return send(200, { ok: true, message: 'Chat states re-synced.' });
      if (req.url === '/shutdown') return send(200, { ok: true });
      return send(404, { ok: false });
    });
  });
  await new Promise((r) => stubServer.listen(STUB_PORT, '127.0.0.1', r));
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  const login = await api('/api/login', { method: 'POST', body: { email: 'admin@example.com', password: 'password' } });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  bearer = login.json.token;
});

after(async () => {
  try { agent?.stopSupervisor(); } catch { /* ignore */ }
  try {
    const { stopBookerWatcher } = await import('../src/services/bookerWatcher.js');
    stopBookerWatcher();
  } catch { /* ignore */ }
  try {
    const { getApps, deleteApp } = await import('firebase-admin/app');
    for (const app of getApps()) { try { await deleteApp(app); } catch { /* ignore */ } }
  } catch { /* ignore */ }
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { stubServer?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => stubServer?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('fromMe phone-sent message stores outbound/sent; echo dedupes', async () => {
  const body = {
    event_type: 'message', provider_message_id: 'SYNC-FROMME-1',
    remote_jid: `${PHONE}@s.whatsapp.net`, phone: PHONE, direction: 'outbound',
    message_type: 'text', body: 'Sent from the phone', message_timestamp: 1700001000, source: 'live',
  };
  const r = await event(body);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.duplicate, false);
  const dup = await event(body);
  assert.equal(dup.json.duplicate, true);
  const rows = (await thread()).filter((m) => m.provider_message_id === 'SYNC-FROMME-1');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].direction, 'outbound');
  assert.equal(rows[0].status, 'sent');
});

test('offline catch-up stores source=offline and is excluded from source=live', async () => {
  const r = await event({
    event_type: 'message', provider_message_id: 'SYNC-OFFLINE-1',
    remote_jid: `${PHONE}@s.whatsapp.net`, phone: PHONE, direction: 'inbound',
    message_type: 'text', body: 'Arrived while PC was off', message_timestamp: 1700000900, source: 'offline',
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const live = await api(`/api/whatsapp/messages?phone=${PHONE}&per_page=500&source=live`, { token: bearer });
  assert.equal(live.json.data.some((m) => m.provider_message_id === 'SYNC-OFFLINE-1'), false);
  const off = await api(`/api/whatsapp/messages?phone=${PHONE}&per_page=500&source=offline`, { token: bearer });
  assert.equal(off.json.data.some((m) => m.provider_message_id === 'SYNC-OFFLINE-1'), true);
});

test('edit, revoke and reaction events update the stored row', async () => {
  await event({
    event_type: 'message', provider_message_id: 'SYNC-EDIT-1',
    remote_jid: `${PHONE}@s.whatsapp.net`, phone: PHONE, direction: 'inbound',
    message_type: 'text', body: 'origianl', message_timestamp: 1700001100, source: 'live',
  });
  const edit = await event({
    event_type: 'edit', provider_message_id: 'SYNC-EDIT-1',
    remote_jid: `${PHONE}@s.whatsapp.net`, phone: PHONE, body: 'original', message_timestamp: 1700001200,
  });
  assert.equal(edit.json.updated, 1);
  const react = await event({
    event_type: 'reaction', provider_message_id: 'SYNC-EDIT-1',
    remote_jid: `${PHONE}@s.whatsapp.net`, phone: PHONE, reaction: '👍', message_timestamp: 1700001210,
  });
  assert.equal(react.json.updated, 1);
  let row = (await thread()).find((m) => m.provider_message_id === 'SYNC-EDIT-1');
  assert.equal(row.body, 'original');
  assert.ok(row.edited_at);
  assert.equal(row.reaction, '👍');
  const revoke = await event({
    event_type: 'revoke', provider_message_id: 'SYNC-EDIT-1',
    remote_jid: `${PHONE}@s.whatsapp.net`, phone: PHONE, message_timestamp: 1700001300,
  });
  assert.equal(revoke.json.updated, 1);
  row = (await thread()).find((m) => m.provider_message_id === 'SYNC-EDIT-1');
  assert.ok(row.deleted_at);
});

test('chat-state endpoint applies archive/pin/mute/read and marked-unread', async () => {
  const r = await api('/api/whatsapp/agent/chat-state', {
    method: 'POST', key: AGENT_KEY,
    body: { chats: [{ phone: PHONE, archived: true, pinned_at: 1700002000, mute_end_time: 1999999999, unread_count: 0 }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.applied, 1);
  const convs = (await api('/api/whatsapp/conversations', { token: bearer })).json.data;
  const conv = convs.find((c) => c.phone === PHONE);
  assert.equal(Number(conv.archived), 1);
  assert.equal(Number(conv.pinned_at), 1700002000);
  assert.equal(Number(conv.unread_count), 0);
  const marked = await api('/api/whatsapp/agent/chat-state', {
    method: 'POST', key: AGENT_KEY,
    body: { chats: [{ phone: PHONE, unread_count: -1 }] },
  });
  assert.equal(marked.json.applied, 1);
  const conv2 = (await api('/api/whatsapp/conversations', { token: bearer })).json.data.find((c) => c.phone === PHONE);
  assert.ok(Number(conv2.unread_count) >= 1);
  const noKey = await api('/api/whatsapp/agent/chat-state', { method: 'POST', body: { chats: [] } });
  assert.equal(noKey.status, 401);
});

test('history media backfills a row stored without media, never overwrites', async () => {
  const base = {
    provider_message_id: 'SYNC-HIST-MEDIA-1', remote_jid: `${PHONE}@s.whatsapp.net`,
    phone: PHONE, direction: 'inbound', message_type: 'image', body: null, message_timestamp: 1700000500,
  };
  const first = await api('/api/whatsapp/agent/history-sync', {
    method: 'POST', key: AGENT_KEY,
    body: { account_phone: '923000000001', chats: [], contacts: [], messages: [base] },
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const withMedia = {
    ...base, media_path: 'media/2026-12-11/SYNC-HIST-MEDIA-1.jpg',
    media_mime: 'image/jpeg', media_size: 12345, media_name: null,
  };
  const second = await api('/api/whatsapp/agent/history-sync', {
    method: 'POST', key: AGENT_KEY,
    body: { account_phone: '923000000001', chats: [], contacts: [], messages: [withMedia] },
  });
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.stored.duplicates, 1);
  const row = (await thread()).find((m) => m.provider_message_id === 'SYNC-HIST-MEDIA-1');
  assert.equal(row.media_path, 'media/2026-12-11/SYNC-HIST-MEDIA-1.jpg');
  assert.equal(Number(row.media_size), 12345);
  // Strip-and-store: a traversal media_path must not 422 the whole
  // history batch. The message stores with every media field stripped,
  // and the media route has nothing to serve for it.
  const bad = await api('/api/whatsapp/agent/history-sync', {
    method: 'POST', key: AGENT_KEY,
    body: { chats: [], contacts: [], messages: [{ ...base, provider_message_id: 'SYNC-BAD-1', message_timestamp: 1700000600, media_path: '../evil.jpg', media_mime: 'image/jpeg', media_size: 999, media_name: 'evil.jpg' }] },
  });
  assert.equal(bad.status, 200, JSON.stringify(bad.json));
  assert.equal(bad.json.stored.messages, 1);
  const badRow = (await thread()).find((m) => m.provider_message_id === 'SYNC-BAD-1');
  assert.ok(badRow, 'message must store despite traversal media_path');
  assert.equal(badRow.media_path ?? null, null, 'traversal media_path must never be stored');
  assert.equal(badRow.media_mime ?? null, null, 'companion media_mime must be stripped with the bad path');
  assert.equal(badRow.media_size ?? null, null);
  assert.equal(badRow.media_name ?? null, null);
  const served = await api(`/api/whatsapp/media/${badRow.id}`, { token: bearer });
  assert.equal(served.status, 404, 'stripped media must never be served');
});

test('fetch-older relays the oldest stored message to the sidecar', async () => {
  stubCalls.length = 0;
  const r = await api(`/api/whatsapp/conversations/${PHONE}/fetch-older`, { method: 'POST', token: bearer, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const call = stubCalls.find((c) => c.url === '/fetch-older');
  assert.ok(call, 'sidecar must receive /fetch-older');
  assert.equal(call.body.oldest_message_id, 'SYNC-HIST-MEDIA-1'); // ts 1700000500, oldest
  assert.equal(call.body.remote_jid, `${PHONE}@s.whatsapp.net`);
  assert.equal(call.body.count, 50);
});

test('chat-states re-sync relays to the sidecar', async () => {
  stubCalls.length = 0;
  const r = await api('/api/whatsapp/sync/chat-states', { method: 'POST', token: bearer, body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(stubCalls.some((c) => c.url === '/resync-app-state'));
});
