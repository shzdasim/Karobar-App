// WhatsApp Product Inquiry Automation — queue + route tests (Phase 2.1 Phase A).
//
// Boots the REAL server on a scratch SQLite DB (migrate + seed, stub
// sidecar) and exercises the durable queue directly plus the route
// integration: the /agent/events enqueue hook, staff-takeover on /send,
// the automation state / pause endpoints, and the automated flags on
// GET /messages. No real WhatsApp account is needed anywhere. TEST data
// only; the automation worker the server starts on boot is stopped in
// before() so timing is fully controlled here.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SERVER_PORT = 3497;
const STUB_PORT = 3496;
const AGENT_KEY = 'wa-auto-queue-test-key-0123456789abcdef';
const TEST_RUN = `wa-auto-queue-${process.pid}`;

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

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');

const A = '923003333333';
const B = '923004444444';
const C = '923005555555';
const D = '923006666666';
const E = '923007777777';

// Same Phase A DDL as Worker A's migration (self-sufficient scratch setup;
// IF NOT EXISTS + duplicate-column tolerance make re-runs safe).
const AUTOMATION_DDL = [
  `CREATE TABLE IF NOT EXISTS whatsapp_automation_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    shop_id INTEGER NOT NULL DEFAULT 1,
    provider_message_id VARCHAR(128) NOT NULL,
    phone VARCHAR(32) NOT NULL,
    message_id INTEGER NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at DATETIME NULL,
    lease_token VARCHAR(64) NULL,
    claimed_at DATETIME NULL,
    worker_id VARCHAR(64) NULL,
    error TEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_automation_queue_shop_provider_unique ON whatsapp_automation_queue (shop_id, provider_message_id)',
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_queue_status_next_idx ON whatsapp_automation_queue (status, next_attempt_at)',
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_queue_phone_idx ON whatsapp_automation_queue (phone)',
  `CREATE TABLE IF NOT EXISTS whatsapp_automation_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    shop_id INTEGER NOT NULL DEFAULT 1,
    provider_message_id VARCHAR(128) NULL,
    phone VARCHAR(32) NOT NULL,
    incoming_message_id INTEGER NULL,
    intent VARCHAR(32) NULL,
    normalized_inquiry TEXT NULL,
    matching_method VARCHAR(32) NULL,
    candidate_product_ids TEXT NULL,
    selected_product_id INTEGER NULL,
    match_decision VARCHAR(32) NULL,
    available_units INTEGER NULL,
    available_packs INTEGER NULL,
    requested_quantity INTEGER NULL,
    requested_packs INTEGER NULL,
    pack_size INTEGER NULL,
    retail_unit_price DECIMAL(10,2) NULL,
    retail_pack_price DECIMAL(10,2) NULL,
    price_source VARCHAR(32) NULL,
    automation_enabled INTEGER NOT NULL DEFAULT 0,
    conversation_paused INTEGER NOT NULL DEFAULT 0,
    decision VARCHAR(32) NOT NULL,
    queue_job_id INTEGER NULL,
    outgoing_message_id INTEGER NULL,
    processing_ms INTEGER NULL,
    error_code VARCHAR(64) NULL,
    error_message TEXT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_log_phone_idx ON whatsapp_automation_log (phone)',
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_log_provider_idx ON whatsapp_automation_log (provider_message_id)',
  'CREATE INDEX IF NOT EXISTS whatsapp_automation_log_created_idx ON whatsapp_automation_log (created_at)',
  'ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused_at DATETIME NULL',
  'ALTER TABLE settings ADD COLUMN whatsapp_automation_enabled INTEGER NOT NULL DEFAULT 0',
];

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
  if (req.method === 'POST' && req.url === '/send-text') {
    return sendJson(200, { ok: true, message_id: 'stub-out-1', recipient: '923003333333@s.whatsapp.net' });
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

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function queueRows(where = '', params = []) {
  return q(`SELECT * FROM whatsapp_automation_queue ${where}`, params);
}

// Claim ONE specific job (same atomic conditional UPDATE as claimNext,
// but by provider id — keeps unit tests independent of global FIFO order).
async function claimSpecific(providerMessageId, workerId = 'test-worker') {
  const lease = `${workerId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const [res] = await pool.query(
    "UPDATE whatsapp_automation_queue SET status = 'processing', lease_token = ?, claimed_at = NOW(), attempts = attempts + 1, updated_at = NOW() WHERE provider_message_id = ? AND status = 'pending'",
    [lease, providerMessageId],
  );
  if (Number(res?.affectedRows || 0) !== 1) return null;
  const rows = await queueRows('WHERE provider_message_id = ?', [providerMessageId]);
  return rows[0] || null;
}

// Complete every pending job (used before FIFO / worker-loop tests so the
// global claim order is exactly the jobs those tests enqueue).
async function drainPending() {
  for (;;) {
    const job = await queue.claimNext(pool, 'drain-worker');
    if (!job) return;
    await queue.completeJob(pool, job.id);
  }
}

function inboundEvent({ id, phone, body, ts = 1796000000, remoteJid = null, messageType = 'text' }) {
  return {
    event_type: 'message',
    provider_message_id: id,
    remote_jid: remoteJid || `${phone}@s.whatsapp.net`,
    phone,
    message_timestamp: ts,
    message_type: messageType,
    body,
    push_name: 'Test Customer',
  };
}

before(async () => {
  const env = { ...process.env };
  execFileSync('node', ['server/src/migrate.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  execFileSync('node', ['server/src/seed.js'], { cwd: REPO_ROOT, env, stdio: 'pipe' });
  for (const stmt of AUTOMATION_DDL) {
    try {
      await pool.query(stmt);
    } catch (e) {
      if (!/duplicate column/i.test(String(e?.message || ''))) throw e;
    }
  }

  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));

  const mod = await import('../src/index.js');
  server = mod.default?.server || mod.server;
  agent = (await import('../src/services/whatsappAgent.js')).default;
  await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${SERVER_PORT}/api/system/version`);
    return r.ok;
  }, { label: 'server version endpoint' });

  // Freeze the automation worker the server started on boot: route tests
  // must observe pending jobs instead of racing the 2 s tick.
  queue.stopAutomationWorker();

  const login = await api('/api/login', {
    method: 'POST',
    body: { email: 'admin@example.com', password: 'password' },
  });
  assert.equal(login.status, 200, `login must succeed, got ${login.status}: ${JSON.stringify(login.json)}`);
  bearer = login.json.token;
  assert.ok(bearer, 'login must return a bearer token');
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* ignore */ }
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

