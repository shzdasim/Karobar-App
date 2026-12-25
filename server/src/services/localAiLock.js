'use strict';
// Single-flight lock for local AI models (2026-12-25 WhatsApp bot
// Phase 1). Smart OCR help (MiniCPM) and the WhatsApp reply assistant
// (Qwen) must NEVER be resident together on a shop PC: one model at a
// time, whoever holds this lock. The WhatsApp model is the polite
// tenant — it only try-acquires and falls back to a deterministic
// template when the lock is busy, and Smart OCR may preempt it
// (registered callback kills the chat sidecar, freeing its RAM)
// because an invoice exception is a staff-waiting job while a chat
// draft can always use the template.
let holder = null;
const preemptors = new Map();

function current() { return holder; }

function tryAcquire(owner) {
  if (holder === owner) return true;
  if (holder) return false;
  holder = owner;
  return true;
}

function release(owner) {
  if (holder === owner) holder = null;
}

// Register how to evict `owner` (e.g. kill its sidecar process).
// The callback must release the lock itself once the process is gone.
function registerPreemptor(owner, fn) {
  if (typeof fn === 'function') preemptors.set(owner, fn);
}

// Acquire, preempting the current holder when it registered an
// eviction callback. Returns true when the lock is ours. Never waits
// unboundedly: preemption gets a short deadline, then we report busy
// and the caller fails soft (template / manual review).
async function acquireWithPreempt(owner, { timeoutMs = 15000 } = {}) {
  if (tryAcquire(owner)) return true;
  const evict = preemptors.get(holder);
  if (!evict) return false;
  try { await evict(); } catch (_) { /* eviction failure = still busy */ }
  const deadline = Date.now() + timeoutMs;
  while (holder && holder !== owner && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  return tryAcquire(owner);
}

module.exports = { current, tryAcquire, release, registerPreemptor, acquireWithPreempt };
