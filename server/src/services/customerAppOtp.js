// City Pharmacy customer app — WhatsApp OTP service (desktop side).
//
// The shop PC is the OTP authority: the Android app never sees a code
// except on WhatsApp, and Firestore never holds a plain code anywhere.
//
// Contract (Firestore, same shop Firebase project as the relay):
//   customer_otp_requests/{requestId}   client-created, own-doc read
//     client writes: { uid, phone_e164, purpose: 'register'|'reset',
//                      status: 'pending', created_at }
//     client attempt: update { attempt_hash, attempt_at } where
//                      attempt_hash = sha256hex(requestId + ':' + code)
//     desktop stamps: status sent|failed|verified|wrong|expired|locked,
//                      customer_message, sent_at, expires_at,
//                      attempts_left, error_code, retry_after_seconds,
//                      verified_at, and (reset only) reset_token.
//   customer_otp_secrets/{requestId}    Admin SDK only — security
//     rules deny every client read/write.
//     { expected_hash (same sha256 formula), expires_at, attempts,
//       uid, phone, purpose, account_uid, created_at }
//   customer_profiles/{uid}             phone_verified_at merged in
//                                       on register verify.
//
// Flow:
//   pending -> validate -> rate-limit -> secret doc -> WhatsApp send
//           -> sent (or failed + customer_message; secret deleted)
//   sent|wrong + attempt_hash -> compare hashes (constant time)
//           -> verified | wrong (attempts_left) | expired | locked
//   register verified: Admin custom claims merged
//     { wa_phone_verified: true, wa_phone } + profile phone_verified_at.
//     The client must force-refresh its ID token to pick the claims up;
//     firestore.rules then accept wa_phone (or legacy phone_number).
//   reset verified: createCustomToken(account_uid) written as
//     reset_token on the request doc (own-doc read); the client signs
//     in with it, sets a new password, and clears reset_token. The
//     secret is deleted either way — a code verifies exactly once.
//
// Validation:
//   register: the Auth user `uid` must exist and its email must be the
//     synthetic email for phone_e164 (digits@phone.citypharmacy.app,
//     AuthValidation.syntheticEmail on Android) — a client cannot get
//     a code sent for, or verified onto, someone else's number.
//   reset: an account must exist for the number (synthetic email, or
//     legacy Firebase Phone Auth phone_number).
//
// Limits: 60s cooldown per phone after a send, max 5 sends/hour/phone
// (counted from sent_at stamps on the request docs, so they survive a
// desktop restart), code expiry 5 minutes, max 5 attempts. A pending
// request older than 10 minutes (shop computer was offline) is expired
// instead of sending a code nobody is waiting for any more.
//
// Idempotency: handling re-reads the request doc fresh and is strictly
// sequential (promise chain, customerAppWatcher pattern). A request
// with a secret doc is never re-sent: pending + secret means a crash
// interrupted the send, so it is stamped failed (request a new code)
// rather than risking a second WhatsApp message. Attempts are deduped
// on (attempt_hash, attempt_at) via last_attempt_* stamps, so listener
// replays and restarts never burn an extra attempt, while re-entering
// a code (new attempt_at) counts again.
//
// The plain code exists only in memory and in the WhatsApp message.
// It is never written to Firestore, never logged, and the WhatsApp DB
// record body is redacted via sendWhatsAppMessage({ sensitive: true }).
// attempt_hash is cleared from the request doc once processed (a hash
// of a 6-digit code is brute-forceable by anyone who can read it).
//
// Start rule: with the customer relay watcher, firebase mode only
// (customerAppWatcher.startCustomerAppWatcher). File-relay shops never
// start it. Transient failures (Firestore/Auth down) hold the request
// and retry with backoff; nothing is stamped failed on a guess.
'use strict';

const crypto = require('crypto');