// ---------------------------------------------------------------------------
// Queue unit tests
// ---------------------------------------------------------------------------

test('enqueue: a persisted inbound gets one pending job', async () => {
  const { duplicate, job } = await queue.enqueue(pool, { providerMessageId: 'Q-ENQ-1', phone: A, messageId: 123 });
  assert.equal(duplicate, false);
  assert.equal(job.status, 'pending');
  assert.equal(job.phone, A);
  assert.equal(Number(job.message_id), 123);
});

test('enqueue: duplicate provider_message_id is a no-op (same row, still one)', async () => {
  const first = await queue.enqueue(pool, { providerMessageId: 'Q-DUP-1', phone: A, messageId: 1 });
  const second = await queue.enqueue(pool, { providerMessageId: 'Q-DUP-1', phone: A, messageId: 1 });
  assert.equal(second.duplicate, true);
  assert.equal(Number(second.job.id), Number(first.job.id));
  const rows = await queueRows('WHERE provider_message_id = ?', ['Q-DUP-1']);
  assert.equal(rows.length, 1);
});

test('claim: two workers racing claimNext get exactly one job between them', async () => {
  await queue.enqueue(pool, { providerMessageId: 'Q-RACE-1', phone: A });
  const [w1, w2] = await Promise.all([
    claimSpecific('Q-RACE-1', 'race-worker-1'),
    claimSpecific('Q-RACE-1', 'race-worker-2'),
  ]);
  const got = [w1, w2].filter(Boolean);
  assert.equal(got.length, 1, 'only one worker may win the claim');
  assert.equal(got[0].provider_message_id, 'Q-RACE-1');
  assert.equal(got[0].status, 'processing');
  assert.ok(got[0].lease_token);
  assert.equal(Number(got[0].attempts), 1);
});

test('claim: oldest pending job is claimed first (FIFO)', async () => {
  await drainPending();
  await queue.enqueue(pool, { providerMessageId: 'Q-FIFO-1', phone: A });
  await queue.enqueue(pool, { providerMessageId: 'Q-FIFO-2', phone: A });
  const first = await queue.claimNext(pool, 'fifo-worker');
  assert.equal(first.provider_message_id, 'Q-FIFO-1');
  const second = await queue.claimNext(pool, 'fifo-worker');
  assert.equal(second.provider_message_id, 'Q-FIFO-2');
});

