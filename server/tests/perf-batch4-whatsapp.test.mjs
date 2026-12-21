// Perf Batch 4 lane B (2026-12-20 audit M10 + Q13/M15): WhatsApp
// last-message denormalization + sidecar outbox cap/journal.
//
// Equivalence is the gate: GET /conversations (denormalized columns)
// must return byte-identical rows to the OLD 8-correlated-subquery
// query, after every mutation path that touches messages — live
// ingest, duplicate redelivery, edit, revoke, receipt, reaction-only
// chats, history sync (older + newer), LID merge, outbound record,
// chat-clear via /action. The migration backfill is checked the same
// way on a scratch in-memory DB. Outbox: dead cap + prune, journal
// crash recovery, snapshot/journal dedupe, torn-line tolerance,
// revive, enqueue-during-flush. Scratch data only.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { Outbox, OUTBOX_MAX_DEAD } from '../../scripts/whatsapp-agent-lib.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3984;
const STUB_PORT = 3985;
const AGENT_KEY = 'perf4-test-key-0123456789abcdef';

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `perf-batch4-${process.pid}-`));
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

const stub = { server: null };
function stubHandler(req, res) {
  const sendJson = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (req.headers['x-api-key'] !== AGENT_KEY) return sendJson(401, { ok: false, message: 'Unauthorized' });
  if (req.method === 'GET' && req.url === '/status') {
    return sendJson(200, { ok: true, status: 'connected', running: true, user: { phone: '923000000001', name: 'Test Shop' } });
  }
  if (req.method === 'POST' && req.url === '/action') return sendJson(200, { ok: true, message_id: 'STUB-ACTION-1' });
  if (req.method === 'POST' && req.url === '/shutdown') return sendJson(200, { ok: true, stopped: true });
  return sendJson(404, { ok: false, message: 'Not found' });
}

let server; let agent; let bearer; let pool;

async function api(pathname, { method = 'GET', token = null, key = null, body = null } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (key) headers['x-api-key'] = key;
  const resp = await fetch(`http://127.0.0.1:${SERVER_PORT}${pathname}`, {
    method, headers, body: body !== null ? JSON.stringify(body) : undefined,
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, json };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));
  ({ pool } = require('../src/db.js'));
  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
      if (r.ok) break;
    } catch { /* retry */ }
    await sleep(200);
  }
  const login = await api('/api/login', {
    method: 'POST', body: { email: 'admin@example.com', password: 'password' },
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
  try { server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => server?.close(r)); } catch { /* ignore */ }
  try { stub.server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => stub.server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// The OLD conversations query, verbatim (pre-Batch-4), as the oracle.
const OLD_CONVERSATIONS_SQL =
  'SELECT c.phone, c.display_name, c.profile_photo_path, c.unread_count, c.archived, c.pinned_at, c.mute_end_time, c.blocked, c.is_group, c.is_status, c.remote_jid, c.disappearing_seconds, ' +
  "(SELECT m.body FROM whatsapp_messages m WHERE m.phone = c.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_body, " +
  "(SELECT m.message_type FROM whatsapp_messages m WHERE m.phone = c.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_message_type, " +
  "(SELECT m.direction FROM whatsapp_messages m WHERE m.phone = c.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_direction, " +
  "(SELECT m.status FROM whatsapp_messages m WHERE m.phone = c.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_status, " +
  "(SELECT m.message_timestamp FROM whatsapp_messages m WHERE m.phone = c.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_message_timestamp, " +
  "(SELECT m.id FROM whatsapp_messages m WHERE m.phone = c.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_message_id, " +
  "(SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = c.phone AND m.message_type <> 'reaction') AS message_count, " +
  "(SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = c.phone AND m.direction = 'inbound') AS inbound_count " +
  'FROM whatsapp_contacts c ' +
  'WHERE (EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.phone = c.phone) OR c.is_group = 1 OR c.is_status = 1) ' +
  'ORDER BY (c.pinned_at IS NOT NULL) DESC, c.pinned_at DESC, c.archived ASC, last_message_timestamp DESC, c.phone ASC LIMIT 500';

async function assertConversationsEquivalent(label) {
  const r = await api('/api/whatsapp/conversations', { token: bearer });
  assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
  const [oldRows] = await pool.query(OLD_CONVERSATIONS_SQL);
  const strip = (rows) => rows.map(({ photo_url, ...rest }) => rest);
  assert.deepEqual(
    JSON.parse(JSON.stringify(strip(r.json.data))),
    JSON.parse(JSON.stringify(oldRows)),
    `${label}: denormalized conversations must equal old-query rows`,
  );
  return r.json.data;
}

const event = (body) => api('/api/whatsapp/agent/events', { method: 'POST', key: AGENT_KEY, body });
const msg = (id, phone, ts, extra = {}) => ({
  event_type: 'message', provider_message_id: id,
  remote_jid: `${phone}@s.whatsapp.net`, phone,
  direction: 'inbound', message_type: 'text', body: `body ${id}`,
  message_timestamp: ts, source: 'live', ...extra,
});

// NOTE: heal test first — ensureLastMessageColumns heals once per
// process, so direct-SQL drift must be seeded before any other
// WhatsApp route touches it.
test('boot heal: contact/messages written behind the denorm copy are repaired', async () => {
  const P = '923009990001';
  await pool.query(
    'INSERT INTO whatsapp_contacts (shop_id, phone, display_name) VALUES (1, ?, ?)', [P, 'Heal Me']);
  await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, 'HEAL-1', ?, ?, 'inbound', 'text', 'healed preview', 1700001000, 'received', 'live')",
    [`${P}@s.whatsapp.net`, P]);
  const data = await assertConversationsEquivalent('heal');
  const row = data.find((c) => c.phone === P);
  assert.ok(row, 'healed contact lists');
  assert.equal(row.last_body, 'healed preview');
  assert.equal(Number(row.message_count), 1);
});

