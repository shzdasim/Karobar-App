// City Pharmacy customer app — Firebase order watcher (Phase 2,
// 2026-12-16). The PC side of the customer relay, bookerWatcher
// pattern: the Android app creates a customer_orders doc
// (relay_status 'pending', uid = its anonymous-auth uid); this
// watcher imports it through the same idempotent
// importCustomerOrder() the desk import endpoint uses, writes the
// customer_order_status doc the app listens on, and stamps
// relay_status imported/failed back onto the order doc. Phone and
// server never talk directly.
//
// Handling is strictly sequential (promise chain): two docs with the
// same idempotency_key (double-tap, retry) import one at a time and
// the second replays the first — never two desk orders.
//
// Failure policy:
// - Validation rejection (OrderError 4xx): the order can never import
//   as-is, so it is stamped relay_status 'failed' with the code +
//   customer-readable message, and a status doc with status 'failed'
//   is written so the app can tell the customer why. EXCEPT
//   ordering_disabled: that is the shop's kill switch, not the
//   customer's fault — the doc stays pending and is retried, so
//   orders placed while ordering was off import when it turns on
//   instead of being lost.
// - Transient failure (DB/Firebase down): doc stays pending, retried
//   with capped backoff. Nothing is ever stamped failed on a guess.
//
// Start rule: resolveRelayMode() === 'firebase' (CUSTOMER_APP_RELAY
// =firebase, or unset with the shop Firebase project configured —
// like the Booker watcher). CUSTOMER_APP_RELAY=file never starts it.
'use strict';

const { pool } = require('../db');
const svc = require('./customerAppOrders');
const customerAppSettings = require('./customerAppSettings');
const { FirebaseRelayAdapter, resolveRelayMode } = require('./customerAppRelay');
const { buildStatusDoc } = require('./customerAppStatus');
const rxFiles = require('./customerAppPrescriptions');
const otpService = require('./customerAppOtp');
const feedbackService = require('./customerAppFeedback');

const RETRY_BASE_MS = 30 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;

let started = false;
let unsubscribe = null;
let unsubscribeFeedback = null;
let activeRelay = null;
// Health surfaced to Settings + Online Orders desk (2026-12-18: an
// order sat pending in Firestore while the desk showed 0 and nothing
// anywhere said why). Every failure path below stamps this; the UI
// reads it via getWatcherHealth(). Console-only errors are banned
// for relay failures from here on.
const health = {
  listener_error: null, listener_error_at: null,
  last_import_at: null, last_import_reference: null,
  last_error: null, last_error_at: null,
  held: {}, // docId -> reason (ordering_disabled / transient / ...)
  restart_attempts: 0,
  last_start_attempt_at: null, last_started_at: null, last_start_reason: null,
};
let restartTimer = null;
let startArgs = null; // { relay, deps } for listener-error restart
let startingPromise = null; // concurrent ensure/start share one attempt
let supervisorTimer = null;

function stampError(message) {
  health.last_error = String(message || 'unknown error');
  health.last_error_at = new Date().toISOString();
}

function getWatcherHealth() {
  return {
    started,
    listener_error: health.listener_error,
    listener_error_at: health.listener_error_at,
    last_import_at: health.last_import_at,
    last_import_reference: health.last_import_reference,
    last_error: health.last_error,
    last_error_at: health.last_error_at,
    held_count: Object.keys(health.held).length,
    held_reasons: { ...health.held },
    restart_attempts: health.restart_attempts,
    last_start_attempt_at: health.last_start_attempt_at,
    last_started_at: health.last_started_at,
    last_start_reason: health.last_start_reason,
  };
}
const retryTimers = new Map(); // docId -> timer
const retryAttempts = new Map(); // docId -> count

function isWatcherStarted() {
  return started;
}

function scheduleRetry(docId, relay, deps) {
  if (retryTimers.has(docId)) return;
  const attempt = (retryAttempts.get(docId) || 0) + 1;
  retryAttempts.set(docId, attempt);
  const delay = Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS);
  const timer = setTimeout(() => {
    retryTimers.delete(docId);
    // Re-fetch through the queue read: only still-pending docs retry.
    relay.readOrderQueue()
      .then((docs) => {
        const doc = docs.find((d) => d.doc_id === docId);
        if (doc) return handleOrderData(doc, relay, deps);
        retryAttempts.delete(docId);
        return undefined;
      })
      .catch((e) => {
        console.error('[customer-app] order retry failed:', e.message);
        scheduleRetry(docId, relay, deps);
      });
  }, delay);
  if (timer.unref) timer.unref();
  retryTimers.set(docId, timer);
}