test('crash recovery: a job stuck processing with an old lease returns to pending', async () => {
  const { job } = await queue.enqueue(pool, { providerMessageId: 'Q-CRASH-1', phone: A });
  const claimed = await claimSpecific('Q-CRASH-1', 'crash-worker');
  assert.equal(claimed.provider_message_id, 'Q-CRASH-1');
  // Simulate a crash 2 hours ago (lease timeout is 60 s).
  await pool.query(
    "UPDATE whatsapp_automation_queue SET claimed_at = datetime('now', '-2 hours') WHERE id = ?",
    [job.id],
  );
  const recovered = await queue.recoverStaleLeases(pool, 60000);
  assert.equal(recovered, 1);
  const rows = await queueRows('WHERE id = ?', [job.id]);
  assert.equal(rows[0].status, 'pending');
  assert.equal(rows[0].lease_token, null);
  assert.equal(Number(rows[0].attempts), 1, 'crash still counts as an attempt');
  // And it is claimable again.
  const again = await claimSpecific('Q-CRASH-1', 'crash-worker-2');
  assert.equal(again.provider_message_id, 'Q-CRASH-1');
});

test('crash recovery: a fresh lease is NOT recovered', async () => {
  await queue.enqueue(pool, { providerMessageId: 'Q-FRESH-1', phone: A });
  const claimed = await claimSpecific('Q-FRESH-1', 'fresh-worker');
  assert.equal(claimed.provider_message_id, 'Q-FRESH-1');
  const recovered = await queue.recoverStaleLeases(pool, 60000);
  assert.equal(recovered, 0);
  const rows = await queueRows('WHERE provider_message_id = ?', ['Q-FRESH-1']);
  assert.equal(rows[0].status, 'processing');
});

test('completed job is never reprocessed', async () => {
  const { job } = await queue.enqueue(pool, { providerMessageId: 'Q-DONE-1', phone: B });
  const claimed = await claimSpecific('Q-DONE-1', 'done-worker');
  assert.equal(claimed.provider_message_id, 'Q-DONE-1');
  await queue.completeJob(pool, job.id);
  const again = await claimSpecific('Q-DONE-1', 'done-worker');
  assert.equal(again, null, 'a completed job must not be claimable again');
  const rows = await queueRows('WHERE id = ?', [job.id]);
  assert.equal(rows[0].status, 'completed');
});

test('cancelPendingForPhone cancels pending + processing, leaves completed alone', async () => {
  const p1 = await queue.enqueue(pool, { providerMessageId: 'Q-CXL-1', phone: C });
  const p2 = await queue.enqueue(pool, { providerMessageId: 'Q-CXL-2', phone: C });
  const done = await queue.enqueue(pool, { providerMessageId: 'Q-CXL-3', phone: C });
  // Q-CXL-1 processing (direct status set — no global claim order involved).
  await pool.query("UPDATE whatsapp_automation_queue SET status = 'processing' WHERE id = ?", [p1.job.id]);
  await queue.completeJob(pool, done.job.id); // Q-CXL-3 completed directly
  const cancelled = await queue.cancelPendingForPhone(pool, C);
  assert.equal(cancelled, 2);
  const rows = await queueRows('WHERE phone = ? ORDER BY provider_message_id ASC', [C]);
  assert.deepEqual(rows.map((r) => [r.provider_message_id, r.status]), [
    ['Q-CXL-1', 'cancelled'],
    ['Q-CXL-2', 'cancelled'],
    ['Q-CXL-3', 'completed'],
  ]);
});

test('failJob: one retry with a backoff, then terminally failed', async () => {
  const { job } = await queue.enqueue(pool, { providerMessageId: 'Q-RETRY-1', phone: A });
  await claimSpecific('Q-RETRY-1', 'retry-worker'); // attempts = 1
  const first = await queue.failJob(pool, job.id, { error: 'not_connected', retryable: true, backoffMs: 30000 });
  assert.equal(first.retried, true);
  let rows = await queueRows('WHERE id = ?', [job.id]);
  assert.equal(rows[0].status, 'pending');
  assert.ok(rows[0].next_attempt_at);
  // Due now: claim again (attempts = 2), fail again -> terminal.
  await pool.query('UPDATE whatsapp_automation_queue SET next_attempt_at = NULL WHERE id = ?', [job.id]);
  const claimed = await claimSpecific('Q-RETRY-1', 'retry-worker');
  assert.equal(claimed.provider_message_id, 'Q-RETRY-1');
  const second = await queue.failJob(pool, job.id, { error: 'not_connected', retryable: true, backoffMs: 30000 });
  assert.equal(second.retried, false);
  rows = await queueRows('WHERE id = ?', [job.id]);
  assert.equal(rows[0].status, 'failed');
});

