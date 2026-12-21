// WhatsApp unread badge fix (2026-12-12) — server integration tests.
//
// The two bugs this pins down:
//  1. Stuck 99+ Topbar badge: it was (all-inbound total) minus a
//     localStorage seen-total summed over the LIMIT-500 conversations
//     list — two different totals. Any inbound row outside that list
//     (orphan phone / no contact, >500 chats, null phone) stuck it
//     forever. Fix: GET /api/whatsapp/unread = SUM(per-chat
//     unread_count), the same rows the inbox pills show.
//  2. Resurrecting per-chat unread: opening a thread zeroed the server
//     count but sent NO read receipt to the phone, so the phone's stale
//     unread came back via chats.update -> /agent/chat-state and via
//     history-sync, over and over. Fix: read watermark
//     (last_read_at/last_read_message_id) stamped on /read + best-effort
//     read receipts via the sidecar (POST /read-messages), and every
//     unread-raising path (live/offline events, chat-state, history
//     sync) refuses to raise a chat for anything at/older than the
//     watermark. Read-on-phone (0) always applies; mark-unread (-1) is
//     watermark-guarded too (app-state replays it every sync — the
//     still-New-on-3.0.63 bug).
//
// Boots the REAL server on a scratch SQLite DB (migrate + seed) with a
// stub sidecar capturing /read-messages, exactly like
// whatsapp-history-sync.test.mjs. Ports 3617/3616 (3599/3598 are taken
// by whatsapp-sync-completeness + whatsapp-exit0-recovery).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3617;
const STUB_PORT = 3616;
const AGENT_KEY = 'wa-unread-test-key-0123456789abcdef';
const TEST_RUN = `wa-unread-${process.pid}`;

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

// Stub sidecar: captures read-receipt calls; failRead simulates a
// sidecar that answers but could not send (not linked / phone offline).
const stub = { server: null, readCalls: [], failRead: false };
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
  if (req.method === 'POST' && req.url === '/read-messages') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      stub.readCalls.push(body);
      if (stub.failRead) return sendJson(200, { ok: false, reason: 'not_connected', marked: 0 });
      return sendJson(200, { ok: true, marked: (body.keys || []).length, receipts_sent: true, chat_marked_read: true });
    });
    return;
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

// --- Helpers -----------------------------------------------------------------
const P1 = '923011111111'; // main resurrection scenario
const P2 = '923022222222'; // live/offline/history event increments
const P3 = '923033333333'; // orphan (contact deleted under its messages)
const P4 = '923044444444'; // never read: phone counts still apply
const OLD = 1700000000; // long before any read watermark (real now)
const future = (plusSec) => Math.floor(Date.now() / 1000) + plusSec;

async function unread() {
  const r = await api('/api/whatsapp/unread', { token: bearer });
  assert.equal(r.status, 200, `GET /unread must answer 200: ${JSON.stringify(r.json)}`);
  return r.json;
}

async function convUnread(phone) {
  const r = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(r.status, 200);
  const conv = r.json.data.find((c) => c.phone === phone);
  return conv ? Number(conv.unread_count) : null;
}

