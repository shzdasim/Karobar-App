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
const orderAlert = require('./customerAppOrderAlert');

const RETRY_BASE_MS = 30 * 1000;
const RETRY_MAX_MS = 5 * 60 * 1000;

let started = false;
let unsubscribe = null;
let unsubscribeFeedback = null;
let unsubscribeReceived = null;
let unsubscribeRxReupload = null;
let activeRelay = null;
// Health surfaced to Settings + Online Orders desk (2026-12-18: an
// order sat pending in Firestore while the desk showed 0 and nothing
// anywhere said why). Every failure path below stamps this; the UI
// reads it via getWatcherHealth(). Console-only errors are banned
// for relay failures from here on.
const health = {
  listener_error: null, listener_error_at: null,
  last_import_at: null, last_import_reference: null,
  last_customer_received_at: null, last_customer_received_reference: null,
  last_error: null, last_error_at: null,
  // Real Firebase contact (probe-proven), not listener registration.
  firebase_state: 'unknown', // healthy | degraded | auth_failed | unknown
  last_successful_contact_at: null, last_probe_at: null,
  last_auto_publish_at: null, last_auto_publish_error: null,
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

function isUnauthenticated(e) {
  try {
    return require('./bookerFirebase').isUnauthenticatedError(e);
  } catch {
    return e?.code === 16 || /UNAUTHENTICATED/i.test(String(e?.message || e || ''));
  }
}

// A proven Firebase round-trip: current health is good, so any stale
// error banner must clear (2026-12-19 screenshot showed a 12:47 AM
// error at 7:55 AM with no way to tell if it still applied).
function markContactSuccess() {
  health.firebase_state = 'healthy';
  health.last_successful_contact_at = new Date().toISOString();
  health.last_error = null;
  health.last_error_at = null;
  health.listener_error = null;
  health.listener_error_at = null;
  health.restart_attempts = 0;
  try { require('./bookerFirebase').markFirebaseSuccess(); } catch { /* mock */ }
}

function markContactFailure(e, label) {
  const unauth = isUnauthenticated(e);
  health.firebase_state = unauth ? 'auth_failed' : 'degraded';
  stampError(unauth
    ? 'Google rejected this computer\'s Firebase key — orders and OTP '
      + 'are paused while the shop system reconnects automatically. If '
      + 'this stays: (1) check the shop PC date/time are automatic, '
      + '(2) Bookers page → Test Connection, (3) if still failing, '
      + 'Firebase Console → Project settings → Service accounts → '
      + 'Generate new private key and save the new key on the Bookers page.'
    : `${label}: ${e.message}`);
  try { require('./bookerFirebase').markFirebaseFailure(e); } catch { /* mock */ }
  return unauth;
}

function getWatcherHealth() {
  return {
    started,
    listener_error: health.listener_error,
    listener_error_at: health.listener_error_at,
    last_import_at: health.last_import_at,
    last_import_reference: health.last_import_reference,
    last_customer_received_at: health.last_customer_received_at,
    last_customer_received_reference: health.last_customer_received_reference,
    last_error: health.last_error,
    last_error_at: health.last_error_at,
    firebase_state: health.firebase_state,
    last_successful_contact_at: health.last_successful_contact_at,
    last_probe_at: health.last_probe_at,
    last_auto_publish_at: health.last_auto_publish_at,
    last_auto_publish_error: health.last_auto_publish_error,
    otp: otpService.getCustomerOtpWatcherHealth(),
    order_alert: orderAlert.getOrderAlertHealth(),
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

// WhatsApp alert to Malik on a newly imported order (shop PC 24/7).
// Fire-and-forget beside import: claim/dedupe/retry live in
// customerAppOrderAlert; a failure stamps health, never the order.
async function alertNewOrder(result, deps) {
  if (!result?.id) return null;
  try {
    const send = deps.sendOrderAlert
      || ((id) => orderAlert.sendOrderAlert(pool, id, deps.orderAlert || {}));
    const outcome = await send(result.id);
    if (outcome?.outcome === 'failed' || outcome?.outcome === 'no-phone') {
      stampError(orderAlert.getOrderAlertHealth().last_alert_error
        || 'Order WhatsApp alert failed — will retry automatically.');
    }
    return outcome;
  } catch (e) {
    stampError(`Order WhatsApp alert failed: ${e.message}`);
    return { outcome: 'failed', error: e.message };
  }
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

  // Prescription files: pull the bytes from the Firestore relay
  // (legacy orders: Firebase Storage; Admin SDK, mockable in tests)
  // into local storage now, so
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
          order, { storage: deps.storage, prescriptionRelay: deps.prescriptionRelay }));
      prescriptionDownload = await download(loadedForRx.order);
    } catch (e) {
      prescriptionDownload = { downloaded: 0, failed: result.prescription_files.length };
      console.error('[customer-app] prescription download failed '
        + '(order held, will retry):', e.message);
    }
    if (prescriptionDownload.failed > 0) {
      try {
        const loaded = await svc.loadCustomerOrder(pool, result.id).catch(() => null);
        const invoice = loaded
          ? await svc.loadInvoiceSnapshot(pool, loaded.order.sale_invoice_id)
            .catch(() => null) : null;
        const doc = buildStatusDoc(
          loaded ? svc.serializeCustomerOrder(loaded.order, loaded.items, invoice) : result,
          loaded?.order || {
            idempotency_key: payload.idempotency_key, relay_uid: uid || null,
          });
        await relay.writeOrderStatus(result.reference, doc);
      } catch (e) {
        console.error('[customer-app] status write failed:', e.message);
      }
      scheduleRetry(docId, relay, deps);
      await alertNewOrder(result, deps);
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
    const invoice = loaded
      ? await svc.loadInvoiceSnapshot(pool, loaded.order.sale_invoice_id)
        .catch(() => null) : null;
    const doc = buildStatusDoc(
      loaded ? svc.serializeCustomerOrder(loaded.order, loaded.items, invoice) : result,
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
  await alertNewOrder(result, deps);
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

// ---- Customer-confirmed receipt (2026-12-19) -------------------------------
// The app's one client write: customer_received_at (server timestamp)
// on customer_order_status/<idempotency_key>, allowed by
// firestore.rules only while dispatched/on_the_way/delivered/collected
// and only once. This drain copies that stamp into
// order_requests.customer_received_at so the desk API shows it.
// First stamp wins (UPDATE ... IS NULL): replays, listener + queue
// double-delivery and supervisor re-drains are all idempotent, and a
// later stamp can never move the recorded receipt time. The order
// status is NOT auto-changed — staff still mark Delivered; the desk
// timeline shows the customer's confirmation alongside.
const RECEIVED_DRAIN_STATUSES = ['dispatched', 'delivered'];

// Firestore Timestamp / {seconds,_seconds} / ISO string / epoch ->
// epoch ms, or null when unparseable (never guessed).
function receivedStampMs(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') {
    const ms = value.toDate().getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === 'object') {
    const seconds = Number(value.seconds ?? value._seconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    const nanos = Number(value.nanoseconds ?? value._nanoseconds) || 0;
    return Math.round(seconds * 1000 + nanos / 1e6);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 100_000_000_000 ? value * 1000 : value;
  }
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? null : ms;
}

// Epoch ms -> shop-local 'YYYY-MM-DD HH:MM:SS', the same shape
// delivered_at/received_at carry (DB NOW() local), so the desk
// timeline parses it as the same instant.
function formatLocalDatetime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} `
    + `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// Perf Batch 2: once a stamp is recorded (or already was), stamp
// the status doc drained so it leaves the received queue for good.
// Best-effort: a failed stamp only means one idempotent re-drain.
// Skipped-for-now outcomes (order not imported yet, desk status not
// dispatched/delivered yet) are NOT stamped — the supervisor
// re-drain must retry those.
async function markReceivedDrained(relay, docId) {
  if (!relay || typeof relay.markCustomerReceivedDrained !== 'function') return;
  await relay.markCustomerReceivedDrained(docId).catch((e) => console.error(
    '[customer-app] mark received drained failed:', e.message));
}

async function handleCustomerReceivedData(data, relay, deps = {}) {
  const docId = data?.doc_id;
  const stampMs = receivedStampMs(data?.customer_received_at);
  if (!docId) return { outcome: 'skipped' };
  if (stampMs === null) {
    // Unparseable stamp can never drain; quarantine it out of the
    // queue instead of re-reading it every supervisor cycle.
    await markReceivedDrained(relay, docId);
    return { outcome: 'skipped', reason: 'invalid-stamp' };
  }
  const idempotencyKey = String(data.idempotency_key || docId);
  const [rows] = await pool.query(
    `SELECT id, reference, status, customer_received_at
       FROM order_requests
      WHERE idempotency_key = ? AND channel = 'customer_app' LIMIT 1`,
    [idempotencyKey]);
  if (!rows.length) return { outcome: 'skipped', reason: 'order-not-found' };
  const order = rows[0];
  if (order.customer_received_at) {
    await markReceivedDrained(relay, docId);
    return { outcome: 'already-recorded', reference: order.reference };
  }
  if (!RECEIVED_DRAIN_STATUSES.includes(order.status)) {
    // Rules only allow the stamp at dispatched/delivered/collected;
    // anything else (cancelled after dispatch, a hand-edited doc) is
    // not recorded. The supervisor re-drain retries if the desk
    // status later reaches dispatched/delivered.
    return { outcome: 'skipped', reason: `status-${order.status}`,
      reference: order.reference };
  }
  const receivedAt = formatLocalDatetime(stampMs);
  const [upd] = await pool.query(
    `UPDATE order_requests SET customer_received_at = ?, updated_at = NOW()
      WHERE id = ? AND customer_received_at IS NULL`,
    [receivedAt, order.id]);
  if (!upd.affectedRows) {
    await markReceivedDrained(relay, docId);
    return { outcome: 'already-recorded', reference: order.reference };
  }
  health.last_customer_received_at = new Date(stampMs).toISOString();
  health.last_customer_received_reference = order.reference;
  await svc.auditOrder(
    { userId: null, terminalId: null, source: 'firebase-relay' },
    order, 'customer_received',
    `Customer confirmed receipt of order ${order.reference} in the app`,
    { customer_received_at: null, status: order.status },
    { customer_received_at: receivedAt, status: order.status })
    .catch((e) => console.error(
      '[customer-app] customer-received audit failed:', e.message));
  console.log(`[customer-app] order ${order.reference} `
    + 'customer-confirmed received (drained from status doc)');
  await markReceivedDrained(relay, docId);
  return { outcome: 'recorded', reference: order.reference,
    customer_received_at: receivedAt };
}

// ---- Prescription re-upload after rejection (Malik 2026-12-19) -------
// Customer uploads a genuine/new prescription for the SAME order into
// customer_prescription_reuploads (relay_status pending). Drain:
// validate files against the order's uid, append (dedupe upload_id),
// prescription back to pending_review, viewed stamp cleared, hold
// stays until pharmacist accepts the new file. Idempotent by upload_id.
async function handlePrescriptionReuploadData(data, relay, deps = {}) {
  const docId = data?.doc_id;
  if (!docId || data.relay_status !== 'pending') return { outcome: 'skipped' };
  const stamp = async (patch) => {
    if (relay && typeof relay.updatePrescriptionReuploadDoc === 'function') {
      await relay.updatePrescriptionReuploadDoc(docId, patch).catch(() => {});
    }
  };
  const key = String(data.idempotency_key || '').trim();
  const [rows] = await pool.query(
    `SELECT * FROM order_requests
      WHERE idempotency_key = ? AND channel = 'customer_app' LIMIT 1`, [key]);
  if (!rows.length) {
    await stamp({ relay_status: 'failed', relay_error: 'order-not-found' });
    return { outcome: 'failed', code: 'order-not-found' };
  }
  const order = rows[0];
  if (data.uid && order.relay_uid && String(data.uid) !== String(order.relay_uid)) {
    await stamp({ relay_status: 'failed', relay_error: 'uid-mismatch' });
    return { outcome: 'failed', code: 'uid-mismatch' };
  }
  let newFiles;
  try {
    newFiles = rxFiles.validatePrescriptionFiles(data.prescription_files,
      { uid: order.relay_uid || data.uid });
  } catch (e) {
    await stamp({ relay_status: 'failed', relay_error: e.message });
    return { outcome: 'failed', code: e.code || 'invalid' };
  }
  if (!newFiles.length) {
    await stamp({ relay_status: 'failed', relay_error: 'no-files' });
    return { outcome: 'failed', code: 'no-files' };
  }
  if (order.prescription_status !== 'rejected'
    || ['delivered', 'rejected', 'cancelled', 'invoiced'].includes(order.status)) {
    await stamp({ relay_status: 'failed',
      relay_error: 'prescription-not-rejected' });
    return { outcome: 'failed', code: 'prescription-not-rejected' };
  }
  const existing = rxFiles.parsePrescriptionFiles(order.prescription_files);
  // Genuine/new: same bytes as the rejected file are refused.
  const oldShas = new Set(existing.map((f) => f.sha256).filter(Boolean));
  if (newFiles.some((f) => f.sha256 && oldShas.has(f.sha256))) {
    await stamp({ relay_status: 'failed', relay_error: 'same-prescription' });
    return { outcome: 'failed', code: 'same-prescription' };
  }
  // Replace (old files stay on disk + audit): pharmacist can never
  // view/accept against the old rejected photo by mistake.
  const added = newFiles;
  const files = newFiles;
  const flags = svc.parseFlags(order.desk_flags)
    .filter((f) => f !== 'prescription_rejected');
  if (!flags.includes('prescription_pending_review')) {
    flags.push('prescription_pending_review');
  }
  await pool.query(
    `UPDATE order_requests SET prescription_files = ?,
       prescription_status = 'pending_review',
       prescription_viewed_by = NULL, prescription_viewed_at = NULL,
       prescription_reviewed_by = NULL, prescription_reviewed_at = NULL,
       prescription_reject_reason = NULL, desk_flags = ?, updated_at = NOW()
     WHERE id = ?`,
    [JSON.stringify(files), JSON.stringify(flags), order.id]);
  const loaded = await svc.loadCustomerOrder(pool, order.id);
  const download = deps.downloadPrescriptions
    || ((o) => rxFiles.ensureLocalPrescriptionFiles(o,
      { storage: deps.storage, prescriptionRelay: deps.prescriptionRelay }));
  const dl = await download(loaded.order).catch(
    () => ({ downloaded: 0, failed: added.length }));
  await svc.auditOrder(
    { userId: null, terminalId: null, source: 'firebase-relay' },
    order, 'prescription_reuploaded',
    `Customer uploaded a new prescription for order ${order.reference} `
    + 'after rejection — awaiting pharmacist review, hold remains',
    { prescription_status: order.prescription_status },
    { prescription_status: 'pending_review', files_added: added.length })
    .catch(() => {});
  const { syncOrderStatus } = require('./customerAppStatus');
  await syncOrderStatus(order.id, deps.relay ? { relay } : {}).catch(() => {});
  await stamp({ relay_status: 'imported', reference: order.reference,
    imported_at: new Date().toISOString() });
  return { outcome: 'imported', reference: order.reference,
    files_added: added.length, prescription_download: dl };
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

// Periodic self-heal (60s): watcher down -> start it; watcher up ->
// probe Firebase for real (every ~2 min, or immediately when
// degraded) so a dead login is detected and reconnected without
// Malik touching anything; catalogue approaching stale -> republish
// before ordering pauses. No-op in file-relay mode.
let supervisorTickInFlight = false;
let lastProbeMs = 0;
let lastAutoPublishAttemptMs = 0;
let lastRxCleanupAttemptMs = 0;
const RECEIVED_REDRAIN_MS = 10 * 60 * 1000;
let lastReceivedDrainMs = 0;
let autoPublishInFlight = false;

async function probeFirebase(deps = {}) {
  const adapter = activeRelay;
  const probe = deps.probeConnection
    || (adapter && typeof adapter.probeConnection === 'function'
      ? () => adapter.probeConnection() : null)
    || (() => require('./bookerFirebase').probeConnection());
  health.last_probe_at = new Date().toISOString();
  lastProbeMs = Date.now();
  try {
    await probe();
    markContactSuccess();
    return true;
  } catch (e) {
    const unauth = markContactFailure(e, 'Firebase health probe failed');
    console.error('[customer-app] Firebase health probe failed:', e.message);
    if (unauth) scheduleAuthRecovery();
    return false;
  }
}

// UNAUTHENTICATED recovery: tear listeners down, re-read the saved
// key from disk + rebuild the Admin app (bookerFirebase.reconnect),
// restart order/feedback/OTP listeners, probe. Backoff via
// scheduleWatcherRestart's attempt counter; supervisor keeps trying.
let authRecoveryInFlight = false;
function scheduleAuthRecovery() {
  if (authRecoveryInFlight || restartTimer) return;
  health.restart_attempts += 1;
  const baseDelay = startArgs?.deps?.authRecoveryDelayMs ?? 5000;
  const delay = Math.min(
    baseDelay * 2 ** (health.restart_attempts - 1), RETRY_MAX_MS);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    authRecoveryInFlight = true;
    (async () => {
      const args = startArgs || {};
      stopListenersOnly();
      // The Booker pairing watcher listens on the same Admin app:
      // reconnect deletes that app, so it must restart too or it
      // stays deaf while claiming "Running" (2026-12-23 photo).
      // Lazy require: no load-time cycle. Tests inject relay/deps
      // and must not touch the real watcher either.
      const bookerWatcher = (!args.relay && !args.deps?.reconnectFirebase)
        ? require('./bookerWatcher') : null;
      if (bookerWatcher) bookerWatcher.stopBookerWatcher();
      // Injected relay/deps (tests) must not touch the real key file.
      if (!args.relay && !args.deps?.reconnectFirebase) {
        await require('./bookerFirebase').reconnect();
      } else if (args.deps?.reconnectFirebase) {
        await args.deps.reconnectFirebase();
      }
      if (bookerWatcher) {
        await bookerWatcher.startBookerWatcher().catch(() => false);
      }
      const ok = await startCustomerAppWatcher(
        { ...args, reason: 'auth-recovery' });
      if (ok) await probeFirebase(args.deps || {});
      if (!ok || health.firebase_state === 'auth_failed') {
        scheduleAuthRecovery();
      }
    })().catch((e) => {
      markContactFailure(e, 'Firebase reconnect failed');
      scheduleAuthRecovery();
    }).finally(() => { authRecoveryInFlight = false; });
  }, delay);
  if (restartTimer.unref) restartTimer.unref();
}

function stopListenersOnly() {
  otpService.stopCustomerOtpWatcher();
  if (unsubscribe) { try { unsubscribe(); } catch { /* gone */ } unsubscribe = null; }
  if (unsubscribeFeedback) {
    try { unsubscribeFeedback(); } catch { /* gone */ }
    unsubscribeFeedback = null;
  }
  if (unsubscribeReceived) {
    try { unsubscribeReceived(); } catch { /* gone */ }
    unsubscribeReceived = null;
  }
  if (unsubscribeRxReupload) {
    try { unsubscribeRxReupload(); } catch { /* gone */ }
    unsubscribeRxReupload = null;
  }
  started = false;
  activeRelay = null;
}

// Catalogue freshness: ordering pauses when the snapshot passes
// stale_pause_hours, but publishing was manual-only — so a shop that
// forgot for 12h silently stopped taking app orders (2026-12-19:
// last published 22h earlier). When ordering is ON, republish
// automatically an hour before the pause (or when never published),
// throttled on failure. Same publisher + banned-field scan as the
// manual button; audit reason marks it automatic.
function parsePublishedMs(value) {
  if (!value) return null;
  const raw = String(value);
  const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(raw)
    ? raw : `${raw.replace(' ', 'T')}Z`);
  return Number.isNaN(ms) ? null : ms;
}

