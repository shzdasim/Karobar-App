// WhatsApp Product Inquiry Automation — crash-after-send tests (R3).
//
// Deterministic proof that a reply WhatsApp already SENT is never sent a
// second time when the process crashes before recording completion.
// Direct-pool tests (no server boot, no real WhatsApp): the engine runs
// against a scratch SQLite DB (migrate + seed, then the Phase A tables
// from the task's DDL), with a stubbed sendFn that MIMICS THE REAL
// SENDER — on success it inserts the outbound whatsapp_messages row
// (status 'sent', integer-second message_timestamp) exactly as
// whatsappAgent.recordOutboundMessage does, and returns its id as
// recorded_message_id. No real messages are ever sent. TEST data only.
//
// Crash windows (whatsappAutomation.js sendReply; whatsappAgent.js
// sendWhatsAppMessage records the outbound row AFTER the sidecar
// returns ok, then returns; the log update and completeJob follow):
//   W0 — crash DURING send(), after the sidecar accepted but before the
//        outbound row is recorded: NO durable marker exists anywhere.
//        Uncloseable in this architecture (the sidecar send is not
//        transactional with the DB). NOT covered here; see the report.
//   W1 — crash after send() returns but before the log update:
//        outbound row exists, UNCLAIMED (pending log row, outgoing
//        NULL). Recovery must not re-send. The hasStaffRepliedSince net
//        catches it — except when inbound and first send share the same
//        second (both timestamps are integer epoch seconds), which the
//        old strict `>` missed. The fix is `>=`.
//   W2 — crash after the log update but before completeJob: outbound
//        row CLAIMED by the log (decision answered/clarified). The
//        hasStaffRepliedSince net EXCLUDES claimed rows by design, so
//        it cannot stop the re-send. The fix is the pre-send gate's
//        already-sent check (findAlreadySentLogRow): it sees the
//        answered/clarified row for this queue job and completes the job
//        without sending, reusing the original log row.
//
// The crash itself is simulated by a fault-injecting pool wrapper: the
// statements AFTER the crash point return fake success without
// executing, so the DB ends in exactly the post-crash state (job still
// 'processing', lease intact, lock released by the finally that a real
// crash would have skipped — compensated by planting a stale lock row
// in simulateDowntime). Recovery is then driven through the REAL worker
// path (recoverStaleLeases + processOneTick), after ageing the lease
// and the lock past their TTLs (process down > 2 h — the R3 corner,
// where the 120 s dispatch-lock TTL has already expired).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const TEST_RUN = `wa-auto-crash-${process.pid}`;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), `${TEST_RUN}-`));
const SQLITE_PATH = path.join(scratchDir, 'karobar.sqlite');
process.env.DB_DRIVER = 'sqlite';
process.env.SQLITE_PATH = SQLITE_PATH;
delete process.env.BOOKER_FIREBASE_KEY_PATH;

const require = createRequire(import.meta.url);
const { pool } = require('../src/db');
const queue = require('../src/services/whatsappAutomationQueue');
const engine = require('../src/services/whatsappAutomation');

// Fixed inbound timestamp (2023-11-14, epoch seconds). The stub pins
// the outbound row to this same value for the same-second case, or to
// ts + 5 for the different-second case — the RELATIONSHIP is what the
// crash windows turn on, not the wall clock.
const INBOUND_TS = 1700000000;

let phoneSeq = 0;
function freshPhone() {
  phoneSeq += 1;
  return `92310${String(3000000 + phoneSeq)}`;
}

// Phase A DDL — identical to the engine test's copy of Worker A's
// migration (server/migrations-sqlite/2026-12-09-whatsapp-automation.sql).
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

let panadolId;
let testCategoryId;
let testBrandId;
let msgSeq = 0;
let outSeq = 0;

async function q(sql, params = []) {
  const [rows] = await pool.query(sql, params);
  return rows;
}

async function setFlag(enabled) {
  await pool.query('UPDATE settings SET whatsapp_automation_enabled = ? WHERE id = 1', [enabled ? 1 : 0]);
}

