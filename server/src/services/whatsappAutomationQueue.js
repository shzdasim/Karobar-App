// WhatsApp Product Inquiry Automation — durable queue (Phase 2.1 Phase A).
//
// Deterministic only: no AI, no Cube/Groq/Gemini. One row per inbound
// message that may deserve an automated reply; the worker loop claims jobs
// one at a time and the engine (whatsappAutomation.js) does the work.
//
// Portability: every statement here must run on BOTH MySQL and the SQLite
// shim (server/src/db-sqlite.js), which translates NOW(), DATE arithmetic
// and INSERT IGNORE. In particular there is NO `SELECT ... FOR UPDATE SKIP
// LOCKED` anywhere: the atomic claim is SELECT-id-then-conditional-UPDATE
// (the UPDATE only succeeds while status is still 'pending', and
// affectedRows tells the caller who won the race). NOW()/datetime values
// are compared as 'YYYY-MM-DD HH:MM:SS' strings on both drivers.
//
// Requiring this module starts NOTHING: the worker loop only runs after
// an explicit startAutomationWorker() call (server/src/index.js).
'use strict';

const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

// 'YYYY-MM-DD HH:MM:SS' (UTC-free wall clock, same basis as NOW() on both
// drivers). Used for next_attempt_at / stale-lease cutoffs computed in JS so
// no DATE_ADD/DATE_SUB literal is needed in SQL.
function formatTs(date) {
  const d = date instanceof Date ? date : new Date(date);
  const pad = (n) => String(n).padStart(2, '0');
  // UTC getters ONLY: the DB stores UTC (SQLite datetime('now'), the
  // NOW()/CURDATE() shim). Local getters would shift every timestamp by
  // the server's UTC offset (PKT = +5h here) and make fresh leases look
  // stale and retries ~5h late.
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function rowOf(result) {
  return Array.isArray(result) ? result[0] : null;
}

// ---------------------------------------------------------------------------
// Enqueue / claim / finish
// ---------------------------------------------------------------------------

// Insert one queue job. Dedupe is the UNIQUE (shop_id, provider_message_id)
// key: a second enqueue for the same provider message is a no-op that
// returns the existing row with duplicate:true — never a throw.
// messageId may be null (the engine then looks the inbound up by
// provider_message_id). Returns { duplicate, job }.
async function enqueue(pool, { providerMessageId, phone, messageId = null, shopId = 1 }) {
  if (!providerMessageId || !phone) {
    throw Object.assign(new Error('enqueue requires providerMessageId and phone.'), { status: 422 });
  }
  const [res] = await pool.query(
    'INSERT IGNORE INTO whatsapp_automation_queue (shop_id, provider_message_id, phone, message_id, status) VALUES (?, ?, ?, ?, \'pending\')',
    [shopId, providerMessageId, phone, messageId],
  );
  const [rows] = await pool.query(
    'SELECT * FROM whatsapp_automation_queue WHERE shop_id = ? AND provider_message_id = ? LIMIT 1',
    [shopId, providerMessageId],
  );
  const job = rowOf(rows) || null;
  return { duplicate: Number(res?.affectedRows || 0) === 0, job };
}

// Atomically claim the oldest due pending job for this worker. Two workers
// racing claimNext both SELECT the same id, but only one UPDATE wins
// (affectedRows === 1); the loser gets null and must not process anything.
// Returns the claimed job row, or null when nothing is due / claimable.
async function claimNext(pool, workerId) {
  const [rows] = await pool.query(
    'SELECT id FROM whatsapp_automation_queue ' +
    "WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()) " +
    'ORDER BY created_at ASC, id ASC LIMIT 1',
  );
  const head = rowOf(rows);
  if (!head) return null;
  const leaseToken = crypto.randomUUID();
  const [res] = await pool.query(
    'UPDATE whatsapp_automation_queue SET status = \'processing\', lease_token = ?, worker_id = ?, claimed_at = NOW(), attempts = attempts + 1, updated_at = NOW() ' +
    'WHERE id = ? AND status = \'pending\'',
    [leaseToken, String(workerId || '').slice(0, 64) || null, head.id],
  );
  if (Number(res?.affectedRows || 0) !== 1) return null; // lost the race
  const [claimed] = await pool.query(
    'SELECT * FROM whatsapp_automation_queue WHERE id = ? LIMIT 1',
    [head.id],
  );
  const job = rowOf(claimed);
  if (job) job.lease_token = leaseToken;
  return job || null;
}

async function completeJob(pool, jobId) {
  await pool.query(
    'UPDATE whatsapp_automation_queue SET status = \'completed\', lease_token = NULL, updated_at = NOW() WHERE id = ?',
    [jobId],
  );
  return true;
}

// Mark a job failed. When retryable AND this was its first attempt
// (attempts < 2 — claimNext increments attempts, so a first processing pass
// has attempts === 1), it goes back to 'pending' with next_attempt_at =
// now + backoffMs for exactly one retry; otherwise it is terminally
// 'failed'. Attempts are never reset.
async function failJob(pool, jobId, { error = null, retryable = false, backoffMs = 30000 } = {}) {
  const [rows] = await pool.query(
    'SELECT attempts FROM whatsapp_automation_queue WHERE id = ? LIMIT 1',
    [jobId],
  );
  const attempts = Number(rowOf(rows)?.attempts || 0);
  if (retryable && attempts < 2) {
    await pool.query(
      'UPDATE whatsapp_automation_queue SET status = \'pending\', lease_token = NULL, error = ?, next_attempt_at = ?, updated_at = NOW() WHERE id = ?',
      [error ? String(error).slice(0, 1000) : null, formatTs(new Date(Date.now() + backoffMs)), jobId],
    );
    return { retried: true };
  }
  await pool.query(
    'UPDATE whatsapp_automation_queue SET status = \'failed\', lease_token = NULL, error = ?, updated_at = NOW() WHERE id = ?',
    [error ? String(error).slice(0, 1000) : null, jobId],
  );
  return { retried: false };
}

async function cancelJob(pool, jobId) {
  await pool.query(
    'UPDATE whatsapp_automation_queue SET status = \'cancelled\', lease_token = NULL, updated_at = NOW() WHERE id = ?',
    [jobId],
  );
  return true;
}

// Ambiguous send outcome (thrown error, or ok:false where dispatch may
// already have happened): terminal 'uncertain', never retried, never
// re-sent. The audit log carries the decision; a human follows up.
async function markUncertain(pool, jobId, { error = null } = {}) {
  await pool.query(
    'UPDATE whatsapp_automation_queue SET status = \'uncertain\', lease_token = NULL, error = ?, updated_at = NOW() WHERE id = ?',
    [error ? String(error).slice(0, 1000) : null, jobId],
  );
  return true;
}

// Cancel every still-open job for one phone (staff takeover / manual pause).
// Completed / failed / uncertain jobs are history and are left alone.
async function cancelPendingForPhone(pool, phone) {
  const [res] = await pool.query(
    'UPDATE whatsapp_automation_queue SET status = \'cancelled\', lease_token = NULL, updated_at = NOW() ' +
    "WHERE phone = ? AND status IN ('pending', 'processing')",
    [phone],
  );
  return Number(res?.affectedRows || 0);
}

// Return crashed jobs to the queue: 'processing' rows whose lease is older
// than leaseTimeoutMs AND whose lease_token is still set. Attempts are NOT
// reset (a crash still counts as an attempt) and next_attempt_at is now,
// so the job is due immediately. Returns the number recovered.
//
// Final safety (R12): a job whose send already settled 'uncertain' in the
// audit log is NEVER returned to 'pending' — it is settled to 'uncertain'
// instead. The engine writes the log row BEFORE it marks the job
// (whatsappAutomation.js sendReply), so a job can sit 'processing' with a
// log row already saying 'uncertain' when its terminal marking never
// landed (a transient DB error in markUncertain is swallowed by the
// engine, or the process died between the log update and markUncertain).
// Without this guard the stale-lease recovery below would requeue it and
// the worker would send the uncertain message a second time. Jobs whose
// log says 'answered'/'clarified' (send succeeded, settle lost) are NOT
// touched here — that crash-after-send corner is Item 3's scope.
async function recoverStaleLeases(pool, leaseTimeoutMs = 60000) {
  const cutoff = formatTs(new Date(Date.now() - leaseTimeoutMs));
  try {
    await pool.query(
      "UPDATE whatsapp_automation_queue SET status = 'uncertain', lease_token = NULL, claimed_at = NULL, updated_at = NOW() " +
      "WHERE status = 'processing' AND lease_token IS NOT NULL AND claimed_at IS NOT NULL AND claimed_at < ? " +
      "AND EXISTS (SELECT 1 FROM whatsapp_automation_log l WHERE l.queue_job_id = whatsapp_automation_queue.id AND l.decision = 'uncertain')",
      [cutoff],
    );
  } catch (e) {
    if (!isMissingAutomationSchema(e)) throw e;
    // No automation log table yet (pre-Phase-A DB): nothing can be
    // 'uncertain', so there is nothing to settle — fall through to the
    // normal recovery below.
  }
  const [res] = await pool.query(
    'UPDATE whatsapp_automation_queue SET status = \'pending\', lease_token = NULL, claimed_at = NULL, next_attempt_at = NOW(), updated_at = NOW() ' +
    'WHERE status = \'processing\' AND lease_token IS NOT NULL AND claimed_at IS NOT NULL AND claimed_at < ?',
    [cutoff],
  );
  return Number(res?.affectedRows || 0);
}

// ---------------------------------------------------------------------------
// Worker loop
// ---------------------------------------------------------------------------

let workerTimer = null;
let workerRunning = false;
let workerProcessing = false;
let workerPool = null;
let workerOpts = {};

function isMissingAutomationSchema(err) {
  // Pre-Worker-A DBs have no automation tables yet: the tick must stay
  // silent instead of spamming the log every 2 s. Matches both drivers'
  // wordings (MySQL ER_NO_SUCH_TABLE 1146; SQLite "no such table").
  const msg = String(err?.message || '');
  return err?.errno === 1146 || /no such table/i.test(msg);
}

// One tick: recover stale leases, claim at most ONE job, process it via the
// engine. Never throws out of the tick. processFn is injectable for tests;
// the default lazily requires the engine (kept lazy so this module never
// pulls the engine — and its whatsappAgent default sender — in at load).
async function processOneTick(pool, opts = {}) {
  if (workerProcessing) return { skipped: 'busy' };
  workerProcessing = true;
  try {
    try {
      await recoverStaleLeases(pool, opts.leaseTimeoutMs || 60000);
    } catch (e) {
      if (!isMissingAutomationSchema(e)) console.error('[whatsapp-automation] lease recovery failed:', e.message);
      return { skipped: 'db-unavailable' };
    }
    let job = null;
    try {
      job = await claimNext(pool, opts.workerId || `automation-worker-${process.pid}`);
    } catch (e) {
      if (!isMissingAutomationSchema(e)) console.error('[whatsapp-automation] claim failed:', e.message);
      return { skipped: 'db-unavailable' };
    }
    if (!job) return { skipped: 'idle' };
    const processFn = opts.processFn || require('./whatsappAutomation').processAutomationJob;
    try {
      const result = await processFn(pool, job, { sendFn: opts.sendFn });
      return { processed: true, jobId: job.id, result };
    } catch (e) {
      // The engine is supposed to mark the job itself on every path; if it
      // threw unexpectedly, park the job as failed (non-retryable — an
      // unknown engine error must not loop a send) rather than leaving it
      // 'processing' until the lease times out.
      console.error('[whatsapp-automation] job processing threw:', e?.message || e);
      try { await failJob(pool, job.id, { error: e?.message || String(e), retryable: false }); } catch { /* pool is gone */ }
      return { processed: false, jobId: job.id, error: e?.message || String(e) };
    }
  } finally {
    workerProcessing = false;
  }
}

// Start the loop: one sequential job per tick, a tick skipped while the
// previous job is still processing. The timer is unref'd and the first tick
// runs async without blocking startup. Idempotent — a second call is a
// no-op that reports already_running:true.
function startAutomationWorker(pool, { intervalMs = 2000, sendFn = undefined, workerId = undefined, processFn = undefined, leaseTimeoutMs = 60000 } = {}) {
  if (workerRunning) return { ok: true, already_running: true };
  workerRunning = true;
  workerPool = pool;
  workerOpts = { intervalMs, sendFn, workerId, processFn, leaseTimeoutMs };
  // First pass now (async — never blocks boot); then on the interval.
  processOneTick(pool, workerOpts).catch((e) => console.error('[whatsapp-automation] worker tick failed:', e.message));
  workerTimer = setInterval(() => {
    processOneTick(workerPool, workerOpts).catch((e) => console.error('[whatsapp-automation] worker tick failed:', e.message));
  }, intervalMs);
  workerTimer.unref?.();
  return { ok: true, already_running: false };
}

function stopAutomationWorker() {
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
  workerRunning = false;
  workerPool = null;
  workerOpts = {};
  return true;
}

function isAutomationWorkerRunning() {
  return workerRunning;
}

module.exports = {
  formatTs,
  enqueue,
  claimNext,
  completeJob,
  failJob,
  cancelJob,
  markUncertain,
  cancelPendingForPhone,
  recoverStaleLeases,
  processOneTick,
  startAutomationWorker,
  stopAutomationWorker,
  isAutomationWorkerRunning,
};