async function checkCatalogueFreshness(deps = {}) {
  if (autoPublishInFlight) return { outcome: 'in-flight' };
  const getSettings = deps.getSettings
    || (() => customerAppSettings.getSettings());
  let settings;
  try {
    settings = await getSettings();
  } catch (e) {
    return { outcome: 'settings-unavailable', error: e.message };
  }
  if (!settings.ordering_enabled) return { outcome: 'ordering-off' };
  const staleHours = Number(settings.stale_pause_hours) || 0;
  if (staleHours <= 0) return { outcome: 'never-pauses' };
  const publishedMs = parsePublishedMs(settings.last_published_at);
  const thresholdMs = Math.max(60 * 60 * 1000,
    staleHours * 60 * 60 * 1000 - 60 * 60 * 1000);
  const nowMs = deps.now ? deps.now() : Date.now();
  if (publishedMs != null && nowMs - publishedMs < thresholdMs) {
    return { outcome: 'fresh' };
  }
  if (nowMs - lastAutoPublishAttemptMs < 15 * 60 * 1000
      && lastAutoPublishAttemptMs > 0) {
    return { outcome: 'throttled' };
  }
  lastAutoPublishAttemptMs = nowMs;
  autoPublishInFlight = true;
  try {
    const publish = deps.publishCatalogue || (async () => {
      const publisher = require('./customerAppPublisher');
      const { getRelayAdapter } = require('./customerAppRelay');
      return publisher.publishCatalogue(pool, getRelayAdapter(), {});
    });
    const { manifest } = await publish();
    health.last_auto_publish_at = new Date().toISOString();
    health.last_auto_publish_error = null;
    markContactSuccess();
    console.log('[customer-app] catalogue auto-republished '
      + `(${manifest?.product_count ?? '?'} products) before stale pause`);
    return { outcome: 'published', manifest };
  } catch (e) {
    health.last_auto_publish_error = e.message;
    const unauth = markContactFailure(e, 'catalogue auto-republish failed');
    console.error('[customer-app] catalogue auto-republish failed:', e.message);
    if (unauth) scheduleAuthRecovery();
    return { outcome: 'failed', error: e.message };
  } finally {
    autoPublishInFlight = false;
  }
}

