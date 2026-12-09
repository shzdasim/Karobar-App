// WhatsApp Product Inquiry Automation — reply rate limit + dispatch lock
// (Phase 2.1 Phase A, corrective pass 2). Deterministic only: no AI.
//
// Two DB-backed guards, both enforced at the engine's pre-send / dispatch
// gate in whatsappAutomation.js (the automated path ONLY — manual staff
// replies never call this module, so they are never rate-limited or
// lock-blocked):
//
// 1. reserveReplyAttempt — at most RATE_LIMIT_MAX (10) automated reply
//    ATTEMPTS per phone per rolling hour. The reserve happens at the
//    dispatch gate, BEFORE send, and counts attempts, not deliveries: a
//    send that later turns out ambiguous still consumed its attempt.
//    Denied -> the job is terminally skipped (decision 'skipped',
//    error_code 'rate_limited'), never retried later.
//
// 2. acquireDispatchLock / releaseDispatchLock — a per-phone dispatch
//    lock held ONLY across the send() call. A job that cannot acquire
//    the lock never sends; it gets exactly one bounded retry
//    (failJob retryable, error_code 'dispatch_busy'), so the inquiry
//    gets one delayed chance, never a concurrent duplicate and never a
//    silent drop.
//
// Transaction / atomicity notes (see also
// karobar-whatsapp-crm/whatsapp-automation/pass2/NOTES-engine.md):
// - reserveReplyAttempt runs DELETE-old + COUNT + INSERT inside ONE
//   transaction on a single connection obtained via pool.getConnection()
//   (the codebase's transaction pattern — bookerPairing.js; the SQLite
//   shim implements beginTransaction/commit/rollback with SAVEPOINT
//   nesting, db-sqlite.js). A transaction ALONE does not make the
//   check+insert atomic on the SQLite shim: the shim shares one
//   DatabaseSync connection, so two reserves interleaved across awaits
//   both COUNT before either INSERTs. Reserves for the same phone are
//   therefore ALSO chained behind one in-process promise (per-phone
//   mutex); on MySQL the COUNT is a locking read (FOR UPDATE) so a
//   second process's reserve blocks until the first commits. If the pool
//   has no getConnection (a minimal fake pool), the same statements run
//   on the pool directly without a transaction — best-effort only; the
//   real pools always have getConnection.
// - The rolling window is INCLUSIVE at its boundary: an attempt stamped
//   exactly 60 minutes ago still counts (attempted_at < cutoff is what
//   gets deleted; attempted_at == cutoff stays). The cutoff is computed
//   in JS from UTC timestamps (formatTs, same UTC basis as the queue),
//   so the window does not shift with the server's timezone.
// - The dispatch lock is INSERT IGNORE on the phone PRIMARY KEY:
//   affectedRows === 1 wins the race. Stale locks (acquired_at older
//   than 120 s — a crashed worker that never released) are deleted
//   first, then the insert is retried once. Release deletes only the
//   row carrying OUR token, so a worker can never release another
//   worker's lock. The lock is released in a finally block after send
//   settles, even when send throws.
'use strict';

const crypto = require('crypto');
const { formatTs } = require('./whatsappAutomationQueue');

const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const DISPATCH_LOCK_TTL_MS = 120 * 1000;

// Reserve one automated reply attempt for a phone. Returns
// { allowed: true, count } when the attempt was recorded, or
// { allowed: false, count } when the phone already has 10 attempts in
// the rolling hour (nothing is inserted then). `now` is injectable so
// tests can pin the window boundary exactly; production passes none.
// Throws on DB failure — the caller must fail closed (no send).
//
// Atomicity (two layers — a plain transaction alone is NOT enough):
// - In-process: the SQLite shim shares ONE DatabaseSync connection, so
//   two reserves interleaved across `await`s would both COUNT before
//   either INSERTs (SAVEPOINT nesting does not isolate them — they read
//   the same connection state). Reserves for the same phone are
//   therefore chained behind one promise per phone, so the
//   DELETE+COUNT+INSERT sequence runs without another reserve for that
//   phone interleaving. (Verified by the two-workers test: without the
//   chain, 9 seeded attempts produced 11 rows and a dispatch_busy
//   instead of a rate_limited skip.)
// - Cross-process (MySQL): the transaction's DELETE takes write locks
//   on the phone's index range, and the COUNT is a locking read
//   (FOR UPDATE — stripped to a plain count by the SQLite shim, where
//   the chain above already serializes), so a second process's reserve
//   blocks until the first commits and then counts the new row.
async function reserveReplyAttempt(pool, phone, job, opts = {}) {
  if (!phone) throw new Error('reserveReplyAttempt requires a phone');
  const prev = reserveChains.get(phone) || Promise.resolve();
  const run = prev.then(() => reserveReplyAttemptInner(pool, phone, job, opts));
  const chain = run.then(() => {}, () => {});
  reserveChains.set(phone, chain);
  chain.then(() => {
    if (reserveChains.get(phone) === chain) reserveChains.delete(phone);
  });
  return run;
}