// Insert a live inbound message row (and its contact row, as the real
// /agent/events handler does) and return its id.
async function inbound({ phone, body, ts = INBOUND_TS, providerId = null }) {
  msgSeq += 1;
  const pid = providerId || `CRASH-MSG-${msgSeq}-${Date.now()}`;
  await pool.query(
    'INSERT IGNORE INTO whatsapp_contacts (shop_id, phone, display_name) VALUES (1, ?, NULL)',
    [phone],
  );
  const [res] = await pool.query(
    "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'inbound', 'text', ?, ?, 'received', 'live')",
    [pid, `${phone}@s.whatsapp.net`, phone, body, ts],
  );
  return { id: res.insertId, providerId: pid };
}

// Enqueue + claim a job for an inbound message; returns the claimed job.
async function claimedJob({ phone, body, ts }) {
  const msg = await inbound({ phone, body, ts });
  await queue.enqueue(pool, { providerMessageId: msg.providerId, phone, messageId: msg.id });
  const job = await queue.claimNext(pool, 'crash-test-worker');
  assert.ok(job, 'job must be claimable');
  assert.equal(job.provider_message_id, msg.providerId);
  return { job, msg };
}

// Stub send that mimics the REAL sender (whatsappAgent.js): on success
// it records the outbound whatsapp_messages row (status 'sent',
// integer-second timestamp) and returns its id as recorded_message_id.
// `outboundTs` pins the recorded timestamp: pass the inbound ts for
// the same-second case, inbound ts + N for a later send. With
// failFirstNotConnected, the first call records a 'failed' row and
// returns not_connected (dispatch impossible), then later calls send.
function recordingSend({ outboundTs = INBOUND_TS, failFirstNotConnected = false } = {}) {
  const calls = [];
  let failedOnce = false;
  const fn = async ({ phone, message }) => {
    calls.push({ phone, message });
    outSeq += 1;
    const pid = `CRASH-OUT-${outSeq}-${Date.now()}`;
    if (failFirstNotConnected && !failedOnce) {
      failedOnce = true;
      const [res] = await pool.query(
        "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, error, source) VALUES (1, ?, ?, ?, 'outbound', 'text', ?, ?, 'failed', 'stub not_connected', 'live')",
        [pid, `${phone}@s.whatsapp.net`, phone, message, outboundTs],
      );
      return { ok: false, status: 'not_connected', message: 'stub not_connected', recorded_message_id: res.insertId };
    }
    const [res] = await pool.query(
      "INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, message_timestamp, status, source) VALUES (1, ?, ?, ?, 'outbound', 'text', ?, ?, 'sent', 'live')",
      [pid, `${phone}@s.whatsapp.net`, phone, message, outboundTs],
    );
    return { ok: true, status: 'sent', recorded_message_id: res.insertId };
  };
  return { calls, fn };
}

// Pool wrapper that simulates a process crash at an exact settle point:
// the statements AFTER the crash point return fake success without
// executing, so the DB ends in exactly the post-crash state. Everything
// else (including the rate-limit reserve, which runs on a connection
// from getConnection) goes to the real pool.
function faultPool({ blockLogUpdate = false, blockComplete = false } = {}) {
  return {
    query: async (sql, params = []) => {
      const s = String(sql);
      if (blockLogUpdate && s.trimStart().startsWith('UPDATE whatsapp_automation_log')) {
        return [{ affectedRows: 1 }, undefined];
      }
      if (blockComplete && s.includes("UPDATE whatsapp_automation_queue SET status = 'completed'")) {
        return [{ affectedRows: 1 }, undefined];
      }
      return pool.query(sql, params);
    },
    getConnection: () => pool.getConnection(),
  };
}

// Process down > 2 h: the lease is long stale, and the crashed worker's
// dispatch lock — whose finally never ran, so it was never released —
// is stale too (TTL 120 s), so the next acquire reaps it. This is the
// R3 corner: recovery AFTER the lock TTL.
async function simulateDowntime(jobId, phone, { plantStaleLock = true } = {}) {
  await pool.query(
    "UPDATE whatsapp_automation_queue SET claimed_at = datetime('now', '-2 hours') WHERE id = ?",
    [jobId],
  );
  if (plantStaleLock) {
    await pool.query(
      "INSERT INTO whatsapp_automation_dispatch_lock (phone, token, acquired_at) VALUES (?, 'crashed-worker-token', datetime('now', '-2 hours'))",
      [phone],
    );
  }
}