function clearRetry(docId) {
  const timer = retryTimers.get(docId);
  if (timer) clearTimeout(timer);
  retryTimers.delete(docId);
  retryAttempts.delete(docId);
}

// Import one pending order doc. `data` is the Firestore doc body plus
// doc_id. deps are injectable for tests; production defaults are the
// real settings/import. Returns a small outcome object; never throws
// for order-level failures (the chain must keep moving).
async function handleOrderData(data, relay, deps = {}) {
  const docId = data?.doc_id;
  if (!docId || data.relay_status !== 'pending') {
    return { outcome: 'skipped' };
  }
  const getSettings = deps.getSettings || (() => customerAppSettings.getSettings());
  const importOrder = deps.importOrder
    || ((payload, actor) => svc.importCustomerOrder(pool, payload, actor));

  let settings;
  try {
    settings = await getSettings();
  } catch (e) {
    console.error('[customer-app] settings read failed, order held pending:', e.message);
    health.held[docId] = 'settings-unavailable';
    stampError(`settings read failed: ${e.message}`);
    scheduleRetry(docId, relay, deps);
    return { outcome: 'held', reason: 'settings-unavailable' };
  }
  if (!settings.ordering_enabled) {
    // Kill switch: hold, do not fail. Retried until ordering opens.
    health.held[docId] = 'ordering_disabled';
    scheduleRetry(docId, relay, deps);
    return { outcome: 'held', reason: 'ordering_disabled' };
  }

  // Relay bookkeeping fields are not part of the order payload.
  // Android writes { relay_status, uid, payload: { ...order } }; the
  // flat shape (order fields at doc root) is also accepted so older
  // docs/tests keep importing. Nested payload wins when present.
  const {
    doc_id: _docId, relay_status: _rs, relay_updated_at: _ru,
    uid, created_at: _createdAt, payload: nestedPayload, ...flatPayload
  } = data;
  const payload = (nestedPayload && typeof nestedPayload === 'object')
    ? nestedPayload
    : flatPayload;

  let result;
  try {
    result = await importOrder(payload, {
      userId: null, terminalId: null, source: 'firebase-relay',
      relayUid: uid || null,
    });
  } catch (e) {
    if (e instanceof svc.OrderError || (e.status && e.code)) {
      if (e.code === 'ordering_disabled') {
        scheduleRetry(docId, relay, deps);
        return { outcome: 'held', reason: 'ordering_disabled' };
      }
      // Permanent validation failure: stamp it and tell the app.
      try {
        await relay.writeOrderStatus(null, {
          v: 1,
          reference: null,
          idempotency_key: payload.idempotency_key || null,
          uid: uid || null,
          status: 'failed',
          error_code: e.code,
          error_message: e.message,
        });
        await relay.updateOrderDoc(docId, {
          relay_status: 'failed',
          relay_error_code: e.code,
          relay_error: e.message,
          failed_at: new Date().toISOString(),
        });
      } catch (stampErr) {
        console.error('[customer-app] could not stamp failed order:',
          stampErr.message);
        scheduleRetry(docId, relay, deps);
        return { outcome: 'held', reason: 'stamp-failed' };
      }
      clearRetry(docId);
      delete health.held[docId];
      stampError(`order rejected at import: ${e.code} — ${e.message}`);
      console.log(`[customer-app] order doc ${docId} rejected at import: ${e.code}`);
      return { outcome: 'failed', code: e.code };
    }
    console.error('[customer-app] order import failed (held pending):', e.message);
    health.held[docId] = 'transient-import-failure';
    stampError(`order import failed: ${e.message}`);
    scheduleRetry(docId, relay, deps);
    return { outcome: 'held', reason: 'transient' };
  }

  // Prescription files: pull the bytes from Firebase Storage (Admin
  // SDK, deps.storage mockable in tests) into local storage now, so
  // the desk can view them without waiting on Firebase later. The
  // order is already imported and HELD until a pharmacist accepts,
  // so a download failure never loses or dispenses anything: the
  // doc stays pending and the retry replays the import idempotently
  // and re-attempts only the missing files.
  let prescriptionDownload = null;
  if ((result.prescription_files || []).length && result.id) {
    try {
      const loadedForRx = await svc.loadCustomerOrder(pool, result.id);
      const download = deps.downloadPrescriptions
        || ((order) => rxFiles.ensureLocalPrescriptionFiles(
          order, { storage: deps.storage }));
      prescriptionDownload = await download(loadedForRx.order);
    } catch (e) {
      prescriptionDownload = { downloaded: 0, failed: result.prescription_files.length };
      console.error('[customer-app] prescription download failed '
        + '(order held, will retry):', e.message);
    }
    if (prescriptionDownload.failed > 0) {
      try {
        const loaded = await svc.loadCustomerOrder(pool, result.id).catch(() => null);
        const doc = buildStatusDoc(
          loaded ? svc.serializeCustomerOrder(loaded.order, loaded.items, null) : result,
          loaded?.order || {
            idempotency_key: payload.idempotency_key, relay_uid: uid || null,
          });
        await relay.writeOrderStatus(result.reference, doc);
      } catch (e) {
        console.error('[customer-app] status write failed:', e.message);
      }
      scheduleRetry(docId, relay, deps);
      return {
        outcome: 'imported-prescription-pending',
        reference: result.reference,
        already_submitted: Boolean(result.already_submitted),
        prescription_download: prescriptionDownload,
      };
    }
  }

  clearRetry(docId);
  // Status doc first (the app is listening on it), then the stamp.
  // Either failing leaves the order safely imported on the desk; the
  // doc stays pending and a retry replays idempotently.
  try {
    const loaded = result.id
      ? await svc.loadCustomerOrder(pool, result.id).catch(() => null) : null;
    const doc = buildStatusDoc(
      loaded ? svc.serializeCustomerOrder(loaded.order, loaded.items, null) : result,
      loaded?.order || {
        idempotency_key: payload.idempotency_key, relay_uid: uid || null,
      });
    await relay.writeOrderStatus(result.reference, doc);
    await relay.updateOrderDoc(docId, {
      relay_status: 'imported',
      reference: result.reference,
      already_submitted: Boolean(result.already_submitted),
      imported_at: new Date().toISOString(),
    });
  } catch (e) {
    console.error('[customer-app] order imported but relay stamp failed '
      + '(will replay):', e.message);
    scheduleRetry(docId, relay, deps);
    return { outcome: 'imported-unstamped', reference: result.reference };
  }
  delete health.held[docId];
  health.last_import_at = new Date().toISOString();
  health.last_import_reference = result.reference;
  console.log(`[customer-app] order ${result.reference} imported from relay`
    + (result.already_submitted ? ' (idempotent replay)' : ''));
  return {
    outcome: 'imported', reference: result.reference,
    already_submitted: Boolean(result.already_submitted),
    ...(prescriptionDownload
      ? { prescription_download: prescriptionDownload } : {}),
  };
}