test('worker loop: sequential single-flight processing, one job per tick', async () => {
  const processed = [];
  let concurrent = 0;
  let maxConcurrent = 0;
  const processFn = async (p, job) => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    processed.push(job.provider_message_id);
    await new Promise((r) => setTimeout(r, 300));
    await queue.completeJob(p, job.id);
    concurrent -= 1;
    return { ok: true };
  };
  await drainPending();
  await queue.enqueue(pool, { providerMessageId: 'Q-LOOP-1', phone: A });
  await queue.enqueue(pool, { providerMessageId: 'Q-LOOP-2', phone: A });
  const started = queue.startAutomationWorker(pool, { intervalMs: 200, processFn, workerId: 'loop-test-worker' });
  assert.equal(started.ok, true);
  try {
    await waitFor(() => processed.length === 2, { timeoutMs: 10000, label: 'both loop jobs processed' });
  } finally {
    queue.stopAutomationWorker();
  }
  assert.deepEqual(processed, ['Q-LOOP-1', 'Q-LOOP-2']);
  assert.equal(maxConcurrent, 1, 'jobs must process strictly one at a time');
  assert.equal(queue.isAutomationWorkerRunning(), false);
});

// ---------------------------------------------------------------------------
// Route integration tests
// ---------------------------------------------------------------------------

test('route: /agent/events enqueues a live inbound text (and only once)', async () => {
  const res = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: inboundEvent({ id: 'Q-EVT-1', phone: D, body: 'Do you have Panadol?' }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.stored, true);
  const rows = await queueRows('WHERE provider_message_id = ?', ['Q-EVT-1']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'pending');
  assert.equal(Number(rows[0].message_id), Number(res.json.id));
  // Duplicate delivery: stored:false, still exactly one queue job.
  const dup = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: inboundEvent({ id: 'Q-EVT-1', phone: D, body: 'Do you have Panadol?' }),
  });
  assert.equal(dup.json.duplicate, true);
  const rows2 = await queueRows('WHERE provider_message_id = ?', ['Q-EVT-1']);
  assert.equal(rows2.length, 1);
});

test('route: /agent/events does NOT enqueue group, non-text, or history rows', async () => {
  const group = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: inboundEvent({ id: 'Q-EVT-GRP', phone: D, body: 'Do you have Panadol?', remoteJid: '120363999999999@g.us' }),
  });
  assert.equal(group.json.stored, true);
  assert.equal((await queueRows('WHERE provider_message_id = ?', ['Q-EVT-GRP'])).length, 0);

  const image = await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: inboundEvent({ id: 'Q-EVT-IMG', phone: D, body: null, messageType: 'image' }),
  });
  assert.equal(image.json.stored, true);
  assert.equal((await queueRows('WHERE provider_message_id = ?', ['Q-EVT-IMG'])).length, 0);

  // History-sync batch: rows land with source='history' and no queue jobs.
  const sync = await api('/api/whatsapp/agent/history-sync', {
    method: 'POST', key: AGENT_KEY,
    body: {
      account_phone: '923000000001',
      chats: [{ phone: D, name: 'Hist', unread_count: 0, conversation_timestamp: 1796000000 }],
      contacts: [{ phone: D, display_name: 'Hist' }],
      messages: [{
        provider_message_id: 'Q-HIST-1', remote_jid: `${D}@s.whatsapp.net`, phone: D,
        direction: 'inbound', message_type: 'text', body: 'Do you have Panadol?', message_timestamp: 1795999000,
      }],
      sync_type: 1, progress: 100, is_latest: true,
    },
  });
  assert.equal(sync.status, 200);
  assert.equal((await queueRows('WHERE provider_message_id = ?', ['Q-HIST-1'])).length, 0);
  const stored = await q("SELECT source FROM whatsapp_messages WHERE provider_message_id = ?", ['Q-HIST-1']);
  assert.equal(stored[0].source, 'history');
});

test('route: GET /automation/state reads the flag fresh', async () => {
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = 0 WHERE id = 1');
  let res = await api('/api/whatsapp/automation/state', { token: bearer });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true, enabled: false });
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = 1 WHERE id = 1');
  res = await api('/api/whatsapp/automation/state', { token: bearer });
  assert.deepEqual(res.json, { ok: true, enabled: true });
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = 0 WHERE id = 1');
});

