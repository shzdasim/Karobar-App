// WhatsApp full features — server layer tests (node:test).
//
// Boots the REAL server on a scratch SQLite DB (migrate + seed, which
// also exercises 2026-12-18-whatsapp-full-features.sql) and talks to a
// STUB sidecar implementing the POST /action contract
// { action, jid?, phone?, ... } -> { ok, message_id?, data? }.
// Covers: action allowlist/validation, phone->JID resolution (LID),
// local DB effects (react/edit/star/delete, chat state, block,
// disappearing, send-* outbound rows, group-create contact), inbound
// group/status events, and the q/starred/search read filters.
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
const SERVER_PORT = 3419; // unique: phase1 owns 3399/3398
const STUB_PORT = 3418;
const AGENT_KEY = 'wa-full-features-test-key-0123456789';
const TEST_RUN = `wa-full-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.KAROBAR_STORAGE_DIR = path.join(scratchDir, 'agent-storage');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.PORT = String(SERVER_PORT);
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const stub = {
  server: null,
  actionCalls: [], // parsed /action payloads, in order
  failAction: false,
};

function stubHandler(req, res) {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers['x-api-key'] !== AGENT_KEY) {
    return sendJson(401, { ok: false, message: 'Unauthorized' });
  }
  if (req.method === 'GET' && req.url === '/status') {
    return sendJson(200, {
      ok: true, status: 'connected', running: true,
      account_type: 'business',
      business_profile: { is_business: true, name: 'Test Shop', category: 'Pharmacy' },
      personal_blocked: false,
      user: { phone: '923000000001', name: 'Test Shop' },
      qr_data_url: null, pairing_code: null, last_error: null,
      outbox_pending: 0, outbox_dead: 0,
    });
  }
  if (req.method === 'POST' && req.url === '/action') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body); } catch { /* keep {} */ }
      stub.actionCalls.push(payload);
      if (stub.failAction) return sendJson(500, { ok: false, message: 'stub action failed' });
      const n = stub.actionCalls.length;
      if (payload.action === 'group-create') {
        return sendJson(200, { ok: true, data: { jid: '120363999888777@g.us' } });
      }
      if (payload.action === 'blocklist') {
        return sendJson(200, { ok: true, data: { blocked: ['923001112233@s.whatsapp.net'] } });
      }
      return sendJson(200, { ok: true, message_id: `ACT-MSG-${n}`, data: { echo: payload.action } });
    });
    return;
  }
  return sendJson(404, { ok: false, message: 'Not found' });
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
const act = (body) => api('/api/whatsapp/action', { method: 'POST', token: bearer, body });
const event = (body) => api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body });

async function waitFor(fn, { timeoutMs = 15000, label = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    try { if (await fn()) return; } catch { /* retry */ }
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
  await waitFor(async () => (await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`)).ok,
    { label: 'server version endpoint' });

  const login = await api('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, `login: ${JSON.stringify(login.json)}`);
  bearer = login.json.token;
  assert.ok(bearer);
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

const PHONE = '923001112233';

test('inbound 1:1 (LID) + group + status events are stored with flags', async () => {
  const r1 = await event({
    event_type: 'message', provider_message_id: 'IN-1',
    remote_jid: '123456789012@lid', phone: PHONE, push_name: 'Ali Customer',
    message_type: 'text', body: 'Assalamualaikum, Panadol available hai?',
    message_timestamp: 1766000000, direction: 'inbound', source: 'live',
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r1.json.duplicate, false);

  const r2 = await event({
    event_type: 'message', provider_message_id: 'GRP-1',
    remote_jid: '120363111222333@g.us', phone: '923009998887',
    push_name: 'Group Sender', chat_name: 'Suppliers Group',
    message_type: 'text', body: 'Rate list updated',
    message_timestamp: 1766000100, direction: 'inbound', source: 'live',
    forwarded: true,
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));

  const r3 = await event({
    event_type: 'message', provider_message_id: 'STATUS-1',
    remote_jid: 'status@broadcast', phone: '',
    push_name: 'Someone', message_type: 'image', body: 'New stock arrived',
    message_timestamp: 1766000200, direction: 'inbound', source: 'live',
  });
  assert.equal(r3.status, 200, JSON.stringify(r3.json));

  const conv = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(conv.status, 200, JSON.stringify(conv.json));
  const byPhone = new Map(conv.json.data.map((c) => [String(c.phone), c]));
  assert.equal(byPhone.get(PHONE)?.remote_jid, '123456789012@lid');
  const group = byPhone.get('120363111222333');
  assert.ok(group, 'group conversation listed');
  assert.equal(Number(group.is_group), 1);
  assert.equal(group.display_name, 'Suppliers Group', 'sender push_name must not name the group');
  assert.equal(group.remote_jid, '120363111222333@g.us');
  const status = byPhone.get('status');
  assert.ok(status, 'status conversation listed');
  assert.equal(Number(status.is_status), 1);
  assert.equal(Number(status.unread_count), 0, 'status never badges');

  const groupMsgs = await api('/api/whatsapp/messages?phone=120363111222333', { token: bearer });
  assert.equal(groupMsgs.json.data[0].body, 'Rate list updated');
  assert.equal(Number(groupMsgs.json.data[0].forwarded), 1);
  const statusMsgs = await api('/api/whatsapp/messages?phone=status', { token: bearer });
  assert.equal(statusMsgs.json.data[0].provider_message_id, 'STATUS-1');
});

test('action allowlist + validation reject before the agent is called', async () => {
  const before = stub.actionCalls.length;
  const bad = await act({ action: 'nuke-everything', phone: PHONE });
  assert.equal(bad.status, 422);
  assert.ok(bad.json.errors?.action, JSON.stringify(bad.json));
  const noRef = await act({ action: 'react', phone: PHONE, emoji: '👍' });
  assert.equal(noRef.status, 422);
  assert.ok(noRef.json.errors?.message_id);
  const noText = await act({ action: 'send-text', phone: PHONE });
  assert.equal(noText.status, 422);
  const unauth = await api('/api/whatsapp/action', { method: 'POST', body: { action: 'blocklist' } });
  assert.equal(unauth.status, 401);
  assert.equal(stub.actionCalls.length, before, 'agent must not be called for invalid actions');
});

test('send-text resolves phone to the stored LID jid and inserts the outbound row (quoted reply)', async () => {
  const thread = await api(`/api/whatsapp/messages?phone=${PHONE}`, { token: bearer });
  const inboundId = thread.json.data[0].id;
  const r = await act({ action: 'send-text', phone: PHONE, text: 'Ji available hai', reply_to: inboundId });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);
  assert.ok(r.json.message_id?.startsWith('ACT-MSG-'));
  assert.ok(r.json.local_id > 0);
  const sent = stub.actionCalls.at(-1);
  assert.equal(sent.jid, '123456789012@lid', 'phone resolved via stored remote_jid');
  assert.equal(sent.quoted_provider_id, 'IN-1');

  const after = await api(`/api/whatsapp/messages?phone=${PHONE}&per_page=10`, { token: bearer });
  const row = after.json.data.find((m) => m.id === r.json.local_id);
  assert.ok(row, 'outbound row stored');
  assert.equal(row.direction, 'outbound');
  assert.equal(row.body, 'Ji available hai');
  assert.equal(row.quoted_provider_id, 'IN-1');
  assert.match(row.quoted_body, /Panadol/);
  assert.equal(Number(row.starred), 0);
});

test('react / edit / star / delete-everyone apply local effects', async () => {
  let r = await act({ action: 'react', provider_message_id: 'IN-1', emoji: '👍' });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(stub.actionCalls.at(-1).jid, '123456789012@lid', 'jid resolved from target message');
  r = await act({ action: 'star', message_id: 'IN-1', starred: true });
  assert.equal(r.json.ok, true);
  let msgs = await api(`/api/whatsapp/messages?phone=${PHONE}&starred=1`, { token: bearer });
  assert.deepEqual(msgs.json.data.map((m) => m.provider_message_id), ['IN-1']);
  assert.equal(msgs.json.data[0].reaction, '👍');

  r = await act({ action: 'edit', provider_message_id: 'IN-1', text: 'Edited: Brufen available hai?' });
  assert.equal(r.json.ok, true);
  msgs = await api(`/api/whatsapp/messages?phone=${PHONE}&q=Brufen`, { token: bearer });
  assert.equal(msgs.json.data.length, 1);
  assert.ok(Number(msgs.json.data[0].edited_at) > 0);

  r = await act({ action: 'delete-everyone', provider_message_id: 'IN-1' });
  assert.equal(r.json.ok, true);
  msgs = await api(`/api/whatsapp/messages?phone=${PHONE}&q=Brufen`, { token: bearer });
  assert.ok(Number(msgs.json.data[0].deleted_at) > 0);
});

test('chat state, block and disappearing land on the contact', async () => {
  for (const body of [
    { action: 'chat-archive', phone: PHONE, archived: true },
    { action: 'chat-pin', phone: PHONE, pinned: true },
    { action: 'chat-mute', phone: PHONE, duration_seconds: 3600 },
    { action: 'block', phone: PHONE },
    { action: 'disappearing', phone: PHONE, seconds: 86400 },
  ]) {
    const r = await act(body);
    assert.equal(r.json.ok, true, `${body.action}: ${JSON.stringify(r.json)}`);
    assert.ok(r.json.local_id > 0, `${body.action} returns contact local_id`);
  }
  let conv = await api('/api/whatsapp/conversations', { token: bearer });
  let c = conv.json.data.find((x) => String(x.phone) === PHONE);
  assert.equal(Number(c.archived), 1);
  assert.ok(Number(c.pinned_at) > 0);
  assert.ok(Number(c.mute_end_time) > Math.floor(Date.now() / 1000));
  assert.equal(Number(c.blocked), 1);
  assert.equal(Number(c.disappearing_seconds), 86400);

  for (const body of [
    { action: 'chat-archive', phone: PHONE, archived: false },
    { action: 'chat-pin', phone: PHONE, pinned: false },
    { action: 'chat-mute', phone: PHONE, muted: false },
    { action: 'unblock', phone: PHONE },
  ]) {
    const r = await act(body);
    assert.equal(r.json.ok, true, body.action);
  }
  conv = await api('/api/whatsapp/conversations', { token: bearer });
  c = conv.json.data.find((x) => String(x.phone) === PHONE);
  assert.equal(Number(c.archived), 0);
  assert.equal(c.pinned_at, null);
  assert.equal(c.mute_end_time, null);
  assert.equal(Number(c.blocked), 0);
});

test('send-poll / send-location / send-contact / send-media insert typed outbound rows', async () => {
  const cases = [
    [{ action: 'send-poll', phone: PHONE, name: 'Kal shop khuli rakhen?', options: ['Ji', 'Nahi'] }, 'pollCreation', 'Kal shop khuli rakhen?'],
    [{ action: 'send-location', phone: PHONE, latitude: 31.52, longitude: 74.35, label: 'City Pharmacy' }, 'location', 'City Pharmacy'],
    [{ action: 'send-contact', phone: PHONE, display_name: 'Supplier Sahab' }, 'contact', 'Supplier Sahab'],
    [{ action: 'send-media', phone: PHONE, media_mime: 'image/jpeg', caption: 'Pack photo', view_once: true }, 'image', 'Pack photo'],
  ];
  for (const [body, type, expectedBody] of cases) {
    const r = await act(body);
    assert.equal(r.json.ok, true, `${body.action}: ${JSON.stringify(r.json)}`);
    const msgs = await api(`/api/whatsapp/messages?phone=${PHONE}&per_page=50`, { token: bearer });
    const row = msgs.json.data.find((m) => m.id === r.json.local_id);
    assert.ok(row, `${body.action} row stored`);
    assert.equal(row.message_type, type);
    assert.equal(row.body, expectedBody);
    if (body.action === 'send-media') assert.equal(Number(row.view_once), 1);
  }
});

test('group-create stores a group contact; blocklist passes data through', async () => {
  const r = await act({ action: 'group-create', subject: 'New Suppliers', participants: [PHONE] });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.data.jid, '120363999888777@g.us');
  assert.ok(r.json.local_id > 0);
  const conv = await api('/api/whatsapp/conversations', { token: bearer });
  const g = conv.json.data.find((x) => String(x.phone) === '120363999888777');
  assert.ok(g, 'new group listed even with no messages');
  assert.equal(Number(g.is_group), 1);
  assert.equal(g.display_name, 'New Suppliers');
  assert.equal(g.remote_jid, '120363999888777@g.us');

  const bl = await act({ action: 'blocklist' });
  assert.equal(bl.json.ok, true);
  assert.deepEqual(bl.json.data.blocked, ['923001112233@s.whatsapp.net']);
  assert.equal(bl.json.local_id, null);
});