// Import one pending feedback doc (Phase 4). Same failure policy as
// orders: validation rejection stamps failed (it can never import
// as-is); transient failure leaves it pending for the next drain /
// listener replay. Feedback never blocks or fails order handling.
async function handleFeedbackData(data, relay, deps = {}) {
  const docId = data?.doc_id;
  if (!docId || data.relay_status !== 'pending') {
    return { outcome: 'skipped' };
  }
  const importFeedback = deps.importFeedback
    || ((doc) => feedbackService.importFeedback(pool, doc, {
      normalizePhone: svc.normalizePhone,
    }));
  let result;
  try {
    result = await importFeedback(data);
  } catch (e) {
    if (e instanceof feedbackService.FeedbackError || e.status === 422) {
      try {
        if (typeof relay.updateFeedbackDoc === 'function') {
          await relay.updateFeedbackDoc(docId, {
            relay_status: 'failed',
            relay_error: e.message,
            failed_at: new Date().toISOString(),
          });
        }
      } catch (stampErr) {
        console.error('[customer-app] could not stamp failed feedback:',
          stampErr.message);
        return { outcome: 'held', reason: 'stamp-failed' };
      }
      stampError(`feedback rejected at import: ${e.message}`);
      return { outcome: 'failed', code: e.code || 'feedback_invalid' };
    }
    console.error('[customer-app] feedback import failed (held pending):',
      e.message);
    stampError(`feedback import failed: ${e.message}`);
    return { outcome: 'held', reason: 'transient' };
  }
  try {
    if (typeof relay.updateFeedbackDoc === 'function') {
      await relay.updateFeedbackDoc(docId, {
        relay_status: 'imported',
        feedback_id: result.feedback.id,
        already_submitted: Boolean(result.already_submitted),
        imported_at: new Date().toISOString(),
      });
    }
  } catch (e) {
    console.error('[customer-app] feedback imported but relay stamp failed '
      + '(will replay):', e.message);
    return { outcome: 'imported-unstamped', feedback_id: result.feedback.id };
  }
  console.log(`[customer-app] feedback #${result.feedback.id} imported from relay`
    + (result.already_submitted ? ' (idempotent replay)' : ''));
  return {
    outcome: 'imported', feedback_id: result.feedback.id,
    already_submitted: Boolean(result.already_submitted),
  };
}