test('live ingest + duplicate + reaction-only chat stay equivalent', async () => {
  const A = '923001110001'; const R = '923001110002';
  assert.equal((await event(msg('P4-A1', A, 1700002000, { push_name: 'Ayesha' }))).status, 200);
  assert.equal((await event(msg('P4-A2', A, 1700002100, { direction: 'outbound', body: 'yes in stock' }))).status, 200);
  // Duplicate redelivery: counts must not double.
  const dup = await event(msg('P4-A1', A, 1700002000));
  assert.equal(dup.json.duplicate, true);
  // Reaction-only chat: lists (old EXISTS rule), null last_*, inbound_count includes it.
  assert.equal((await event(msg('P4-R1', R, 1700002200, { message_type: 'reaction', body: '👍' }))).status, 200);
  // Reaction on top of a text chat must not become the preview.
  assert.equal((await event(msg('P4-A3', A, 1700002300, { message_type: 'reaction', body: '❤️' }))).status, 200);
  const data = await assertConversationsEquivalent('ingest');
  const a = data.find((c) => c.phone === A);
  assert.equal(a.last_body, 'yes in stock');
  assert.equal(Number(a.message_count), 2);
  assert.equal(Number(a.inbound_count), 2); // A1 + reaction A3
  const r = data.find((c) => c.phone === R);
  assert.ok(r, 'reaction-only chat lists');
  assert.equal(r.last_body, null);
  assert.equal(Number(r.message_count), 0);
  assert.equal(Number(r.inbound_count), 1);
});