const COLLECTIONS = {
  requests: 'customer_otp_requests',
  secrets: 'customer_otp_secrets',
  profiles: 'customer_profiles',
};
const CODE_TTL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const COOLDOWN_MS = 60 * 1000;
const MAX_SENDS_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;
const STALE_PENDING_MS = 10 * 60 * 1000;
const RETRY_BASE_MS = 30 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;
const PHONE_E164_RE = /^\+923\d{9}$/;
const HASH_RE = /^[0-9a-f]{64}$/;

const MESSAGES = {
  sent: 'We sent a 6-digit code to your WhatsApp. Enter it within 5 minutes.',
  whatsappDown: 'We could not send the code because the shop WhatsApp is '
    + 'disconnected or the shop computer is offline. Please try again in '
    + 'a few minutes, or call City Pharmacy.',
  desktopOffline: 'This code request expired because the shop computer '
    + 'was offline. Please request a new code.',
  invalidPhone: 'Enter a valid Pakistani mobile number (e.g. 0300 1234567).',
  registerMismatch: 'This mobile number does not match your account. '
    + 'Please check the number and try again.',
  resetNoAccount: 'No account was found for this mobile number. '
    + 'Please register first, or check the number.',
  interrupted: 'We could not confirm that your code was sent. '
    + 'Please request a new code.',
  wrong: 'That code is not correct. Please check WhatsApp and try again.',
  expired: 'That code has expired. Please request a new code.',
  locked: 'Too many wrong attempts. Please request a new code.',
  verifiedRegister: 'Your mobile number is verified.',
  verifiedReset: 'Code verified. You can now set a new password.',
};

function syntheticEmail(phoneE164) {
  return `${String(phoneE164).replace(/\D/g, '')}@phone.citypharmacy.app`;
}

function hashOtp(requestId, code) {
  return crypto.createHash('sha256').update(`${requestId}:${code}`).digest('hex');
}

function generateCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function otpMessage(code, purpose) {
  const what = purpose === 'reset'
    ? 'password reset code' : 'verification code';
  return `City Pharmacy: your ${what} is ${code}. `
    + 'It expires in 5 minutes. Do not share this code with anyone.';
}

// created_at / attempt_at / expires_at may be ISO strings (Android
// Instant.toString()), Firestore Timestamps, or epoch ms.
function toMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value.toDate === 'function') return value.toDate().getTime();
  if (typeof value.seconds === 'number') {
    return value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6);
  }
  return null;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

function isNotFound(err) {
  return err?.code === 'auth/user-not-found'
    || err?.code === 'auth/invalid-uid';
}