async function readChat(phone) {
  const r = await api(`/api/whatsapp/conversations/${phone}/read`, { method: 'POST', token: bearer });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

async function chatState(phone, unreadCount) {
  const r = await api('/api/whatsapp/agent/chat-state', {
    method: 'POST', key: AGENT_KEY,
    body: { chats: [{ phone, unread_count: unreadCount }] },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

async function historyChat(phone, unreadCount, conversationTimestamp, messages = []) {
  const r = await api('/api/whatsapp/agent/history-sync', {
    method: 'POST', key: AGENT_KEY,
    body: {
      account_phone: '923000000001',
      chats: [{ phone, name: 'Test', unread_count: unreadCount, conversation_timestamp: conversationTimestamp }],
      contacts: [{ phone, display_name: 'Test' }],
      messages,
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

async function event(phone, id, ts, source, remoteJid) {
  const r = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: id,
      remote_jid: remoteJid || (phone ? `${phone}@s.whatsapp.net` : '923099999999@s.whatsapp.net'),
      phone, message_timestamp: ts, message_type: 'text', body: `msg ${id}`,
      ...(source ? { source } : {}),
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json;
}

function contactRow(phone) {
  const db = new DatabaseSync(SQLITE_PATH, { readOnly: true });
  try {
    return db.prepare('SELECT unread_count, last_read_at, last_read_message_id FROM whatsapp_contacts WHERE phone = ?').get(phone);
  } finally {
    db.close();
  }
}

// 1. Seed + server-truth badge + read stamps watermark + sends receipt.
test('GET /unread sums per-chat unread; /read zeroes, stamps watermark, sends receipt keys', async () => {
  await historyChat(P1, 3, OLD + 300, [
    { provider_message_id: 'UB-P1-1', remote_jid: `${P1}@s.whatsapp.net`, phone: P1, direction: 'inbound', message_type: 'text', body: 'one', message_timestamp: OLD + 100 },
    { provider_message_id: 'UB-P1-2', remote_jid: `${P1}@s.whatsapp.net`, phone: P1, direction: 'inbound', message_type: 'text', body: 'two', message_timestamp: OLD + 200 },
  ]);
  assert.equal(await convUnread(P1), 3);
  { const b = await unread(); assert.equal(b.unread_total, 3); assert.equal(b.unread_chats, 1); assert.equal(b.inbound_total, 2); }

  const beforeSec = Math.floor(Date.now() / 1000);
  const r = await readChat(P1);
  assert.equal(r.ok, true); assert.equal(r.phone, P1); assert.equal(r.unread_count, 0); assert.equal(r.receipt_sent, true); assert.ok(Number(r.last_read_at) >= beforeSec);
  assert.equal(await convUnread(P1), 0);
  { const b = await unread(); assert.equal(b.unread_total, 0); assert.equal(b.unread_chats, 0); }

  // Watermark stamped: now-ish, pointing at the newest inbound row.
  const row = contactRow(P1);
  assert.ok(row.last_read_at >= beforeSec && row.last_read_at <= Math.floor(Date.now() / 1000),
    `last_read_at must be ~now, got ${row.last_read_at}`);
  assert.ok(Number(row.last_read_message_id) > 0, 'last_read_message_id must be stamped');

  // The sidecar was asked to receipt exactly this chat's inbound keys,
  // newest first, in the snake_case shape the lib normalises.
  assert.equal(stub.readCalls.length, 1);
  assert.equal(stub.readCalls[0].phone, P1);
  assert.deepEqual(
    stub.readCalls[0].keys.map((k) => k.provider_message_id),
    ['UB-P1-2', 'UB-P1-1'],
  );
  assert.equal(stub.readCalls[0].keys[0].remote_jid, `${P1}@s.whatsapp.net`);
  assert.equal(stub.readCalls[0].keys[0].message_timestamp, OLD + 200);
});

// 2. The resurrection sequence: stale phone counts must not re-badge.
// -1 is watermark-guarded too (2026-12-12 still-New on 3.0.63):
// Baileys replays markChatAsReadAction read=false as unreadCount -1 on
// every app-state initial sync/resync, so an unconditional -1 brought
// the New pill back after every read — exactly Malik's Hafiz Zahid /
// LID / +0 chats, whose receipts cannot clear the phone state.
test('chat-state stale positive AND stale -1 do not resurrect; 0 always applies', async () => {
  await chatState(P1, 3); // phone still thinks 3 unread (pre-fix bug)
  assert.equal(await convUnread(P1), 0, 'stale chat-state unread must stay cleared');

  await chatState(P1, -1); // app-state replay of marked-unread, pre-watermark
  assert.equal(await convUnread(P1), 0, 'stale mark-unread (-1) must stay cleared');

  await chatState(P1, 0); // read on the phone
  assert.equal(await convUnread(P1), 0, 'read-on-phone (0) always applies');

  await chatState(P1, 2); // stale again — newest inbound is pre-watermark
  assert.equal(await convUnread(P1), 0);
});

test('mark-unread (-1) still applies when inbound is newer than the watermark', async () => {
  const P5 = '923055555555';
  await event(P5, 'UB-P5-1', future(3600), 'live'); // newer than any read below? no — read stamps now
  await readChat(P5);
  assert.equal(await convUnread(P5), 0);
  // Newest inbound (future) is newer than the watermark (now): a -1
  // replay for genuinely-unseen activity still badges.
  await chatState(P5, -1);
  assert.equal(await convUnread(P5), 1, '-1 with post-watermark inbound applies');
  await readChat(P5);
  assert.equal(await convUnread(P5), 0);
});

test('LID-digit and +0 system chats: read clears and stale sync cannot resurrect', async () => {
  const LID = '28110661619765'; // Malik's phantom LID chat shape
  const SYS = '0'; // WhatsApp Business welcome chat
  for (const [phone, jid] of [[LID, `${LID}@lid`], [SYS, '0@s.whatsapp.net']]) {
    await historyChat(phone, 1, OLD + 700, [
      { provider_message_id: `UB-${phone}-1`, remote_jid: jid, phone, direction: 'inbound', message_type: 'text', body: 'old', message_timestamp: OLD + 700 },
    ]);
    assert.equal(await convUnread(phone), 1, `${phone} seeded unread`);
    const r = await readChat(phone);
    assert.equal(r.unread_count, 0);
    assert.equal(await convUnread(phone), 0, `${phone} cleared by /read`);
    await chatState(phone, -1); // app-state replay
    assert.equal(await convUnread(phone), 0, `${phone} -1 replay must not resurrect`);
    await chatState(phone, 1); // stale positive
    assert.equal(await convUnread(phone), 0, `${phone} stale positive must not resurrect`);
    await historyChat(phone, 1, OLD + 700); // sweep re-sync, stale
    assert.equal(await convUnread(phone), 0, `${phone} history re-sync must not resurrect`);
  }
});

test('history-sync stale unread does not resurrect; a newer chat still applies', async () => {
  await historyChat(P1, 3, OLD + 300); // re-sync with the phone's stale count
  assert.equal(await convUnread(P1), 0, 'stale history unread must stay cleared');

  await historyChat(P1, 2, future(7200)); // fresh payload ts, but newest inbound still old
  assert.equal(await convUnread(P1), 0, 'fresh conversationTimestamp alone must not resurrect (resurrects-again)');
  await historyChat(P1, 2, future(7200), [
    { provider_message_id: 'UB-P1-NEWER', remote_jid: `${P1}@s.whatsapp.net`, phone: P1, direction: 'inbound', message_type: 'text', body: 'newer', message_timestamp: future(7100) },
  ]);
  assert.equal(await convUnread(P1), 2, 'history unread with post-watermark inbound applies');

  const r = await readChat(P1);
  assert.equal(r.receipt_sent, true);
  assert.equal(await convUnread(P1), 0);
});

// 3. Event increments respect the watermark + source.
test('live/offline increments only for messages newer than the watermark; history never increments', async () => {
  await event(P2, 'UB-P2-1', OLD + 100, 'live'); // never read yet
  assert.equal(await convUnread(P2), 1);
  await readChat(P2);
  assert.equal(await convUnread(P2), 0);

  await event(P2, 'UB-P2-OLD-LIVE', OLD + 200, 'live'); // late delivery, already seen
  assert.equal(await convUnread(P2), 0, 'old live row must not re-badge');
  await event(P2, 'UB-P2-OLD-OFFLINE', OLD + 300, 'offline');
  assert.equal(await convUnread(P2), 0, 'old offline row must not re-badge');
  await event(P2, 'UB-P2-HISTORY', future(3600), 'history');
  assert.equal(await convUnread(P2), 0, 'history-source rows never increment (chat payload owns it)');

  await event(P2, 'UB-P2-NEW-OFFLINE', future(3600), 'offline'); // arrived while offline, after the read
  assert.equal(await convUnread(P2), 1, 'offline newer than watermark increments');
  await event(P2, 'UB-P2-NEW-LIVE', future(3700), 'live');
  assert.equal(await convUnread(P2), 2, 'live newer than watermark increments');
});

// 4. Orphan inbound rows cannot inflate the badge (the stuck-99+ cause).
test('orphan inbound rows (no contact) do not inflate GET /unread', async () => {
  const beforeBadge = await unread();
  // Inbound with no phone at all: stored, but no contact row exists.
  await event('', 'UB-ORPHAN-1', OLD + 400, 'live', '28110661619766@lid');
  // A real chat with unread, then its contact row is deleted under its
  // messages (the >500/orphan shape): messages remain, badge must not.
  await historyChat(P3, 5, OLD + 500, [
    { provider_message_id: 'UB-P3-1', remote_jid: `${P3}@s.whatsapp.net`, phone: P3, direction: 'inbound', message_type: 'text', body: 'orphan-to-be', message_timestamp: OLD + 500 },
  ]);
  assert.equal((await unread()).unread_total, beforeBadge.unread_total + 5);
  const db = new DatabaseSync(SQLITE_PATH);
  try {
    db.prepare('DELETE FROM whatsapp_contacts WHERE phone = ?').run(P3);
  } finally {
    db.close();
  }
  const afterBadge = await unread();
  assert.equal(afterBadge.unread_total, beforeBadge.unread_total,
    'badge is SUM(contact unread) — orphan message rows cannot inflate it');
  // The orphan messages themselves are still stored/counted as messages.
  const msgs = await api('/api/whatsapp/messages?direction=inbound&per_page=1', { token: bearer });
  assert.ok(Number(msgs.json.total) > afterBadge.unread_total,
    'inbound total exceeds badge — exactly the gap that stuck the old badge');
});

// 5. Receipt failure never fails the read; watermark still guards.
test('receipt failure: /read still 200 + zeroed, receipt_sent false', async () => {
  const P8 = '923099999998'; // isolated: P1 carries future inbound rows
  await historyChat(P8, 1, OLD + 100, [
    { provider_message_id: 'UB-P8-1', remote_jid: `${P8}@s.whatsapp.net`, phone: P8, direction: 'inbound', message_type: 'text', body: 'receipt', message_timestamp: OLD + 100 },
  ]);
  assert.equal(await convUnread(P8), 1);
  stub.failRead = true;
  try {
    const r = await readChat(P8);
    assert.equal(r.receipt_sent, false);
    assert.equal(r.unread_count, 0);
  } finally {
    stub.failRead = false;
  }
  assert.equal(await convUnread(P8), 0);
  await chatState(P8, 3); // phone never got the receipt — stale count
  assert.equal(await convUnread(P8), 0, 'watermark guards even when the receipt was lost');
});

// 6. Never-read chats: phone counts apply exactly as before.
test('never-read chat: chat-state and history unread apply (incl. missing conversation ts)', async () => {
  await chatState(P4, 4);
  assert.equal(await convUnread(P4), null, 'no messages yet — not in conversations list');
  assert.equal(Number(contactRow(P4).unread_count), 4);
  await historyChat(P4, 1, 0, [
    { provider_message_id: 'UB-P4-1', remote_jid: `${P4}@s.whatsapp.net`, phone: P4, direction: 'inbound', message_type: 'text', body: 'hi', message_timestamp: OLD + 600 },
  ]);
  assert.equal(await convUnread(P4), 1, 'no watermark — history unread applies even with ts 0');
});

// 7. Auth: /unread is a web route (bearer + whatsapp.view), not sidecar.
test('GET /unread requires web auth', async () => {
  const noAuth = await api('/api/whatsapp/unread');
  assert.equal(noAuth.status, 401);
  const sidecarKeyOnly = await api('/api/whatsapp/unread', { key: AGENT_KEY });
  assert.equal(sidecarKeyOnly.status, 401);
});

// 8. Still-New on 3.0.64 hardening: /read verifies persistence and
// returns the watermark; a missing contact row is upserted, never a
// silent 0-row ok:true.
test('/read returns last_read_at and persists even with no contact row', async () => {
  const P6 = '923066666666';
  await event(P6, 'UB-P6-1', OLD + 700, 'live');
  const db = new DatabaseSync(SQLITE_PATH);
  try { db.prepare('DELETE FROM whatsapp_contacts WHERE phone = ?').run(P6); } finally { db.close(); }
  const r = await readChat(P6);
  assert.ok(Number(r.last_read_at) > 0, 'response carries the stamped watermark');
  const row = contactRow(P6);
  assert.equal(Number(row.unread_count), 0);
  assert.ok(Number(row.last_read_at) >= Number(r.last_read_at));
  await chatState(P6, -1);
  assert.equal(Number(contactRow(P6).unread_count), 0, 'stale -1 cannot resurrect after verified read');
});

// 9. Millisecond timestamps from a sidecar/phone variant must not
// defeat the watermark guards (ms >> last_read_at in seconds).
test('ms timestamps are normalized and cannot resurrect', async () => {
  const P9 = '923099999997'; // isolated: P1 carries future inbound rows
  await historyChat(P9, 1, OLD + 100, [
    { provider_message_id: 'UB-P9-1', remote_jid: `${P9}@s.whatsapp.net`, phone: P9, direction: 'inbound', message_type: 'text', body: 'ms', message_timestamp: OLD + 100 },
  ]);
  await readChat(P9);
  assert.equal(await convUnread(P9), 0);
  await historyChat(P9, 5, (OLD + 800) * 1000); // conversation ts in ms
  assert.equal(await convUnread(P9), 0, 'ms conversationTimestamp normalized to seconds');
  await event(P9, 'UB-P9-MS', (OLD + 900) * 1000, 'live'); // old message, ms ts
  assert.equal(await convUnread(P9), 0, 'ms message_timestamp normalized, no increment');
});

// 10. Resurrects-again audit (2026-12-12, after 3.0.65): assume the
// read persisted — replay must still not re-apply. Covers legacy
// millisecond rows already in the DB (pre-normalization), history
// payloads claiming a fresh conversationTimestamp, offline append of
// an old message, and LID-merge watermark carry.
test('legacy ms rows + fresh-ts history + offline append cannot resurrect', async () => {
  const P7 = '923077777777';
  await historyChat(P7, 1, OLD + 100, [
    { provider_message_id: 'UB-P7-1', remote_jid: `${P7}@s.whatsapp.net`, phone: P7, direction: 'inbound', message_type: 'text', body: 'old', message_timestamp: OLD + 100 },
  ]);
  // Simulate a pre-normalization row: stored timestamp in milliseconds.
  const db = new DatabaseSync(SQLITE_PATH);
  try {
    db.prepare('UPDATE whatsapp_messages SET message_timestamp = ? WHERE provider_message_id = ?')
      .run((OLD + 100) * 1000, 'UB-P7-1');
  } finally { db.close(); }
  await readChat(P7);
  assert.equal(await convUnread(P7), 0);
  await chatState(P7, -1); // replay with conversationTimestamp=now semantics
  assert.equal(await convUnread(P7), 0, 'legacy ms row must not defeat the -1 guard');
  await chatState(P7, 4);
  assert.equal(await convUnread(P7), 0, 'legacy ms row must not defeat the positive guard');
  await historyChat(P7, 4, Math.floor(Date.now() / 1000)); // fresh sync ts, old chat
  assert.equal(await convUnread(P7), 0, 'history fresh conversationTimestamp must not resurrect');
  await event(P7, 'UB-P7-OFFLINE-OLD', OLD + 200, 'offline'); // offline append, old
  assert.equal(await convUnread(P7), 0, 'offline append of old message must not increment');
});

test('LID merge carries the read watermark to the unified phone row', async () => {
  const LID = '28119998887776';
  const REAL = '923088888888';
  await historyChat(LID, 1, OLD + 100, [
    { provider_message_id: 'UB-LIDMERGE-1', remote_jid: `${LID}@lid`, phone: LID, direction: 'inbound', message_type: 'text', body: 'lid', message_timestamp: OLD + 100 },
  ]);
  await readChat(LID);
  assert.equal(await convUnread(LID), 0);
  // Later the sidecar resolves the LID to the real phone: merge re-keys
  // messages and deletes the LID contact — watermark must survive.
  const r = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: {
      event_type: 'message', provider_message_id: 'UB-LIDMERGE-2',
      remote_jid: `${LID}@lid`, phone: REAL, message_timestamp: OLD + 200,
      message_type: 'text', body: 'resolved', source: 'offline',
    },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const row = contactRow(REAL);
  assert.ok(Number(row.last_read_at) > 0, 'watermark carried across LID merge');
  assert.equal(Number(row.unread_count), 0, 'unified row stays read');
  await chatState(REAL, -1);
  assert.equal(Number(contactRow(REAL).unread_count), 0, 'stale -1 cannot resurrect after merge');
});

test('phone derived from PN remote_jid when phone empty; read clears it', async () => {
  const DERIVED = '923077777777';
  await event('', 'UB-DERIVED-1', future(3800), 'live', `${DERIVED}@s.whatsapp.net`);
  assert.equal(await convUnread(DERIVED), 1, 'derived PN contact badges +1');
  await readChat(DERIVED);
  assert.equal(await convUnread(DERIVED), 0);
});