// Recovery through the REAL worker path: stale-lease recovery, then one
// tick (claim + process with the given stub).
async function recoverAndReprocess(stub) {
  const recovered = await queue.recoverStaleLeases(pool, 60000);
  const tick = await queue.processOneTick(pool, {
    leaseTimeoutMs: 60000,
    processFn: (p, j) => engine.processAutomationJob(p, j, { sendFn: stub.fn }),
  });
  return { recovered, tick };
}

async function jobRow(id) {
  return (await q('SELECT * FROM whatsapp_automation_queue WHERE id = ?', [id]))[0];
}

async function logRowsFor(jobId) {
  return q('SELECT * FROM whatsapp_automation_log WHERE queue_job_id = ? ORDER BY id ASC', [jobId]);
}

async function outboundRowsFor(phone, status = null) {
  return q(
    "SELECT * FROM whatsapp_messages WHERE phone = ? AND direction = 'outbound'" + (status ? ' AND status = ?' : '') + ' ORDER BY id ASC',
    status ? [phone, status] : [phone],
  );
}

async function rateAttemptsFor(phone) {
  return Number((await q('SELECT COUNT(*) AS n FROM whatsapp_automation_rate_attempts WHERE phone = ?', [phone]))[0]?.n || 0);
}

async function isPaused(phone) {
  const rows = await q('SELECT automation_paused FROM whatsapp_contacts WHERE phone = ?', [phone]);
  return Number(rows?.[0]?.automation_paused || 0) === 1;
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
  await setFlag(1);

  const [catRes] = await pool.query("INSERT INTO categories (name) VALUES ('Crash Test Category')");
  testCategoryId = catRes.insertId;
  const [brandRes] = await pool.query("INSERT INTO brands (name) VALUES ('Crash Test Brand')");
  testBrandId = brandRes.insertId;
  const [prodRes] = await pool.query(
    'INSERT INTO products (product_code, name, pack_size, quantity, pack_sale_price, unit_sale_price, whole_sale_pack_price, category_id, brand_id, barcode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [`T-PANADOL-${Date.now()}`, 'PANADOL TABLET 500MG', 200, 6773, 762.92, 3.8146, 762.92, testCategoryId, testBrandId, 'PD00003116'],
  );
  panadolId = prodRes.insertId;
  assert.ok(panadolId, 'Panadol test product must seed');
});