test('search matches body and contact name across chats', async () => {
  const byBody = await api('/api/whatsapp/search?q=Rate%20list', { token: bearer });
  assert.equal(byBody.status, 200, JSON.stringify(byBody.json));
  assert.equal(byBody.json.data.length, 1);
  assert.equal(byBody.json.data[0].contact_name, 'Suppliers Group');
  const byName = await api('/api/whatsapp/search?q=Ali%20Customer', { token: bearer });
  assert.ok(byName.json.data.length >= 1);
  assert.ok(byName.json.data.every((m) => String(m.phone) === PHONE));
  const empty = await api('/api/whatsapp/search', { token: bearer });
  assert.equal(empty.json.total, 0);
});

test('agent failure returns ok:false and applies no local effect', async () => {
  stub.failAction = true;
  try {
    const r = await act({ action: 'send-text', phone: PHONE, text: 'must not store' });
    assert.equal(r.status, 500);
    assert.equal(r.json.ok, false);
  } finally {
    stub.failAction = false;
  }
  const msgs = await api(`/api/whatsapp/messages?phone=${PHONE}&q=must%20not%20store`, { token: bearer });
  assert.equal(msgs.json.data.length, 0);
});

test('business actions forward to the agent; greeting/away are honest 422s; status exposes account type', async () => {
  const beforeCalls = stub.actionCalls.length;
  for (const body of [
    { action: 'business-profile-get' },
    { action: 'business-profile-update', address: 'Main Bazaar' },
    { action: 'catalog-get', limit: 20 },
    { action: 'product-create', name: 'Panadol 500mg', price: 250, currency: 'PKR' },
    { action: 'product-update', product_id: 'PROD1', name: 'Panadol', price: 260 },
    { action: 'product-delete', product_id: 'PROD1' },
    { action: 'quick-reply-save', shortcut: 'price', message: 'Rs. 250' },
    { action: 'quick-reply-remove', timestamp: '1700000000' },
    { action: 'label-save', label_id: '42', name: 'VIP', color: 5 },
    { action: 'label-chat-add', phone: PHONE, label_id: '42' },
    { action: 'label-chat-remove', phone: PHONE, label_id: '42' },
    { action: 'label-message-add', phone: PHONE, target_id: 'IN-1', label_id: '42' },
    { action: 'label-message-remove', phone: PHONE, target_id: 'IN-1', label_id: '42' },
    { action: 'business-cover-photo', base64: Buffer.from('img').toString('base64') },
    { action: 'business-cover-remove', cover_photo_id: '987654' },
  ]) {
    const r = await act(body);
    assert.equal(r.status, 200, `${body.action}: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.ok, true, body.action);
    assert.equal(r.json.data.echo, body.action);
  }
  assert.equal(stub.actionCalls.length, beforeCalls + 15);

  // No auto-replies: 422 with the honest reason, agent never called.
  for (const action of ['greeting-message', 'away-message']) {
    const r = await act({ action, text: 'auto reply' });
    assert.equal(r.status, 422, action);
    assert.equal(r.json.ok, false);
    assert.match(r.json.message, /never automatically/);
  }
  assert.equal(stub.actionCalls.length, beforeCalls + 15);

  const status = await api('/api/whatsapp/status', { token: bearer });
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.account_type, 'business');
  assert.equal(status.json.business_profile.category, 'Pharmacy');
  assert.equal(status.json.personal_blocked, false);
  assert.equal(status.json.agent.account_type, 'business');
});

// Malik 2026-12-18: image status posted from Karobar showed only
// "Status update" — the UI sends kind+mime+media_base64, but the local
// row stored type text and never saved the bytes. Real JPEG bytes must
// round-trip: status-post -> feed (image + media_url) -> media route.
test('status image: posted photo is stored, fed as image, and served', async () => {
  // 1x1 red JPEG (real image bytes).
  const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAAQABADAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwEf/9k=',
    'base64');
  const r = await act({
    action: 'status-post', kind: 'image', mime: 'image/jpeg',
    media_base64: jpeg.toString('base64'), caption: 'Fresh stock',
    recipients: [PHONE],
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.ok, true);

  const feed = await api('/api/whatsapp/status-feed', { token: bearer });
  assert.equal(feed.status, 200, JSON.stringify(feed.json));
  const mine = feed.json.data.find((g) => g.mine);
  assert.ok(mine, 'My Status group present');
  const upd = mine.updates.find((u) => u.body === 'Fresh stock');
  assert.ok(upd, 'status update stored');
  assert.equal(upd.message_type, 'image');
  assert.ok(upd.media_url, 'media_url present (was null: text placeholder)');
  assert.equal(upd.media_mime, 'image/jpeg');

  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${upd.media_url}`, {
    headers: { Authorization: `Bearer ${bearer}` },
  });
  assert.equal(resp.status, 200);
  assert.match(resp.headers.get('content-type') || '', /image\/jpeg/);
  const served = Buffer.from(await resp.arrayBuffer());
  assert.deepEqual(served, jpeg, 'served bytes are the posted image');
});

test('status image: duplicate echo backfills media onto a text row', async () => {
  const now = Math.floor(Date.now() / 1000);
  const day = new Date().toISOString().slice(0, 10);
  const dir = path.join(process.env.KAROBAR_STORAGE_DIR, 'media', day);
  fs.mkdirSync(dir, { recursive: true });
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  fs.writeFileSync(path.join(dir, 'STATUS-DUP-1.jpg'), jpeg);
  const evt = (extra) => event({
    event_type: 'message', provider_message_id: 'STATUS-DUP-1',
    remote_jid: 'status@broadcast', phone: '', account_phone: '923000000001',
    direction: 'outbound', push_name: 'Test Shop',
    participant_phone: '923000000001',
    participant_jid: '923000000001@s.whatsapp.net',
    message_timestamp: now, status: 'sent', ...extra,
  });
  // First delivery: text placeholder row (the bug shape).
  assert.equal((await evt({ message_type: 'text', body: null })).status, 200);
  // Echo redelivery carrying the downloaded image.
  const dup = await evt({
    message_type: 'image', body: 'Echo caption',
    media_path: `media/${day}/STATUS-DUP-1.jpg`,
    media_mime: 'image/jpeg', media_size: jpeg.length,
  });
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);

  const feed = await api('/api/whatsapp/status-feed', { token: bearer });
  const mine = feed.json.data.find((g) => g.mine);
  const upd = mine.updates.find((u) => u.provider_message_id === 'STATUS-DUP-1');
  assert.ok(upd, 'echo status in feed');
  assert.equal(upd.message_type, 'image', 'type upgraded from text');
  assert.ok(upd.media_url, 'media backfilled');
});