function hashesEqual(a, b) {
  if (!HASH_RE.test(String(a || '')) || !HASH_RE.test(String(b || ''))) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

// deps: { db, auth, sendWhatsAppMessage, now, generateCode, logger,
//         retryBaseMs } — db/auth/send injectable for tests; production
// defaults resolve lazily (bookerFirebase Admin app + whatsappAgent)
// so requiring this module never loads the DB pool or Firebase.
function createCustomerOtpService(deps = {}) {
  const now = deps.now || (() => Date.now());
  const makeCode = deps.generateCode || generateCode;
  const log = deps.logger || console;
  const retryBaseMs = deps.retryBaseMs ?? RETRY_BASE_MS;

  let started = false;
  let unsubscribe = null;
  let chain = Promise.resolve();
  const retryTimers = new Map();
  const retryAttempts = new Map();

  async function resolveDb() {
    if (deps.db) return typeof deps.db === 'function' ? deps.db() : deps.db;
    const bookerFirebase = require('./bookerFirebase');
    const db = await bookerFirebase.ensureDb();
    if (!db) {
      throw Object.assign(
        new Error(bookerFirebase.getInitError()
          || 'Firebase is not configured for the customer app.'),
        { code: 'CUSTOMER_APP_OTP_NOT_CONFIGURED', status: 503 });
    }
    return db;
  }

  async function resolveAuth() {
    if (deps.auth) return typeof deps.auth === 'function' ? deps.auth() : deps.auth;
    return require('./bookerFirebase').ensureAuth();
  }

  function resolveSend() {
    if (deps.sendWhatsAppMessage) return deps.sendWhatsAppMessage;
    return require('./whatsappAgent').sendWhatsAppMessage;
  }

  function scheduleRetry(requestId) {
    if (retryTimers.has(requestId) || retryBaseMs <= 0) return;
    const attempt = (retryAttempts.get(requestId) || 0) + 1;
    retryAttempts.set(requestId, attempt);
    const delay = Math.min(retryBaseMs * 2 ** (attempt - 1), RETRY_MAX_MS);
    const timer = setTimeout(() => {
      retryTimers.delete(requestId);
      enqueue(requestId);
    }, delay);
    if (timer.unref) timer.unref();
    retryTimers.set(requestId, timer);
  }

  function clearRetry(requestId) {
    const timer = retryTimers.get(requestId);
    if (timer) clearTimeout(timer);
    retryTimers.delete(requestId);
    retryAttempts.delete(requestId);
  }

  async function stamp(db, requestId, patch) {
    await db.collection(COLLECTIONS.requests).doc(requestId)
      .set({ ...patch, updated_at: iso(now()) }, { merge: true });
  }

  async function failRequest(db, requestId, errorCode, customerMessage, extra = {}) {
    await stamp(db, requestId, {
      status: 'failed',
      error_code: errorCode,
      customer_message: customerMessage,
      ...extra,
    });
    return { outcome: 'failed', code: errorCode };
  }

  // Sends in the last hour for this phone, from sent_at stamps.
  async function recentSends(db, phone, nowMs) {
    const snap = await db.collection(COLLECTIONS.requests)
      .where('phone_e164', '==', phone).get();
    const sentAts = [];
    snap.forEach((doc) => {
      const ms = toMs(doc.data()?.sent_at);
      if (ms != null && ms > nowMs - HOUR_MS && ms <= nowMs) sentAts.push(ms);
    });
    return sentAts.sort((a, b) => a - b);
  }

  async function handlePending(db, auth, requestId, req) {
    const nowMs = now();
    const phone = String(req.phone_e164 || '');
    const purpose = req.purpose;
    const uid = String(req.uid || '');

    if (!PHONE_E164_RE.test(phone) || !uid
        || (purpose !== 'register' && purpose !== 'reset')) {
      return failRequest(db, requestId, 'invalid_request',
        !PHONE_E164_RE.test(phone) ? MESSAGES.invalidPhone
          : 'This code request is not valid. Please try again.');
    }

    // Shop computer was offline: nobody is waiting for this code now.
    const createdMs = toMs(req.created_at);
    if (createdMs != null && nowMs - createdMs > STALE_PENDING_MS) {
      await stamp(db, requestId, {
        status: 'expired',
        error_code: 'desktop_offline',
        customer_message: MESSAGES.desktopOffline,
      });
      return { outcome: 'expired', code: 'desktop_offline' };
    }

    // Never re-send a request that already has a secret: a crash
    // interrupted it after the secret write, and the WhatsApp message
    // may already have gone out. Stamp failed; a fresh request (after
    // the cooldown, counted from the secret) is the safe path.
    const secretRef = db.collection(COLLECTIONS.secrets).doc(requestId);
    const existingSecret = await secretRef.get();
    if (existingSecret.exists) {
      const secretCreated = toMs(existingSecret.data()?.created_at);
      return failRequest(db, requestId, 'send_interrupted',
        MESSAGES.interrupted,
        secretCreated != null ? { sent_at: iso(secretCreated) } : {});
    }

    // Validate the account behind the number.
    let accountUid = null;
    try {
      if (purpose === 'register') {
        const user = await auth.getUser(uid);
        if (!user || user.email !== syntheticEmail(phone)) {
          return failRequest(db, requestId, 'phone_mismatch',
            MESSAGES.registerMismatch);
        }
        accountUid = uid;
      } else {
        let user = null;
        try {
          user = await auth.getUserByEmail(syntheticEmail(phone));
        } catch (e) {
          if (!isNotFound(e)) throw e;
        }
        if (!user && typeof auth.getUserByPhoneNumber === 'function') {
          try {
            user = await auth.getUserByPhoneNumber(phone);
          } catch (e) {
            if (!isNotFound(e)) throw e;
          }
        }
        if (!user) {
          return failRequest(db, requestId, 'account_not_found',
            MESSAGES.resetNoAccount);
        }
        accountUid = user.uid;
      }
    } catch (e) {
      if (isNotFound(e)) {
        return failRequest(db, requestId,
          purpose === 'register' ? 'phone_mismatch' : 'account_not_found',
          purpose === 'register'
            ? MESSAGES.registerMismatch : MESSAGES.resetNoAccount);
      }
      throw e; // transient Auth failure: hold + retry, never guess
    }

    // Rate limits, counted from previous sends to this phone.
    const sentAts = await recentSends(db, phone, nowMs);
    const lastSent = sentAts[sentAts.length - 1];
    if (lastSent != null && nowMs - lastSent < COOLDOWN_MS) {
      const retryAfter = Math.ceil((COOLDOWN_MS - (nowMs - lastSent)) / 1000);
      return failRequest(db, requestId, 'otp_cooldown',
        `Please wait ${retryAfter} seconds before requesting another code.`,
        { retry_after_seconds: retryAfter });
    }
    if (sentAts.length >= MAX_SENDS_PER_HOUR) {
      const retryAfter = Math.max(1,
        Math.ceil((sentAts[0] + HOUR_MS - nowMs) / 1000));
      return failRequest(db, requestId, 'otp_rate_limited',
        'Too many codes requested for this number. '
        + 'Please try again later, or call City Pharmacy.',
        { retry_after_seconds: retryAfter });
    }

    // Secret first, then send, then stamp. The code itself is only in
    // memory and in the WhatsApp message.
    const code = makeCode();
    const expiresMs = nowMs + CODE_TTL_MS;
    await secretRef.set({
      expected_hash: hashOtp(requestId, code),
      expires_at: iso(expiresMs),
      attempts: 0,
      uid,
      phone,
      purpose,
      account_uid: accountUid,
      created_at: iso(nowMs),
    });

    let result;
    try {
      result = await resolveSend()({
        phone,
        message: otpMessage(code, purpose),
        sensitive: true,
      });
    } catch (e) {
      result = { ok: false, status: 'failed', message: e.message };
    }
    if (!result?.ok) {
      // No live code may survive an undelivered send.
      await secretRef.delete().catch(() => {});
      log.log(`[customer-otp] send failed for request ${requestId}: `
        + `${result?.status || 'failed'}`);
      return failRequest(db, requestId, 'whatsapp_unavailable',
        MESSAGES.whatsappDown);
    }

    await stamp(db, requestId, {
      status: 'sent',
      customer_message: MESSAGES.sent,
      sent_at: iso(nowMs),
      expires_at: iso(expiresMs),
      attempts_left: MAX_ATTEMPTS,
      error_code: null,
      retry_after_seconds: null,
    });
    log.log(`[customer-otp] code sent (${purpose}) request ${requestId}`);
    return { outcome: 'sent' };
  }

  async function handleAttempt(db, auth, requestId, req) {
    const nowMs = now();
    const attemptHash = String(req.attempt_hash || '');
    const attemptAt = req.attempt_at ?? null;
    // Listener replay / restart: this exact attempt already counted.
    if (req.last_attempt_hash === attemptHash
        && String(req.last_attempt_at ?? '') === String(attemptAt ?? '')) {
      return { outcome: 'skipped', reason: 'attempt-already-processed' };
    }
    const processed = {
      attempt_hash: null,
      last_attempt_hash: attemptHash,
      last_attempt_at: attemptAt,
    };

    const secretRef = db.collection(COLLECTIONS.secrets).doc(requestId);
    const secretSnap = await secretRef.get();
    if (!secretSnap.exists) {
      await stamp(db, requestId, {
        ...processed,
        status: 'expired',
        error_code: 'code_expired',
        customer_message: MESSAGES.expired,
      });
      return { outcome: 'expired', code: 'no-secret' };
    }
    const secret = secretSnap.data() || {};
    // The attempt must be for the account/number the code was sent to.
    if (secret.uid !== req.uid || secret.phone !== req.phone_e164
        || secret.purpose !== req.purpose) {
      await stamp(db, requestId, {
        ...processed,
        status: 'failed',
        error_code: 'invalid_request',
        customer_message: 'This code request is not valid. Please try again.',
      });
      return { outcome: 'failed', code: 'secret-mismatch' };
    }

    const expiresMs = toMs(secret.expires_at);
    if (expiresMs == null || nowMs > expiresMs) {
      await secretRef.delete().catch(() => {});
      await stamp(db, requestId, {
        ...processed,
        status: 'expired',
        error_code: 'code_expired',
        customer_message: MESSAGES.expired,
      });
      return { outcome: 'expired' };
    }

    const attempts = Number(secret.attempts) || 0;
    if (attempts >= MAX_ATTEMPTS) {
      await secretRef.delete().catch(() => {});
      await stamp(db, requestId, {
        ...processed,
        status: 'locked',
        attempts_left: 0,
        error_code: 'too_many_attempts',
        customer_message: MESSAGES.locked,
      });
      return { outcome: 'locked' };
    }

    if (!hashesEqual(attemptHash, secret.expected_hash)) {
      const nextAttempts = attempts + 1;
      const attemptsLeft = MAX_ATTEMPTS - nextAttempts;
      if (attemptsLeft <= 0) {
        await secretRef.delete().catch(() => {});
        await stamp(db, requestId, {
          ...processed,
          status: 'locked',
          attempts_left: 0,
          error_code: 'too_many_attempts',
          customer_message: MESSAGES.locked,
        });
        return { outcome: 'locked', attempts_left: 0 };
      }
      await secretRef.set({ attempts: nextAttempts }, { merge: true });
      await stamp(db, requestId, {
        ...processed,
        status: 'wrong',
        attempts_left: attemptsLeft,
        error_code: 'wrong_code',
        customer_message: MESSAGES.wrong,
      });
      return { outcome: 'wrong', attempts_left: attemptsLeft };
    }

    // Correct code. Apply the purpose effect BEFORE stamping verified,
    // and only then delete the secret: a transient failure leaves the
    // attempt unprocessed for retry, and replaying the effect is
    // idempotent (claims merge / a fresh custom token).
    if (secret.purpose === 'register') {
      const user = await auth.getUser(secret.account_uid || secret.uid);
      if (!user || user.email !== syntheticEmail(secret.phone)) {
        await secretRef.delete().catch(() => {});
        await stamp(db, requestId, {
          ...processed,
          status: 'failed',
          error_code: 'phone_mismatch',
          customer_message: MESSAGES.registerMismatch,
        });
        return { outcome: 'failed', code: 'phone_mismatch' };
      }
      await auth.setCustomUserClaims(user.uid, {
        ...(user.customClaims || {}),
        wa_phone_verified: true,
        wa_phone: secret.phone,
      });
      await db.collection(COLLECTIONS.profiles).doc(user.uid).set({
        uid: user.uid,
        phone_e164: secret.phone,
        phone_verified_at: iso(nowMs),
        updated_at: iso(nowMs),
      }, { merge: true });
      await secretRef.delete().catch(() => {});
      await stamp(db, requestId, {
        ...processed,
        status: 'verified',
        attempts_left: MAX_ATTEMPTS - attempts,
        error_code: null,
        customer_message: MESSAGES.verifiedRegister,
        verified_at: iso(nowMs),
      });
      log.log(`[customer-otp] register verified request ${requestId}`);
      return { outcome: 'verified', purpose: 'register' };
    }

    const resetToken = await auth.createCustomToken(secret.account_uid);
    await secretRef.delete().catch(() => {});
    await stamp(db, requestId, {
      ...processed,
      status: 'verified',
      attempts_left: MAX_ATTEMPTS - attempts,
      error_code: null,
      customer_message: MESSAGES.verifiedReset,
      verified_at: iso(nowMs),
      reset_token: resetToken,
    });
    log.log(`[customer-otp] reset verified request ${requestId}`);
    return { outcome: 'verified', purpose: 'reset' };
  }

  // Handle one request doc by id (fresh read) or by snapshot data.
  // Never throws for request-level failures; transient failures hold
  // the doc and schedule a retry.
  async function handleRequest(requestId) {
    let db;
    try {
      db = await resolveDb();
      const auth = await resolveAuth();
      const snap = await db.collection(COLLECTIONS.requests)
        .doc(requestId).get();
      if (!snap.exists) return { outcome: 'skipped', reason: 'missing' };
      const req = snap.data() || {};
      let result;
      if (req.status === 'pending') {
        result = await handlePending(db, auth, requestId, req);
      } else if ((req.status === 'sent' || req.status === 'wrong')
          && req.attempt_hash) {
        result = await handleAttempt(db, auth, requestId, req);
      } else {
        return { outcome: 'skipped', reason: `status-${req.status}` };
      }
      clearRetry(requestId);
      return result;
    } catch (e) {
      log.error(`[customer-otp] request ${requestId} held (will retry):`,
        e.message);
      scheduleRetry(requestId);
      return { outcome: 'held', reason: 'transient' };
    }
  }

  function enqueue(requestId) {
    chain = chain
      .then(() => handleRequest(requestId))
      .catch((e) => log.error('[customer-otp] handler error:', e.message));
    return chain;
  }

  async function start() {
    if (started) return true;
    const db = await resolveDb();
    await resolveAuth(); // fail fast: no Auth, no OTP watcher
    unsubscribe = db.collection(COLLECTIONS.requests)
      .where('status', 'in', ['pending', 'sent', 'wrong'])
      .onSnapshot((snap) => {
        snap.docChanges().forEach((ch) => {
          if (ch.type === 'added' || ch.type === 'modified') {
            enqueue(ch.doc.id);
          }
        });
      }, (err) => {
        log.error('[customer-otp] listener error:', err.message);
      });
    started = true;
    log.log('[customer-otp] watcher started (collection '
      + 'customer_otp_requests)');
    return true;
  }

  function stop() {
    if (unsubscribe) {
      try { unsubscribe(); } catch { /* already gone */ }
      unsubscribe = null;
    }
    for (const timer of retryTimers.values()) clearTimeout(timer);
    retryTimers.clear();
    retryAttempts.clear();
    started = false;
  }

  return {
    start,
    stop,
    handleRequest,
    isStarted: () => started,
    // Test/drain helper: resolves when the sequential chain is idle.
    whenIdle: () => chain,
  };
}

// Module singleton used by customerAppWatcher (firebase relay mode).
let singleton = null;

async function startCustomerOtpWatcher(deps = {}) {
  if (singleton?.isStarted()) return true;
  singleton = createCustomerOtpService(deps);
  try {
    return await singleton.start();
  } catch (e) {
    singleton = null;
    throw e;
  }
}

function stopCustomerOtpWatcher() {
  if (singleton) singleton.stop();
  singleton = null;
}

function isCustomerOtpWatcherStarted() {
  return Boolean(singleton?.isStarted());
}

module.exports = {
  COLLECTIONS,
  CODE_TTL_MS,
  MAX_ATTEMPTS,
  COOLDOWN_MS,
  MAX_SENDS_PER_HOUR,
  STALE_PENDING_MS,
  MESSAGES,
  syntheticEmail,
  hashOtp,
  generateCode,
  otpMessage,
  createCustomerOtpService,
  startCustomerOtpWatcher,
  stopCustomerOtpWatcher,
  isCustomerOtpWatcherStarted,
};