test('route: pause endpoint pauses the conversation and cancels pending jobs', async () => {
  // Give C a real message first, so it lists in /conversations.
  await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: inboundEvent({ id: 'Q-PAUSE-EVT', phone: C, body: 'Do you have Panadol?' }),
  });
  await queue.enqueue(pool, { providerMessageId: 'Q-PAUSE-1', phone: C, messageId: null });
  const res = await api(`/api/whatsapp/conversations/${C}/automation-pause`, {
    method: 'POST', token: bearer, body: { paused: true },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json, { ok: true, phone: C, automation_paused: true });
  const jobs = await queueRows('WHERE provider_message_id = ?', ['Q-PAUSE-1']);
  assert.equal(jobs[0].status, 'cancelled');
  const contacts = await q('SELECT automation_paused FROM whatsapp_contacts WHERE phone = ?', [C]);
  assert.equal(Number(contacts[0].automation_paused), 1);
  // Conversations list carries the flag.
  const convs = await api('/api/whatsapp/conversations', { token: bearer });
  const mine = (convs.json.data || []).find((c) => c.phone === C);
  assert.ok(mine, 'paused contact must still list in conversations once it has messages');
  assert.equal(Number(mine.automation_paused), 1);
  // Resume is explicit.
  const resumed = await api(`/api/whatsapp/conversations/${C}/automation-pause`, {
    method: 'POST', token: bearer, body: { paused: false },
  });
  assert.deepEqual(resumed.json, { ok: true, phone: C, automation_paused: false });
});

test('route: staff /send pauses the contact and cancels its pending jobs', async () => {
  // Give A a real message first, so the contact row exists for the pause.
  await api('/api/whatsapp/agent/events', {
    method: 'POST', key: AGENT_KEY,
    body: inboundEvent({ id: 'Q-SEND-EVT', phone: A, body: 'Do you have Panadol?' }),
  });
  // A pending job for A (worker is stopped, so it stays pending).
  await queue.enqueue(pool, { providerMessageId: 'Q-SEND-1', phone: A, messageId: null });
  const res = await api('/api/whatsapp/send', {
    method: 'POST', token: bearer, body: { phone: A, message: 'Yes, available at the shop.' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  const contacts = await q('SELECT automation_paused FROM whatsapp_contacts WHERE phone = ?', [A]);
  assert.equal(Number(contacts[0].automation_paused), 1, 'manual send must pause automation for the contact');
  const jobs = await queueRows('WHERE provider_message_id = ?', ['Q-SEND-1']);
  assert.equal(jobs[0].status, 'cancelled');
});

test('route: GET /messages carries automated + automation_uncertain flags', async () => {
  // Two outbound rows for E: one automation-claimed (answered), one
  // automation-claimed as uncertain, one plain staff row.
  const [o1] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, 'Q-FLAG-O1', ?, ?, 'outbound', 'text', 'auto reply', 1796000101, 'sent', 'live')",
    [`${E}@s.whatsapp.net`, E],
  );
  const [o2] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, 'Q-FLAG-O2', ?, ?, 'outbound', 'text', 'uncertain reply', 1796000102, 'sent', 'live')",
    [`${E}@s.whatsapp.net`, E],
  );
  const [o3] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, 'Q-FLAG-O3', ?, ?, 'outbound', 'text', 'staff reply', 1796000103, 'sent', 'live')",
    [`${E}@s.whatsapp.net`, E],
  );
  await pool.query(
    "INSERT INTO whatsapp_automation_log (provider_message_id, phone, decision, outgoing_message_id) VALUES ('Q-FLAG-L1', ?, 'answered', ?)",
    [E, o1.insertId],
  );
  await pool.query(
    "INSERT INTO whatsapp_automation_log (provider_message_id, phone, decision, outgoing_message_id) VALUES ('Q-FLAG-L2', ?, 'uncertain', ?)",
    [E, o2.insertId],
  );
  const res = await api(`/api/whatsapp/messages?phone=${E}&direction=outbound`, { token: bearer });
  assert.equal(res.status, 200);
  const byId = new Map((res.json.data || []).map((m) => [Number(m.id), m]));
  assert.equal(Number(byId.get(Number(o1.insertId)).automated), 1);
  assert.equal(Number(byId.get(Number(o1.insertId)).automation_uncertain), 0);
  assert.equal(Number(byId.get(Number(o2.insertId)).automated), 1);
  assert.equal(Number(byId.get(Number(o2.insertId)).automation_uncertain), 1);
  assert.equal(Number(byId.get(Number(o3.insertId)).automated), 0);
  assert.equal(Number(byId.get(Number(o3.insertId)).automation_uncertain), 0);
});