async function startCustomerAppWatcher(args = {}) {
  if (started) return true;
  if (startingPromise) return startingPromise;
  startingPromise = doStartCustomerAppWatcher(args)
    .finally(() => { startingPromise = null; });
  return startingPromise;
}

// Idempotent desired-state entry point: every trigger that means
// "Firebase may now be usable" calls this — boot, Bookers-page config
// save, ordering toggled ON, catalogue publish, Settings page load,
// supervisor tick, manual restart. 2026-12-18 root cause: start was
// single-shot at boot/config-save; one failure (or config appearing
// after boot in a build without the save-restart) left started=false
// forever, orders pending in Firestore, desk at 0, no retry, no
// button. ensure* + supervisor make "config present but watcher
// down" a transient, self-healing state instead of a stranded one.
async function ensureCustomerAppWatcher(args = {}, reason = 'ensure') {
  if (started) return true;
  return startCustomerAppWatcher({ ...args, reason });
}

async function restartCustomerAppWatcher(args = {}) {
  const keepArgs = (args.relay || args.deps) ? args : (startArgs || {});
  stopCustomerAppWatcher({ keepSupervisor: true });
  return startCustomerAppWatcher({ ...keepArgs, reason: 'manual-restart' });
}

// Periodic self-heal: if Firebase config exists and the watcher is
// down for any reason, start it. No-op in file-relay mode.
function startCustomerAppWatcherSupervisor(intervalMs = 60 * 1000) {
  if (supervisorTimer) return supervisorTimer;
  supervisorTimer = setInterval(() => {
    if (!started) {
      ensureCustomerAppWatcher({}, 'supervisor').catch((e) => {
        stampError(`relay watcher supervisor start failed: ${e.message}`);
      });
    }
  }, intervalMs);
  if (supervisorTimer.unref) supervisorTimer.unref();
  return supervisorTimer;
}

function stopCustomerAppWatcherSupervisor() {
  if (supervisorTimer) { clearInterval(supervisorTimer); supervisorTimer = null; }
}