test('edit, revoke and receipt update the denormalized preview', async () => {
  const A = '923001110001';
  // Edit the current last message (P4-A2 outbound).
  let r = await event({
    event_type: 'edit', provider_message_id: 'P4-A2', remote_jid: `${A}@s.whatsapp.net`,
    phone: A, body: 'yes, 2 strips left', message_timestamp: 1700002400,
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  let data = await assertConversationsEquivalent('edit');
  assert.equal(data.find((c) => c.phone === A).last_body, 'yes, 2 strips left');
  // Receipt moves last_status sent -> delivered -> read.
  r = await event({
    event_type: 'receipt', provider_message_id: 'P4-A2', remote_jid: `${A}@s.whatsapp.net`,
    phone: A, status: 'read', message_timestamp: 1700002500,
  });
  assert.equal(r.status, 200);
  data = await assertConversationsEquivalent('receipt');
  assert.equal(data.find((c) => c.phone === A).last_status, 'read');
  // Revoke (deleted_at) — old query still counts the row as last.
  r = await event({
    event_type: 'revoke', provider_message_id: 'P4-A2', remote_jid: `${A}@s.whatsapp.net`,
    phone: A, message_timestamp: 1700002600,
  });
  assert.equal(r.status, 200);
  data = await assertConversationsEquivalent('revoke');
  assert.equal(data.find((c) => c.phone === A).last_body, 'yes, 2 strips left');
});

test('history sync: older batch grows counts only, newer batch moves preview', async () => {
  const A = '923001110001';
  const sync = (messages) => api('/api/whatsapp/agent/history-sync', {
    method: 'POST', key: AGENT_KEY,
    body: {
      account_phone: '923000000001', sync_type: 3, progress: 100, is_latest: true,
      chats: [{ phone: A, name: 'Ayesha', unread_count: 0, conversation_timestamp: 1700003000 }],
      contacts: [{ phone: A, display_name: 'Ayesha' }],
      messages,
    },
  });
  let r = await sync([
    { provider_message_id: 'P4-H1', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'inbound', message_type: 'text', body: 'old history', message_timestamp: 1699990000 },
    { provider_message_id: 'P4-H2', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'outbound', message_type: 'text', body: 'older reply', message_timestamp: 1699991000 },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  let data = await assertConversationsEquivalent('history older');
  assert.equal(data.find((c) => c.phone === A).last_body, 'yes, 2 strips left');
  r = await sync([
    { provider_message_id: 'P4-H3', remote_jid: `${A}@s.whatsapp.net`, phone: A, direction: 'inbound', message_type: 'image', body: null, message_timestamp: 1700003000 },
  ]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  data = await assertConversationsEquivalent('history newer');
  const a = data.find((c) => c.phone === A);
  assert.equal(a.last_message_type, 'image');
  assert.equal(a.last_body, null);
});

test('LID merge re-keys messages and refreshes the unified contact', async () => {
  const LID = '28110661619799'; const P = '923001110003';
  // Message stored under bare LID digits first (old sidecar behaviour).
  assert.equal((await event({
    event_type: 'message', provider_message_id: 'P4-L1', remote_jid: `${LID}@lid`,
    phone: LID, direction: 'inbound', message_type: 'text', body: 'lid hello',
    message_timestamp: 1700004000, source: 'live',
  })).status, 200);
  // Then resolved to the real phone: merge + new message.
  assert.equal((await event({
    event_type: 'message', provider_message_id: 'P4-L2', remote_jid: `${LID}@lid`,
    phone: P, direction: 'inbound', message_type: 'text', body: 'real phone hello',
    message_timestamp: 1700004100, source: 'live',
  })).status, 200);
  const data = await assertConversationsEquivalent('lid merge');
  assert.ok(!data.find((c) => c.phone === LID), 'phantom LID chat gone');
  const p = data.find((c) => c.phone === P);
  assert.equal(p.last_body, 'real phone hello');
  assert.equal(Number(p.message_count), 2);
});

test('outbound record (send path) and group chat stay equivalent', async () => {
  const P = '923001110004';
  const id = await agent.recordOutboundMessage({
    phone: P, remoteJid: `${P}@s.whatsapp.net`, body: 'your order is ready',
    messageType: 'text', providerMessageId: 'P4-OUT-1', status: 'sent',
  });
  assert.ok(id);
  // Group message: contact keyed by group digits, is_group listing.
  const G = '120363111111222';
  assert.equal((await event({
    event_type: 'message', provider_message_id: 'P4-G1', remote_jid: `${G}@g.us`,
    phone: G, direction: 'inbound', message_type: 'text', body: 'group hello',
    message_timestamp: 1700005000, source: 'live', chat_name: 'Test Group',
  })).status, 200);
  const data = await assertConversationsEquivalent('outbound+group');
  assert.equal(data.find((c) => c.phone === P).last_body, 'your order is ready');
  assert.equal(data.find((c) => c.phone === G).last_body, 'group hello');
});

test('chat-clear via /action zeroes preview and counts', async () => {
  const P = '923001110004';
  const r = await api('/api/whatsapp/action', {
    method: 'POST', token: bearer, body: { action: 'chat-clear', phone: P },
  });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const data = await assertConversationsEquivalent('chat-clear');
  assert.ok(!data.find((c) => c.phone === P), 'cleared 1:1 chat no longer lists');
});

test('migration backfill equals old query on synthetic data', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE whatsapp_contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, shop_id INTEGER NOT NULL DEFAULT 1,
      phone VARCHAR(32) NOT NULL, display_name VARCHAR(255), profile_photo_path VARCHAR(255),
      unread_count INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER,
      mute_end_time INTEGER, blocked INTEGER NOT NULL DEFAULT 0, is_group INTEGER NOT NULL DEFAULT 0,
      is_status INTEGER NOT NULL DEFAULT 0, remote_jid VARCHAR(128), disappearing_seconds INTEGER);
    CREATE TABLE whatsapp_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, shop_id INTEGER NOT NULL DEFAULT 1,
      provider_message_id VARCHAR(128), remote_jid VARCHAR(128) NOT NULL, phone VARCHAR(32) NOT NULL DEFAULT '',
      direction VARCHAR(16) NOT NULL DEFAULT 'inbound', message_type VARCHAR(32) NOT NULL DEFAULT 'text',
      body TEXT, message_timestamp INTEGER NOT NULL DEFAULT 0, status VARCHAR(32) NOT NULL DEFAULT 'received');
    CREATE INDEX whatsapp_messages_phone_ts_idx ON whatsapp_messages (phone, message_timestamp);`);
  const insC = db.prepare('INSERT INTO whatsapp_contacts (phone, display_name, pinned_at, archived, is_group) VALUES (?,?,?,?,?)');
  const insM = db.prepare('INSERT INTO whatsapp_messages (provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status) VALUES (?,?,?,?,?,?,?,?)');
  // 300 contacts: mixed pinned/archived/group, some message-less, some reaction-only.
  for (let i = 0; i < 300; i++) {
    const phone = `923002${String(100000 + i)}`;
    insC.run(phone, `C${i}`, i % 50 === 0 ? 1700000000 + i : null, i % 40 === 0 ? 1 : 0, i % 60 === 0 ? 1 : 0);
    if (i % 10 === 9) continue; // no messages
    const n = (i % 7) + 1;
    for (let j = 0; j < n; j++) {
      insM.run(`M${i}-${j}`, `${phone}@s.whatsapp.net`, phone,
        j % 2 ? 'outbound' : 'inbound',
        i % 10 === 8 ? 'reaction' : 'text',
        `body ${i} ${j}`, 1700000000 + i * 100 + j, j % 2 ? 'sent' : 'received');
    }
  }
  const mig = fs.readFileSync(
    path.join(REPO_ROOT, 'server/migrations-sqlite/2026-12-21-whatsapp-last-message-denorm.sql'), 'utf8');
  db.exec(mig);
  // Re-running the backfill half is a pure recompute (idempotent).
  const oldRows = db.prepare(OLD_CONVERSATIONS_SQL).all();
  const newRows = db.prepare(
    'SELECT c.phone, c.display_name, c.profile_photo_path, c.unread_count, c.archived, c.pinned_at, c.mute_end_time, c.blocked, c.is_group, c.is_status, c.remote_jid, c.disappearing_seconds, ' +
    'c.last_body, c.last_message_type, c.last_direction, c.last_status, c.last_message_timestamp, c.last_message_id, c.message_count, c.inbound_count ' +
    'FROM whatsapp_contacts c WHERE (c.has_messages = 1 OR c.is_group = 1 OR c.is_status = 1) ' +
    'ORDER BY (c.pinned_at IS NOT NULL) DESC, c.pinned_at DESC, c.archived ASC, c.last_message_timestamp DESC, c.phone ASC LIMIT 500').all();
  assert.deepEqual(
    JSON.parse(JSON.stringify(newRows)), JSON.parse(JSON.stringify(oldRows)),
    'backfilled denorm rows must equal old-query rows');
  db.close();
});

// --- Outbox (Q13/M15) -------------------------------------------------------
function tmpOutbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf4-outbox-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'outbox.json');
}
const ev = (id) => ({ event_type: 'message', provider_message_id: id, body: `b ${id}` });

test('outbox: legacy dead array is capped on load, split to sidecar, pruned count kept', (t) => {
  const file = tmpOutbox(t);
  const dead = Array.from({ length: 500 }, (_, i) => ({
    id: `DEAD-${i}`, event: ev(`DEAD-${i}`), attempts: 10, next_retry_at: 0,
    last_error: 'http_422', enqueued_at: new Date().toISOString(), dead_at: new Date().toISOString(),
  }));
  fs.writeFileSync(file, JSON.stringify({ items: [], dead }, null, 2));
  const box = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  assert.equal(box.deadCount, OUTBOX_MAX_DEAD);
  assert.equal(box.deadPrunedTotal, 500 - OUTBOX_MAX_DEAD);
  assert.equal(box.dead[0].id, `DEAD-${500 - OUTBOX_MAX_DEAD}`, 'most recent dead kept');
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(snapshot.dead, undefined, 'snapshot no longer carries dead');
  const sidecar = JSON.parse(fs.readFileSync(file.replace(/\.json$/, '-dead.json'), 'utf8'));
  assert.equal(sidecar.dead.length, OUTBOX_MAX_DEAD);
  // Reload: stable, no double-prune.
  const again = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  assert.equal(again.deadCount, OUTBOX_MAX_DEAD);
  assert.equal(again.deadPrunedTotal, 0);
});

test('outbox: enqueue journal survives reload; snapshot+journal dedupe by uid', async (t) => {
  const file = tmpOutbox(t);
  const box = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  box.enqueue(ev('J1'));
  box.enqueue(ev('J2'));
  const journalBeforeSave = fs.readFileSync(`${file}.journal`, 'utf8');
  // Crash recovery: fresh instance replays the journal.
  const reloaded = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  assert.equal(reloaded.pendingCount, 2);
  // Compact, then simulate crash between snapshot and journal truncate
  // by restoring the pre-save journal: uids dedupe, no double delivery.
  box.save();
  fs.writeFileSync(`${file}.journal`, journalBeforeSave);
  const afterCrash = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  assert.equal(afterCrash.pendingCount, 2);
  // Torn final journal line is skipped, earlier lines still replay.
  fs.appendFileSync(`${file}.journal`, '{"op":"enqueue","item":{"uid":"torn');
  const torn = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  assert.equal(torn.pendingCount, 2);
});

test('outbox: flush dead-letters are capped; revive restores only kept dead', async (t) => {
  const file = tmpOutbox(t);
  const box = new Outbox({
    filePath: file, maxDead: 5,
    postEvent: async () => ({ ok: false, status: 422, error: 'bad payload' }),
  });
  for (let i = 0; i < 12; i++) box.enqueue(ev(`F${i}`));
  const r = await box.flush();
  assert.equal(r.dead, 12);
  assert.equal(box.deadCount, 5);
  assert.equal(box.deadPrunedTotal, 7);
  assert.equal(box.pendingCount, 0);
  const reloaded = new Outbox({ filePath: file, maxDead: 5, postEvent: async () => ({ ok: true }) });
  assert.equal(reloaded.deadCount, 5, 'capped dead survives reload');
  assert.equal(reloaded.reviveDead(), 5);
  assert.equal(reloaded.pendingCount, 5);
  assert.equal(reloaded.deadCount, 0);
});

test('outbox: items enqueued during flush survive and deliver next flush, in order', async (t) => {
  const file = tmpOutbox(t);
  const delivered = [];
  let box;
  box = new Outbox({
    filePath: file,
    postEvent: async (e) => {
      delivered.push(e.provider_message_id);
      if (e.provider_message_id === 'D1') box.enqueue(ev('D3'));
      return { ok: true };
    },
  });
  box.enqueue(ev('D1'));
  box.enqueue(ev('D2'));
  const r1 = await box.flush();
  assert.equal(r1.delivered, 2);
  assert.equal(box.pendingCount, 1, 'mid-flush enqueue not lost, not double-delivered');
  const r2 = await box.flush();
  assert.equal(r2.delivered, 1);
  assert.deepEqual(delivered, ['D1', 'D2', 'D3']);
  const reloaded = new Outbox({ filePath: file, postEvent: async () => ({ ok: true }) });
  assert.equal(reloaded.pendingCount, 0);
});
