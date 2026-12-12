// Phase 0.4: login throttling — per IP+email bucket with exponential
// backoff. In-memory state is fine for v1 (a restart clears it; the LAN
// threat is online guessing, not a persistent lockout). Accounts are
// never locked permanently: the bucket only delays further attempts and
// a successful login clears it.
//
// Loopback is exempt: the server PC itself (Electron shell, load harness,
// every counter in standalone mode) must never lock itself out, and the
// whole shop may sit behind one NAT IP — the email half of the key keeps
// one cashier's typos from throttling another cashier on the same IP,
// and same-user multi-terminal logins (Phase 0.2) are unaffected because
// only FAILURES count.
const FREE_FAILURES = 5;          // failures allowed before backoff starts
const BASE_DELAY_MS = 1000;       // first throttled wait
const MAX_DELAY_MS = 5 * 60 * 1000;
const BUCKET_TTL_MS = 30 * 60 * 1000;
const MAX_BUCKETS = 10000;

const buckets = new Map(); // `${ip}|${email}` -> { failures, nextAllowedAt, lastSeen }

function isLoopback(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '');
  return s === '127.0.0.1' || s === '::1' || s === 'localhost' || s.startsWith('127.');
}

function keyFor(ip, email) {
  return `${String(ip || 'unknown')}|${String(email || '').trim().toLowerCase()}`;
}

function prune(now) {
  if (buckets.size <= MAX_BUCKETS) return;
  for (const [k, v] of buckets) {
    if (now - v.lastSeen > BUCKET_TTL_MS) buckets.delete(k);
  }
  // Still oversized (flood): drop oldest-inserted until back under cap.
  while (buckets.size > MAX_BUCKETS) {
    buckets.delete(buckets.keys().next().value);
  }
}

// Returns { throttled, retryAfterMs } for an attempt happening now.
function check(ip, email, now = Date.now()) {
  if (isLoopback(ip)) return { throttled: false, retryAfterMs: 0 };
  const b = buckets.get(keyFor(ip, email));
  if (!b) return { throttled: false, retryAfterMs: 0 };
  if (now - b.lastSeen > BUCKET_TTL_MS) {
    buckets.delete(keyFor(ip, email));
    return { throttled: false, retryAfterMs: 0 };
  }
  if (b.failures >= FREE_FAILURES && now < b.nextAllowedAt) {
    return { throttled: true, retryAfterMs: b.nextAllowedAt - now };
  }
  return { throttled: false, retryAfterMs: 0 };
}

// Record a failed attempt. Returns the delay now in force (0 while the
// free failures last) so the caller can audit-log the lockout onset.
function recordFailure(ip, email, now = Date.now()) {
  if (isLoopback(ip)) return 0;
  prune(now);
  const k = keyFor(ip, email);
  let b = buckets.get(k);
  if (!b || now - b.lastSeen > BUCKET_TTL_MS) {
    b = { failures: 0, nextAllowedAt: 0, lastSeen: now };
    buckets.set(k, b);
  }
  b.failures += 1;
  b.lastSeen = now;
  if (b.failures < FREE_FAILURES) return 0;
  const over = b.failures - FREE_FAILURES;
  const delay = Math.min(BASE_DELAY_MS * 2 ** over, MAX_DELAY_MS);
  b.nextAllowedAt = now + delay;
  return delay;
}

function recordSuccess(ip, email) {
  buckets.delete(keyFor(ip, email));
}

function _reset() { buckets.clear(); }

module.exports = {
  FREE_FAILURES,
  BASE_DELAY_MS,
  MAX_DELAY_MS,
  isLoopback,
  check,
  recordFailure,
  recordSuccess,
  _reset,
};