async function doStartCustomerAppWatcher({ relay = null, deps = {}, reason = 'start' } = {}) {
  if (started) return true;
  startArgs = { relay, deps };
  health.last_start_attempt_at = new Date().toISOString();
  health.last_start_reason = reason;
  if (!relay && resolveRelayMode() !== 'firebase') {
    stampError('relay watcher not started — file relay mode '
      + '(Firebase not configured on the Bookers page)');
    console.log('[customer-app] relay watcher not started — file relay mode '
      + '(configure Firebase on the Bookers page or set CUSTOMER_APP_RELAY=firebase)');
    return false;
  }
  const adapter = relay || new FirebaseRelayAdapter();
  let chain = Promise.resolve();
  const enqueue = (data) => {
    chain = chain
      .then(() => handleOrderData(data, adapter, deps))
      .catch((e) => console.error('[customer-app] order handler error:', e.message));
    return chain;
  };
  try {
    unsubscribe = await adapter.watchPendingOrders((docSnap) => {
      enqueue({ doc_id: docSnap.id, ...(docSnap.data() || {}) });
    }, (err) => {
      console.error('[customer-app] relay listener error:', err.message);
      health.listener_error = err.message;
      health.listener_error_at = new Date().toISOString();
      stampError(`relay listener error: ${err.message}`);
      scheduleWatcherRestart();
    });
  } catch (e) {
    console.error('[customer-app] relay watcher failed to start:', e.message);
    stampError(`relay watcher failed to start: ${e.message}`);
    scheduleWatcherRestart();
    return false;
  }
  activeRelay = adapter;
  started = true;
  health.listener_error = null;
  health.listener_error_at = null;
  health.last_started_at = new Date().toISOString();
  console.log(`[customer-app] relay watcher started (collection customer_orders, ${reason})`);
  // Drain anything already pending (e.g. Malik's stuck order): the
  // listener's initial 'added' events normally cover this, but an
  // explicit queue read makes start-import guaranteed and testable.
  // Idempotent import makes double-delivery harmless.
  if (typeof adapter.readOrderQueue === 'function') {
    adapter.readOrderQueue()
      .then((docs) => { docs.forEach((doc) => enqueue(doc)); })
      .catch((e) => {
        stampError(`pending order drain failed: ${e.message}`);
        console.error('[customer-app] pending order drain failed:', e.message);
      });
  }
  // Feedback listener + drain (Phase 4): best-effort beside orders —
  // a feedback listener failure must never take order import down.
  if (typeof adapter.watchPendingFeedback === 'function') {
    try {
      unsubscribeFeedback = await adapter.watchPendingFeedback((docSnap) => {
        const doc = { doc_id: docSnap.id, ...(docSnap.data() || {}) };
        chain = chain
          .then(() => handleFeedbackData(doc, adapter, deps))
          .catch((e) => console.error(
            '[customer-app] feedback handler error:', e.message));
      }, (err) => {
        console.error('[customer-app] feedback listener error:', err.message);
        stampError(`feedback listener error: ${err.message}`);
      });
    } catch (e) {
      console.error('[customer-app] feedback watcher failed to start:',
        e.message);
      stampError(`feedback watcher failed to start: ${e.message}`);
    }
  }
  if (typeof adapter.readFeedbackQueue === 'function') {
    adapter.readFeedbackQueue()
      .then((docs) => {
        docs.forEach((doc) => {
          chain = chain
            .then(() => handleFeedbackData(doc, adapter, deps))
            .catch((e) => console.error(
              '[customer-app] feedback handler error:', e.message));
        });
      })
      .catch((e) => {
        stampError(`pending feedback drain failed: ${e.message}`);
        console.error('[customer-app] pending feedback drain failed:',
          e.message);
      });
  }
  if (!relay || deps.otp) {
    try {
      const otpDeps = { ...(deps.otp || {}) };
      if (!otpDeps.db && relay) otpDeps.db = await adapter.resolveDb();
      await otpService.startCustomerOtpWatcher(otpDeps);
    } catch (e) {
      console.error('[customer-otp] watcher failed to start:', e.message);
      stampError(`OTP watcher failed to start: ${e.message}`);
    }
  }
  return true;
}

function scheduleWatcherRestart() {
  if (restartTimer) return;
  health.restart_attempts += 1;
  const delay = Math.min(RETRY_BASE_MS * 2 ** (health.restart_attempts - 1), RETRY_MAX_MS);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    const args = startArgs || {};
    // Tear down the dead listener without wiping held-order retries.
    if (unsubscribe) { try { unsubscribe(); } catch { /* gone */ } unsubscribe = null; }
    if (unsubscribeFeedback) {
      try { unsubscribeFeedback(); } catch { /* gone */ }
      unsubscribeFeedback = null;
    }
    started = false;
    activeRelay = null;
    startCustomerAppWatcher(args).catch((e) => {
      stampError(`relay watcher restart failed: ${e.message}`);
      scheduleWatcherRestart();
    });
  }, delay);
  if (restartTimer.unref) restartTimer.unref();
}

function stopCustomerAppWatcher({ keepSupervisor = false } = {}) {
  if (!keepSupervisor) stopCustomerAppWatcherSupervisor();
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  startArgs = null;
  otpService.stopCustomerOtpWatcher();
  if (unsubscribe) {
    try { unsubscribe(); } catch { /* already gone */ }
    unsubscribe = null;
  }
  if (unsubscribeFeedback) {
    try { unsubscribeFeedback(); } catch { /* already gone */ }
    unsubscribeFeedback = null;
  }
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
  retryAttempts.clear();
  activeRelay = null;
  started = false;
}

module.exports = {
  startCustomerAppWatcher,
  ensureCustomerAppWatcher,
  restartCustomerAppWatcher,
  startCustomerAppWatcherSupervisor,
  stopCustomerAppWatcherSupervisor,
  stopCustomerAppWatcher,
  isWatcherStarted,
  getWatcherHealth,
  handleOrderData,
  handleFeedbackData,
};