async function supervisorTick(deps = {}) {
  if (supervisorTickInFlight) return;
  if (!deps.relay && resolveRelayMode() !== 'firebase') return;
  supervisorTickInFlight = true;
  try {
    if (!started) {
      await ensureCustomerAppWatcher(deps, 'supervisor');
    } else if (health.firebase_state !== 'healthy'
        || Date.now() - lastProbeMs >= 2 * 60 * 1000) {
      await probeFirebase(deps);
    }
    if (started) {
      // Re-drain customer-received stamps: heals a stamp that arrived
      // before the desk status reached dispatched/delivered, or one
      // the listener missed. Idempotent (first stamp wins).
      const adapter = deps.relay || activeRelay;
      // Perf Batch 2: the listener is the primary path; this queue
      // re-drain is only a safety net (stamp landed before desk
      // status allowed it, listener gap). Every 60s tick re-read
      // the whole received window from Firestore — throttle to
      // 10 minutes. Worst case a healed stamp lands 10 min late on
      // the desk timeline; the customer's own app already shows it.
      const receivedNowMs = deps.now ? deps.now() : Date.now();
      if (adapter && typeof adapter.readCustomerReceivedQueue === 'function'
          && receivedNowMs - lastReceivedDrainMs >= RECEIVED_REDRAIN_MS) {
        lastReceivedDrainMs = receivedNowMs;
        const docs = await adapter.readCustomerReceivedQueue();
        for (const doc of docs) {
          await handleCustomerReceivedData(doc, adapter, deps);
        }
      }
      if (adapter && typeof adapter.readPrescriptionReuploadQueue === 'function') {
        const docs = await adapter.readPrescriptionReuploadQueue();
        for (const doc of docs) {
          await handlePrescriptionReuploadData(doc, adapter, deps);
        }
      }
      // Retry failed WhatsApp order alerts (WhatsApp was down at
      // import): throttled + claim-deduped in the alert service.
      try {
        const retry = deps.retryOrderAlerts
          || (() => orderAlert.retryPendingOrderAlerts(pool, deps.orderAlert || {}));
        await retry();
      } catch (e) {
        console.error('[customer-app] order alert retry failed:', e.message);
      }
      await checkCatalogueFreshness(deps);
      // Hourly: sweep stale prescription relay uploads (abandoned
      // checkouts / failed post-import cleanup). Best-effort: a
      // failure here must never disturb order import.
      const nowMs = deps.now ? deps.now() : Date.now();
      if (nowMs - lastRxCleanupAttemptMs >= 60 * 60 * 1000) {
        lastRxCleanupAttemptMs = nowMs;
        try {
          const cleanup = deps.cleanupStalePrescriptions
            || (() => rxFiles.cleanupStalePrescriptionUploads(
              { prescriptionRelay: deps.prescriptionRelay }));
          const swept = await cleanup();
          if (swept?.deleted) {
            console.log('[customer-app] swept '
              + `${swept.deleted} stale prescription relay upload(s)`);
          }
        } catch (e) {
          console.error('[customer-app] stale prescription relay '
            + 'cleanup failed:', e.message);
        }
      }
    }
  } catch (e) {
    stampError(`relay watcher supervisor failed: ${e.message}`);
  } finally {
    supervisorTickInFlight = false;
  }
}