const reserveChains = new Map();

async function reserveReplyAttemptInner(pool, phone, job, { now = new Date() } = {}) {
  const cutoff = formatTs(new Date(now.getTime() - RATE_LIMIT_WINDOW_MS));
  const attemptedAt = formatTs(now);
  const conn = pool && typeof pool.getConnection === 'function'
    ? await pool.getConnection()
    : pool;
  const hasTx = typeof conn.beginTransaction === 'function';
  try {
    if (hasTx) await conn.beginTransaction();
    // Rate-limit bookkeeping, not business data: rows older than the
    // rolling hour are deleted before counting.
    await conn.query(
      'DELETE FROM whatsapp_automation_rate_attempts WHERE phone = ? AND attempted_at < ?',
      [phone, cutoff],
    );
    const [rows] = await conn.query(
      'SELECT COUNT(*) AS n FROM whatsapp_automation_rate_attempts WHERE phone = ? FOR UPDATE',
      [phone],
    );
    const count = Number(rows?.[0]?.n || 0);
    if (count >= RATE_LIMIT_MAX) {
      if (hasTx) await conn.rollback();
      return { allowed: false, count };
    }
    await conn.query(
      'INSERT INTO whatsapp_automation_rate_attempts (shop_id, phone, attempted_at, queue_job_id, provider_message_id) VALUES (?, ?, ?, ?, ?)',
      [job?.shop_id || 1, phone, attemptedAt, job?.id || null, job?.provider_message_id || null],
    );
    if (hasTx) await conn.commit();
    return { allowed: true, count: count + 1 };
  } catch (e) {
    if (hasTx) {
      try { await conn.rollback(); } catch { /* rollback is best-effort */ }
    }
    throw e;
  } finally {
    if (conn !== pool && typeof conn.release === 'function') conn.release();
  }
}

// Acquire the per-phone dispatch lock. Returns { acquired: true, token }
// to the winner; { acquired: false, token: null } to everyone else.
// Stale locks are deleted first; the insert is retried once so a lock
// that expired between the delete and the insert does not cause a
// spurious loss. `now` is injectable for tests; production passes none.
async function acquireDispatchLock(pool, phone, { now = new Date(), ttlMs = DISPATCH_LOCK_TTL_MS } = {}) {
  if (!phone) throw new Error('acquireDispatchLock requires a phone');
  const token = crypto.randomUUID();
  const staleCutoff = formatTs(new Date(now.getTime() - ttlMs));
  const acquiredAt = formatTs(now);
  for (let attempt = 0; attempt < 2; attempt++) {
    await pool.query(
      'DELETE FROM whatsapp_automation_dispatch_lock WHERE acquired_at < ?',
      [staleCutoff],
    );
    const [res] = await pool.query(
      'INSERT IGNORE INTO whatsapp_automation_dispatch_lock (phone, token, acquired_at) VALUES (?, ?, ?)',
      [phone, token, acquiredAt],
    );
    if (Number(res?.affectedRows || 0) === 1) return { acquired: true, token };
  }
  return { acquired: false, token: null };
}

// Release a dispatch lock, but ONLY the row carrying our token — a
// worker can never release another worker's lock (e.g. after a stale
// lock was reaped and re-acquired mid-send). Best-effort: returns false
// when there was nothing of ours to release.
async function releaseDispatchLock(pool, phone, token) {
  if (!phone || !token) return false;
  const [res] = await pool.query(
    'DELETE FROM whatsapp_automation_dispatch_lock WHERE phone = ? AND token = ?',
    [phone, token],
  );
  return Number(res?.affectedRows || 0) === 1;
}

module.exports = {
  RATE_LIMIT_MAX,
  RATE_LIMIT_WINDOW_MS,
  DISPATCH_LOCK_TTL_MS,
  reserveReplyAttempt,
  acquireDispatchLock,
  releaseDispatchLock,
};
