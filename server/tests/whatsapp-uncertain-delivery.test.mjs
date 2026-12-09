// WhatsApp Product Inquiry Automation — uncertain delivery (Phase A final
// safety correction, Item 2 / R12).
//
// Every uncertain send outcome must be terminal-'uncertain' with NO retry
// — including across a worker restart / stale-lease recovery — and the
// failure must be recorded (audit log + outbound row). Direct-pool tests
// (no server boot) on a scratch SQLite DB, with a stubbed sendFn for the
// engine paths and the REAL sender (whatsappAgent) against a stub sidecar
// for the end-to-end path. No real messages are ever sent. TEST data only.
//
// Paths covered:
//   (a) send throws, sidecar error (ok:false status 'failed'), Cloud API
//       rejection shape (ok:false status 'failed'), ok:false with no
//       status at all — each must land terminal 'uncertain', never retried.
//   (b) an 'uncertain' job survives recoverStaleLeases + a worker tick
//       with zero re-sends; a stale 'processing' job whose audit log
//       ALREADY says 'uncertain' (terminal marking lost) is settled to
//       'uncertain' by recovery instead of being requeued.
//   (c) the log row carries decision 'uncertain' + the reason, and the
//       outbound row (real sender) carries status 'failed' + the reason,
//       linked by outgoing_message_id.
// Control: the one retryable path (not_connected) still retries exactly
// once, and a stale 'processing' job whose log is still 'pending' (crash
// mid-send, Item 3's scope) still recovers to 'pending' — both behaviours
// unchanged by the recovery guard.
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
const TEST_RUN = `wa-auto-uncertain-${process.pid}`;
const STUB_PORT = 3599;
const AGENT_KEY = 'wa-auto-uncertain-test-key-0123456789abcdef';

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
const AGENT_STORAGE = path.join(scratchDir, 'agent-storage');
process.env.KAROBAR_STORAGE_DIR = AGENT_STORAGE;
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
process.env.WHATSAPP_AGENT_PORT = String(STUB_PORT);
process.env.WHATSAPP_AGENT_API_KEY = AGENT_KEY;
process.env.no_proxy = '127.0.0.1,localhost';
process.env.NO_PROXY = '127.0.0.1,localhost';
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');
// The real sender, loaded against the stub sidecar below (env set above,
// before this require — AGENT_PORT / AGENT_KEY are read at module load).
const agent = require('../src/services/whatsappAgent');

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(4000000 + phoneSeq)}`;
}

// Phase A DDL — identical to the migration
// (server/migrations-sqlite/2026-12-09-whatsapp-automation.sql).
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

// Stub sidecar: reports connected, but every send errors — the ambiguous
// sidecar-error path through the REAL sender (whatsappAgent).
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
    return sendJson(500, { ok: false, message: 'stub sidecar send error' });
  }
  sendJson(404, { ok: false, message: 'Not found' });
}

let msgSeq = 0;
let testCategoryId;
let testBrandId;

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function inbound({ phone = freshPhone(), body, ts = 1700000000 }) {
  msgSeq += 1;
  const pid = `UNC-MSG-${msgSeq}-${Date.now()}`;
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'inbound', 'text', ?, ?, 'received', 'live')",
    [pid, `${phone}@s.whatsapp.net`, phone, body, ts],
  );
  return { id: res.insertId, providerId: pid };
}

async function claimedJob({ phone = freshPhone(), body }) {
  const msg = await inbound({ phone, body });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'uncertain-test-worker');
  assert.ok(job, 'job must be claimable');
  assert.equal(job.provider_message_id, msg.providerId);
  return { job, msg, phone };
}

function stubSend({ fail = null, throwErr = null, recordedId = 424242 } = {}) {
  const calls = [];
  const fn = async ({ phone, message }) => {
    calls.push({ phone, message });
    if (throwErr) throw new Error(throwErr);
    if (fail) return { ok: false, status: fail.status, message: fail.message, recorded_message_id: recordedId };
    return { ok: true, status: 'sent', recorded_message_id: recordedId + calls.length };
  };
  return { calls, fn };
}

async function jobRow(id) {
  return (await q('SELECT * FROM whatsapp_automation_queue WHERE id = ?', [id]))[0];
}

async function logRowsFor(jobId) {
  return q('SELECT * FROM whatsapp_automation_log WHERE queue_job_id = ? ORDER BY id ASC', [jobId]);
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
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = 1 WHERE id = 1');

  stub.server = http.createServer(stubHandler);
  await new Promise((r) => stub.server.listen(STUB_PORT, '127.0.0.1', r));

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Uncertain Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Uncertain Test Brand')");
  testBrandId = brandRes.insertId;
  await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, whole_sale_pack_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ['T-UNC-PANADOL-1', 'PANADOL TABLET 500MG', 200, 6773, 762.92, 3.8146, 762.92, testCategoryId, testBrandId, 'PD00003116'],
  );
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { stub.server?.closeAllConnections?.(); } catch { /* ignore */ }
  try { await new Promise((r) => stub.server?.close(r)); } catch { /* ignore */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// (a) Every uncertain outcome is terminal, never retried
// ---------------------------------------------------------------------------

test("uncertain: send throws → job terminal 'uncertain', log carries the reason", async () => {
  const send = stubSend({ throwErr: 'sidecar hung mid-send' });
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'uncertain');
  assert.equal(send.calls.length, 1, 'exactly one send attempt');
  assert.equal((await jobRow(job.id)).status, 'uncertain');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'uncertain');
  assert.equal(logs[0].error_code, 'send_ambiguous');
  assert.match(logs[0].error_message, /sidecar hung mid-send/);
});

test("uncertain: sidecar error (ok:false status 'failed') → terminal 'uncertain'", async () => {
  const send = stubSend({ fail: { status: 'failed', message: 'sidecar send error' }, recordedId: 999001 });
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'uncertain');
  assert.equal(send.calls.length, 1);
  assert.equal((await jobRow(job.id)).status, 'uncertain');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'uncertain');
  assert.equal(logs[0].error_code, 'send_ambiguous');
  assert.match(logs[0].error_message, /sidecar send error/);
  // The sender's outbound row is linked, not invented by the engine.
  assert.equal(Number(logs[0].outgoing_message_id), 999001);
});

test("uncertain: Cloud API rejection shape → terminal 'uncertain', never retried", async () => {
  // Contract pin: the real sender maps a Meta rejection to exactly this
  // shape (whatsappAgent.js: Cloud API branch returns ok:false with
  // status 'failed' and the Meta error message), so the engine must treat
  // it as ambiguous — never retried, staff follow-up instead.
  const agentSrc = fs.readFileSync(path.join(REPO_ROOT, 'server/src/services/whatsappAgent.js'), 'utf8');
  assert.match(agentSrc, /WhatsApp Cloud API error/);
  assert.match(agentSrc, /status: 'failed',\s*\n\s*message: reason/);
  const send = stubSend({
    fail: { status: 'failed', message: 'WhatsApp Cloud API error (400): (#131030) Recipient phone number not in allowed list' },
    recordedId: 999002,
  });
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'uncertain');
  assert.equal(send.calls.length, 1);
  assert.equal((await jobRow(job.id)).status, 'uncertain');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'uncertain');
  assert.match(logs[0].error_message, /Cloud API error \(400\)/);
  assert.equal(Number(logs[0].outgoing_message_id), 999002);
});

test("uncertain: ok:false with no status at all → terminal 'uncertain'", async () => {
  const calls = [];
  const send = async () => {
    calls.push(1);
    return { ok: false };
  };
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send });
  assert.equal(res.decision, 'uncertain');
  assert.equal(calls.length, 1);
  assert.equal((await jobRow(job.id)).status, 'uncertain');
  const logs = await logRowsFor(job.id);
  assert.equal(logs[0].decision, 'uncertain');
});

// ---------------------------------------------------------------------------
// (b) Uncertain jobs survive a worker restart / stale-lease recovery
// ---------------------------------------------------------------------------

test("restart: 'uncertain' job survives recoverStaleLeases + worker tick with zero re-sends", async () => {
  const send = stubSend({ throwErr: 'sidecar hung mid-send' });
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.decision, 'uncertain');
  assert.equal(send.calls.length, 1);
  // Simulate a worker restart: stale-lease recovery + a fresh tick.
  const recovered = await queue.recoverStaleLeases(pool, 60000);
  assert.equal(recovered, 0, 'an uncertain job is not a stale lease');
  assert.equal((await jobRow(job.id)).status, 'uncertain');
  let tickSends = 0;
  const tick = await queue.processOneTick(pool, {
    processFn: async () => {
      tickSends += 1;
      return { ok: true };
    },
  });
  assert.equal(tick.skipped, 'idle', 'nothing claimable after the uncertain job');
  assert.equal(tickSends, 0, 'the tick must not reprocess the uncertain job');
  assert.equal(send.calls.length, 1, 'still exactly one send attempt');
  assert.equal((await jobRow(job.id)).status, 'uncertain');
});

test("restart: stale 'processing' job whose log already says 'uncertain' is settled, never requeued", async () => {
  // The lost-marking window: the engine wrote the log row ('uncertain')
  // but markUncertain never landed (transient DB error / crash in
  // between), so the job still sits 'processing' with a stale lease.
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  await pool.query(
    "INSERT INTO whatsapp_automation_log (shop_id, provider_message_id, phone, decision, queue_job_id, error_code, error_message) VALUES (1, ?, ?, 'uncertain', ?, 'send_ambiguous', 'simulated lost marking')",
    [job.provider_message_id, job.phone, job.id],
  );
  await pool.query(
    "UPDATE whatsapp_automation_queue SET claimed_at = datetime('now', '-2 hours') WHERE id = ?",
    [job.id],
  );
  const recovered = await queue.recoverStaleLeases(pool, 60000);
  assert.equal(recovered, 0, 'the job must NOT be returned to pending');
  const row = await jobRow(job.id);
  assert.equal(row.status, 'uncertain', 'recovery settles it uncertain from the log');
  assert.equal(row.lease_token, null);
  // And it is not claimable or reprocessable afterwards.
  assert.equal(await queue.claimNext(pool, 'uncertain-test-worker'), null);
  let tickSends = 0;
  const tick = await queue.processOneTick(pool, {
    processFn: async () => {
      tickSends += 1;
      return { ok: true };
    },
  });
  assert.equal(tick.skipped, 'idle');
  assert.equal(tickSends, 0);
});

test("restart control: stale 'processing' job whose log is still 'pending' still recovers (Item 3 behaviour unchanged)", async () => {
  // Crash mid-send: the pre-send log row exists but no outcome was
  // recorded. Recovery must still return it to 'pending' — the guard
  // only settles jobs the log already calls 'uncertain'.
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  await pool.query(
    "INSERT INTO whatsapp_automation_log (shop_id, provider_message_id, phone, decision, queue_job_id) VALUES (1, ?, ?, 'pending', ?)",
    [job.provider_message_id, job.phone, job.id],
  );
  await pool.query(
    "UPDATE whatsapp_automation_queue SET claimed_at = datetime('now', '-2 hours') WHERE id = ?",
    [job.id],
  );
  const recovered = await queue.recoverStaleLeases(pool, 60000);
  assert.equal(recovered, 1);
  assert.equal((await jobRow(job.id)).status, 'pending');
  // Clean up so no pending job leaks into later tests.
  const again = await queue.claimNext(pool, 'uncertain-test-worker');
  assert.ok(again && again.id === job.id);
  await queue.completeJob(pool, job.id);
});

// ---------------------------------------------------------------------------
// (c) Real sender: the outbound row carries the failure too
// ---------------------------------------------------------------------------

test("real sender: stub sidecar error → outbound row 'failed' with reason, job 'uncertain', log linked", async () => {
  // No injected sendFn: the engine uses its default sender, the real
  // whatsappAgent, talking to the stub sidecar (connected, send errors).
  const { job, phone } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job);
  assert.equal(res.decision, 'uncertain');
  assert.equal((await jobRow(job.id)).status, 'uncertain');
  const outbound = await q(
    "SELECT * FROM whatsapp_messages WHERE phone = ? AND direction = 'outbound' ORDER BY id DESC LIMIT 1",
    [phone],
  );
  assert.equal(outbound.length, 1, 'the sender must record its outbound attempt');
  assert.equal(outbound[0].status, 'failed');
  assert.match(outbound[0].error, /stub sidecar send error/);
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].decision, 'uncertain');
  assert.match(logs[0].error_message, /stub sidecar send error/);
  assert.equal(Number(logs[0].outgoing_message_id), Number(outbound[0].id), 'log links the outbound row');
});

// ---------------------------------------------------------------------------
// Control: the one retryable path is untouched
// ---------------------------------------------------------------------------

test("control: not_connected still retries exactly once, then fails terminally", async () => {
  const send = stubSend({ fail: { status: 'not_connected', message: 'stub not_connected' } });
  const { job } = await claimedJob({ body: 'Do you have PANADOL TABLET 500MG?' });
  const res1 = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res1.decision, 'error');
  assert.equal(send.calls.length, 1);
  const afterFirst = await jobRow(job.id);
  assert.equal(afterFirst.status, 'pending', 'first definitive failure re-queues for one retry');
  assert.ok(afterFirst.next_attempt_at);
  // The retry's log row says 'error', not 'uncertain' — the recovery
  // guard must never mistake a retried job for an uncertain one.
  await pool.query('UPDATE whatsapp_automation_queue SET next_attempt_at = NULL WHERE id = ?', [job.id]);
  const recovered = await queue.recoverStaleLeases(pool, 60000);
  assert.equal(recovered, 0, 'a pending retry is not a stale lease');
  const job2 = await queue.claimNext(pool, 'uncertain-test-worker');
  assert.ok(job2 && job2.id === job.id);
  const res2 = await engine.processAutomationJob(pool, job2, { sendFn: send.fn });
  assert.equal(res2.decision, 'error');
  assert.equal(send.calls.length, 2, 'exactly two send attempts total, never a third');
  assert.equal((await jobRow(job.id)).status, 'failed');
  const logs = await logRowsFor(job.id);
  assert.equal(logs.length, 2);
  assert.ok(logs.every((l) => l.decision === 'error'));
});