after(async () => {
  try { queue.stopAutomationWorker(); } catch { /* never started here */ }
  try { fs.rmSync(scratchDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

// ---------------------------------------------------------------------------
// W2 — crash after the log update, before completeJob
// ---------------------------------------------------------------------------

test('W2: crash after log update, before completeJob — recovery sends NO duplicate', async () => {
  const phone = freshPhone();
  const send = recordingSend({ outboundTs: INBOUND_TS });
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  // Crash point: the log update ran, completeJob did not.
  const crashed = faultPool({ blockComplete: true });
  const res = await engine.processAutomationJob(crashed, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(res.decision, 'answered');
  assert.equal(send.calls.length, 1, 'exactly one send in the first attempt');
  // Post-crash DB state, exactly as a real crash would leave it.
  assert.equal((await jobRow(job.id)).status, 'processing', 'job still processing (completeJob never ran)');
  const logsBefore = await logRowsFor(job.id);
  assert.equal(logsBefore.length, 1, 'one log row');
  assert.equal(logsBefore[0].decision, 'answered', 'log already records the send');
  const sentBefore = await outboundRowsFor(phone, 'sent');
  assert.equal(sentBefore.length, 1, 'one sent outbound row');
  assert.equal(Number(logsBefore[0].outgoing_message_id), Number(sentBefore[0].id), 'log claims the sent row');
  assert.equal(await isPaused(phone), false, 'no pause: the log update claimed the row before the post-send check');
  assert.equal(await rateAttemptsFor(phone), 1, 'one rate attempt consumed');

  await simulateDowntime(job.id, phone);
  const { recovered, tick } = await recoverAndReprocess(send);
  assert.equal(recovered, 1, 'stale lease recovered');
  assert.equal(tick.processed, true, 'recovery reprocessed the job');
  assert.equal(tick.result.decision, 'answered', 'recovery settles with the original decision');
  assert.equal(send.calls.length, 1, 'NO second send on recovery');
  assert.equal((await outboundRowsFor(phone, 'sent')).length, 1, 'still exactly one sent outbound row');
  assert.equal((await jobRow(job.id)).status, 'completed', 'job completes without re-sending');
  assert.equal((await logRowsFor(job.id)).length, 1, 'still exactly one log row (guard reuses the original)');
  assert.equal(await rateAttemptsFor(phone), 1, 'recovery consumed no second rate attempt');
  assert.equal(await isPaused(phone), false, 'recovery did not pause the conversation');
});

// ---------------------------------------------------------------------------
// W1 — crash after send() returns, before the log update
// ---------------------------------------------------------------------------

test('W1 same-second: crash after send, before log update — recovery sends NO duplicate', async () => {
  const phone = freshPhone();
  // Outbound stamped in the SAME second as the inbound: the case the
  // old strict `>` in hasStaffRepliedSince missed.
  const send = recordingSend({ outboundTs: INBOUND_TS });
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  // Crash point: send returned, neither the log update nor completeJob ran.
  const crashed = faultPool({ blockLogUpdate: true, blockComplete: true });
  const res = await engine.processAutomationJob(crashed, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(send.calls.length, 1, 'exactly one send in the first attempt');
  assert.equal((await jobRow(job.id)).status, 'processing', 'job still processing');
  const logsBefore = await logRowsFor(job.id);
  assert.equal(logsBefore.length, 1, 'one log row');
  assert.equal(logsBefore[0].decision, 'pending', 'log never left pending');
  assert.equal(logsBefore[0].outgoing_message_id, null, 'send unclaimed in the log');
  assert.equal((await outboundRowsFor(phone, 'sent')).length, 1, 'one sent outbound row');
  // The post-send staff check in the SAME attempt already sees the
  // unclaimed same-second send (the `>=` fix) and pauses — pin that,
  // then reset the pause to model a crash that happened BEFORE the
  // post-send check ran, so recovery must catch it in the gate.
  assert.equal(await isPaused(phone), true, 'post-send check pauses on the unclaimed same-second send');
  await pool.query('UPDATE whatsapp_contacts SET automation_paused = 0 WHERE phone = ?', [phone]);

  await simulateDowntime(job.id, phone);
  const { recovered, tick } = await recoverAndReprocess(send);
  assert.equal(recovered, 1, 'stale lease recovered');
  assert.equal(tick.processed, true, 'recovery reprocessed the job');
  assert.equal(tick.result.decision, 'handed_over', 'recovery treats the unclaimed send as a staff reply');
  assert.equal(send.calls.length, 1, 'NO second send on recovery');
  assert.equal((await outboundRowsFor(phone, 'sent')).length, 1, 'still exactly one sent outbound row');
  assert.equal((await jobRow(job.id)).status, 'cancelled', 'job cancelled (handed over), not re-sent');
  assert.equal(await isPaused(phone), true, 'conversation ends paused (known R3 side effect: our own first send is misread as a staff reply)');
  assert.equal((await logRowsFor(job.id)).length, 2, 'pending + handed_over log rows (R11 residue, documented)');
  assert.equal(await rateAttemptsFor(phone), 1, 'recovery consumed no second rate attempt');
});

test('W1 different-second: crash after send, before log update — existing net still blocks the re-send', async () => {
  const phone = freshPhone();
  // Outbound 5 s after the inbound: the case the ORIGINAL `>` net
  // already blocked. Regression pin: the `>=` change must not break it.
  const send = recordingSend({ outboundTs: INBOUND_TS + 5 });
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  const crashed = faultPool({ blockLogUpdate: true, blockComplete: true });
  const res = await engine.processAutomationJob(crashed, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal(send.calls.length, 1);
  assert.equal((await logRowsFor(job.id))[0].decision, 'pending');
  assert.equal(await isPaused(phone), true, 'post-send check pauses on the unclaimed send');
  await pool.query('UPDATE whatsapp_contacts SET automation_paused = 0 WHERE phone = ?', [phone]);

  await simulateDowntime(job.id, phone);
  const { recovered, tick } = await recoverAndReprocess(send);
  assert.equal(recovered, 1);
  assert.equal(tick.result.decision, 'handed_over');
  assert.equal(send.calls.length, 1, 'NO second send on recovery');
  assert.equal((await outboundRowsFor(phone, 'sent')).length, 1, 'still exactly one sent outbound row');
  assert.equal((await jobRow(job.id)).status, 'cancelled');
});

// ---------------------------------------------------------------------------
// No regression: stale-lease recovery must keep working when the send
// never happened, and a completed job must be a no-op.
// ---------------------------------------------------------------------------

test('crash BEFORE send: recovery still delivers the reply exactly once', async () => {
  const phone = freshPhone();
  const send = recordingSend({ outboundTs: INBOUND_TS });
  // Claim the job, then "crash" before any processing: no send, no log
  // row, no rate attempt — only a stale lease.
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  await pool.query(
    "UPDATE whatsapp_automation_queue SET claimed_at = datetime('now', '-2 hours') WHERE id = ?",
    [job.id],
  );
  assert.equal((await logRowsFor(job.id)).length, 0, 'no log row yet: nothing was attempted');
  const { recovered, tick } = await recoverAndReprocess(send);
  assert.equal(recovered, 1, 'stale lease recovered');
  assert.equal(tick.processed, true);
  assert.equal(tick.result.decision, 'answered');
  assert.equal(send.calls.length, 1, 'exactly one send on recovery');
  assert.equal((await outboundRowsFor(phone, 'sent')).length, 1, 'exactly one sent outbound row');
  assert.equal((await jobRow(job.id)).status, 'completed');
  assert.equal((await logRowsFor(job.id)).length, 1, 'exactly one log row');
});

test('crash AFTER completion is recorded: recovery is a no-op', async () => {
  const phone = freshPhone();
  const send = recordingSend({ outboundTs: INBOUND_TS });
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  const res = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(res.ok, true);
  assert.equal((await jobRow(job.id)).status, 'completed');
  assert.equal(send.calls.length, 1);
  const tick = await queue.processOneTick(pool, {
    leaseTimeoutMs: 60000,
    processFn: (p, j) => engine.processAutomationJob(p, j, { sendFn: send.fn }),
  });
  assert.equal(tick.skipped, 'idle', 'nothing left to process');
  assert.equal(send.calls.length, 1, 'no send on the recovery tick');
  assert.equal((await jobRow(job.id)).status, 'completed');
  assert.equal((await logRowsFor(job.id)).length, 1, 'still exactly one log row');
  assert.equal((await outboundRowsFor(phone, 'sent')).length, 1, 'still exactly one sent outbound row');
});

// ---------------------------------------------------------------------------
// The guard must not block a LEGITIMATE retry: not_connected means
// dispatch never happened, so the retry must still send.
// ---------------------------------------------------------------------------

test('legitimate retry still sends: not_connected failure is not an already-sent job', async () => {
  const phone = freshPhone();
  const send = recordingSend({ outboundTs: INBOUND_TS, failFirstNotConnected: true });
  const { job } = await claimedJob({ phone, body: 'Do you have PANADOL TABLET 500MG?' });
  const first = await engine.processAutomationJob(pool, job, { sendFn: send.fn });
  assert.equal(first.decision, 'error');
  assert.equal(send.calls.length, 1, 'one (failed) attempt');
  assert.equal((await jobRow(job.id)).status, 'pending', 'job pending for its one retry');
  assert.ok((await jobRow(job.id)).next_attempt_at, 'retry backoff set');
  assert.equal((await outboundRowsFor(phone, 'failed')).length, 1, 'one failed outbound row (dispatch never happened)');
  assert.equal((await outboundRowsFor(phone, 'sent')).length, 0, 'nothing sent yet');
  const logsAfterFail = await logRowsFor(job.id);
  assert.equal(logsAfterFail.length, 1);
  assert.equal(logsAfterFail[0].decision, 'error', 'failed attempt logs error, not answered');

  // Retry due now.
  await pool.query('UPDATE whatsapp_automation_queue SET next_attempt_at = NULL WHERE id = ?', [job.id]);
  const retry = await queue.claimNext(pool, 'crash-test-worker');
  assert.equal(retry.provider_message_id, job.provider_message_id);
  const second = await engine.processAutomationJob(pool, retry, { sendFn: send.fn });
  assert.equal(second.ok, true);
  assert.equal(second.decision, 'answered', 'guard did not block the legitimate retry');
  assert.equal(send.calls.length, 2, 'two attempts total: one failed, one sent');
  assert.equal((await outboundRowsFor(phone, 'sent')).length, 1, 'exactly one sent outbound row');
  assert.equal((await jobRow(job.id)).status, 'completed');
});