function startCustomerAppWatcherSupervisor(intervalMs = 60 * 1000) {
  if (supervisorTimer) return supervisorTimer;
  supervisorTimer = setInterval(() => { supervisorTick(); }, intervalMs);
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
      if (markContactFailure(err, 'relay listener error')) {
        scheduleAuthRecovery();
      } else {
        scheduleWatcherRestart();
      }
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
  // Supervisor must survive Bookers save/disconnect stop+start cycles:
  // (re)arming it here makes every start path self-healing.
  startCustomerAppWatcherSupervisor();
  // Drain anything already pending (e.g. Malik's stuck order): the
  // listener's initial 'added' events normally cover this, but an
  // explicit queue read makes start-import guaranteed and testable.
  // Idempotent import makes double-delivery harmless.
  if (typeof adapter.readOrderQueue === 'function') {
    adapter.readOrderQueue()
      .then((docs) => { markContactSuccess(); docs.forEach((doc) => enqueue(doc)); })
      .catch((e) => {
        if (markContactFailure(e, 'pending order drain failed')) {
          scheduleAuthRecovery();
        }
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
        if (markContactFailure(err, 'feedback listener error')) {
          scheduleAuthRecovery();
        }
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
        markContactSuccess();
        docs.forEach((doc) => {
          chain = chain
            .then(() => handleFeedbackData(doc, adapter, deps))
            .catch((e) => console.error(
              '[customer-app] feedback handler error:', e.message));
        });
      })
      .catch((e) => {
        if (markContactFailure(e, 'pending feedback drain failed')) {
          scheduleAuthRecovery();
        }
        console.error('[customer-app] pending feedback drain failed:',
          e.message);
      });
  }
  // Customer-received listener + drain (2026-12-19): best-effort
  // beside orders, same rule as feedback — a received-stamp listener
  // failure must never take order import down. The queue drain covers
  // stamps made while the PC was off; the supervisor re-drains.
  if (typeof adapter.watchCustomerReceived === 'function') {
    try {
      unsubscribeReceived = await adapter.watchCustomerReceived((docSnap) => {
        const doc = { doc_id: docSnap.id, ...(docSnap.data() || {}) };
        chain = chain
          .then(() => handleCustomerReceivedData(doc, adapter, deps))
          .catch((e) => console.error(
            '[customer-app] customer-received handler error:', e.message));
      }, (err) => {
        console.error('[customer-app] customer-received listener error:',
          err.message);
        if (markContactFailure(err, 'customer-received listener error')) {
          scheduleAuthRecovery();
        }
      });
    } catch (e) {
      console.error('[customer-app] customer-received watcher failed to start:',
        e.message);
      stampError(`customer-received watcher failed to start: ${e.message}`);
    }
  }
  if (typeof adapter.readCustomerReceivedQueue === 'function') {
    adapter.readCustomerReceivedQueue()
      .then((docs) => {
        markContactSuccess();
        docs.forEach((doc) => {
          chain = chain
            .then(() => handleCustomerReceivedData(doc, adapter, deps))
            .catch((e) => console.error(
              '[customer-app] customer-received drain error:', e.message));
        });
      })
      .catch((e) => {
        if (markContactFailure(e, 'customer-received drain failed')) {
          scheduleAuthRecovery();
        }
        console.error('[customer-app] customer-received drain failed:',
          e.message);
      });
  }
  if (typeof adapter.watchPrescriptionReuploads === 'function') {
    try {
      unsubscribeRxReupload = await adapter.watchPrescriptionReuploads((docSnap) => {
        const doc = { doc_id: docSnap.id, ...(docSnap.data() || {}) };
        chain = chain
          .then(() => handlePrescriptionReuploadData(doc, adapter, deps))
          .catch((e) => console.error(
            '[customer-app] prescription reupload handler error:', e.message));
      }, (err) => {
        console.error('[customer-app] prescription reupload listener error:', err.message);
        if (markContactFailure(err, 'prescription reupload listener error')) {
          scheduleAuthRecovery();
        }
      });
    } catch (e) {
      console.error('[customer-app] prescription reupload watcher failed:', e.message);
    }
  }
  if (typeof adapter.readPrescriptionReuploadQueue === 'function') {
    adapter.readPrescriptionReuploadQueue()
      .then((docs) => docs.forEach((doc) => {
        chain = chain
          .then(() => handlePrescriptionReuploadData(doc, adapter, deps))
          .catch((e) => console.error(
            '[customer-app] prescription reupload drain error:', e.message));
      }))
      .catch((e) => console.error(
        '[customer-app] prescription reupload drain failed:', e.message));
  }
  if (!relay || deps.otp) {
    try {
      const otpDeps = {
        onListenerError: (err) => {
          if (markContactFailure(err, 'OTP listener error')) {
            scheduleAuthRecovery();
          } else {
            scheduleWatcherRestart();
          }
        },
        onError: (err) => {
          if (isUnauthenticated(err)) {
            markContactFailure(err, 'OTP request held');
            scheduleAuthRecovery();
          }
        },
        ...(deps.otp || {}),
      };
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
    stopListenersOnly();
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
  stopListenersOnly();
  for (const timer of retryTimers.values()) clearTimeout(timer);
  retryTimers.clear();
  retryAttempts.clear();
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
  handleCustomerReceivedData,
  handlePrescriptionReuploadData,
  receivedStampMs,
  probeFirebase,
  checkCatalogueFreshness,
  supervisorTick,
  scheduleAuthRecovery,
  parsePublishedMs,
};
