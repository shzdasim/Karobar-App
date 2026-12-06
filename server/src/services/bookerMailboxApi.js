// Booker mailbox API transport — the PC side of the Firebase mailbox for
// the phone's post-pairing calls (Correction 1, 2026-12-05).
//
// The phone no longer types a server address: every phone↔server call
// (PIN verify, sync/state, catalogue, shops, schemes, order requests,
// new-shop requests, disconnect) travels through Firestore the same way
// pairing already does — the phone writes a request document to the
// `booker_api_requests` collection and the watcher answers it in the same
// document. The watcher does NO business logic itself: it forwards each
// request to the existing `/api/booker/` HTTP endpoints over loopback
// (same pattern as the desk convert-to-invoice loopback in routes/booker.js)
// with the phone's own device token, and copies the HTTP status + JSON body
// back into the document. Auth, validation, pricing, idempotency, audit and
// error shapes are therefore exactly the HTTP ones — the HTTP endpoints
// keep working untouched and remain the single source of truth.
//
// Request document (phone writes, status 'pending'):
//   { uid, device_id, device_token, type, params, body, status: 'pending',
//     created_at }
// Answer (watcher writes, same document):
//   { status: 'done', http_status, body, answered_at }        — server answered
//   { status: 'failed', error, message, answered_at }         — watcher could not
//     process it (invalid_request / response_too_large / server_error)
// The phone waits only for the terminal states 'done'/'failed' ('processing'
// is not terminal — same rule as pairing claims).
//
// Security: the request document carries the phone's device token, readable
// only by its own anonymous uid (Firestore rules, same shape as the pairing
// claims — the claim answer already writes the token into a doc with those
// rules). The token is never logged. Answered documents are deleted after
// 10 minutes so the mailbox does not accumulate request/response pairs
// (a full catalogue pull is ~143 pages; the phone's per-request timeout is
// 60 s, far inside the 10-minute window, so deletion can never remove an
// answer the phone is still waiting for).
//
// Firestore document limit: one document holds at most 1 MiB. A catalogue
// page (100 products) is ~40 KB and an order page far less, so paginated
// calls fit comfortably; anything over 900 KB of JSON is refused with
// `response_too_large` instead of writing a document Firestore would reject.
// A full catalogue in ONE request would exceed the limit — the phone must
// keep pulling page by page (it already does).
const { FieldValue } = require('firebase-admin/firestore');
const { ensureDb } = require('./bookerFirebase');

const API_COLLECTION = 'booker_api_requests';

// Firestore document limit is 1 MiB; keep the answer body well inside it
// (envelope + body). Paginated phone calls are ~40 KB; anything near the
// limit is a server anomaly, refused honestly instead of failing the write.
const MAX_BODY_JSON_CHARS = 900000;

// Answered request documents are deleted after this long (best-effort).
// The phone times out a request after 60 s, so 10 minutes can never delete
// an answer the phone is still waiting for.
const ANSWER_TTL_MS = 10 * 60 * 1000;

let started = false;
let unsubscribe = null;

// type → HTTP method + path. `params.id` is the order id for the
// single-order calls. Query params travel in `params`, POST/PUT JSON in
// `body` — exactly the HTTP shape, so the loopback is a faithful replay.
const DISPATCH = {
  sync_state: { method: 'GET', path: () => '/api/booker/sync/state' },
  pin_verify: { method: 'POST', path: () => '/api/booker/auth/pin' },
  catalogue: { method: 'GET', path: () => '/api/booker/catalogue' },
  shops: { method: 'GET', path: () => '/api/booker/shops' },
  schemes: { method: 'GET', path: () => '/api/booker/schemes' },
  order_submit: { method: 'POST', path: () => '/api/booker/order-requests' },
  order_list: { method: 'GET', path: () => '/api/booker/order-requests' },
  order_get: {
    method: 'GET',
    path: (params) => `/api/booker/order-requests/${params.id}`,
    needsId: true,
  },
  order_edit: {
    method: 'PUT',
    path: (params) => `/api/booker/order-requests/${params.id}`,
    needsId: true,
  },
  order_cancel: {
    method: 'POST',
    path: (params) => `/api/booker/order-requests/${params.id}/cancel`,
    needsId: true,
  },
  shop_create: { method: 'POST', path: () => '/api/booker/shops' },
  disconnect: { method: 'POST', path: () => '/api/booker/pairing/disconnect' },
  tracking_session_start: { method: 'POST', path: () => '/api/booker/tracking/sessions/start' },
  tracking_session_heartbeat: { method: 'POST', path: () => '/api/booker/tracking/sessions/heartbeat' },
  tracking_session_stop: { method: 'POST', path: () => '/api/booker/tracking/sessions/stop' },
  tracking_point: { method: 'POST', path: () => '/api/booker/tracking/points' },
  tracking_points_batch: { method: 'POST', path: () => '/api/booker/tracking/points/batch' },
  tracking_territories: { method: 'GET', path: () => '/api/booker/tracking/territories' },
  tracking_points_list: { method: 'GET', path: () => '/api/booker/tracking/points' },
  visit_checkin: { method: 'POST', path: () => '/api/booker/visits/check-in' },
  visit_checkout: { method: 'POST', path: () => '/api/booker/visits/check-out' },
  visits_list: { method: 'GET', path: () => '/api/booker/visits' },
};

function loopbackBase() {
  const port = Number(process.env.PORT || 3001);
  return `http://127.0.0.1:${port}`;
}

async function handleApiRequest(docSnap) {
  const doc = docSnap.ref;
  const data = docSnap.data() || {};
  // Re-read: only process while still pending (a reconnect can redeliver
  // a document that was already handled).
  const fresh = await doc.get();
  if (!fresh.exists || fresh.data().status !== 'pending') return;
  await doc.update({ status: 'processing', processed_at: FieldValue.serverTimestamp() });
  const fail = async (error, message) => {
    await doc.update({
      status: 'failed',
      error,
      message,
      answered_at: FieldValue.serverTimestamp(),
    });
    scheduleDelete(doc);
  };
  try {
    const type = typeof data.type === 'string' ? data.type : '';
    const route = DISPATCH[type];
    if (!route) {
      await fail('invalid_request', 'Unknown mailbox request type.');
      return;
    }
    if (typeof data.uid !== 'string' || !data.uid) {
      await fail('invalid_request', 'Mailbox request is missing its phone identity.');
      return;
    }
    // The phone's only credential, carried the same way the pairing claim
    // answer carries it (readable only by its own uid, per Firestore
    // rules). Never logged. The loopback re-authenticates it exactly as
    // an HTTP call would — a revoked/expired token answers 401 there.
    if (typeof data.device_token !== 'string' || !data.device_token) {
      await fail('invalid_request', 'Mailbox request is missing its device token.');
      return;
    }
    const params =
      data.params && typeof data.params === 'object' && !Array.isArray(data.params)
        ? data.params
        : {};
    const body =
      data.body && typeof data.body === 'object' && !Array.isArray(data.body)
        ? data.body
        : {};
    if (route.needsId) {
      const id = Number(params.id);
      if (!Number.isInteger(id) || id <= 0) {
        await fail('invalid_request', 'Mailbox request is missing its order id.');
        return;
      }
      params.id = String(id);
    }
    let url = loopbackBase() + route.path(params);
    if (route.method === 'GET' && Object.keys(params).length) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (k === 'id' && route.needsId) continue;
        if (v === undefined || v === null) continue;
        qs.set(k, String(v));
      }
      const q = qs.toString();
      if (q) url += `?${q}`;
    }
    const hasBody = route.method === 'POST' || route.method === 'PUT';
    let res;
    try {
      res = await fetch(url, {
        method: route.method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${data.device_token}`,
        },
        body: hasBody ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(60000),
      });
    } catch (e) {
      console.error(`[booker] mailbox ${type} loopback failed:`, e.message);
      await fail('server_error', 'The shop computer could not process the request. Try again.');
      return;
    }
    const text = await res.text();
    let payload = {};
    try {
      payload = text ? JSON.parse(text) : {};
    } catch (_) {
      payload = {};
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      payload = {};
    }
    let payloadJson;
    try {
      payloadJson = JSON.stringify(payload);
    } catch (_) {
      payloadJson = '{}';
      payload = {};
    }
    if (payloadJson.length > MAX_BODY_JSON_CHARS) {
      console.error(`[booker] mailbox ${type} answer too large (${payloadJson.length} chars) — refused`);
      await fail(
        'response_too_large',
        'The shop computer answered with more data than the mailbox can carry. Try syncing again.'
      );
      return;
    }
    await doc.update({
      status: 'done',
      http_status: res.status,
      body: payload,
      answered_at: FieldValue.serverTimestamp(),
    });
    console.log(`[booker] mailbox ${type} → HTTP ${res.status}`);
    scheduleDelete(doc);
  } catch (e) {
    console.error('[booker] mailbox request handler error:', e.message);
    try {
      await fail('server_error', 'The shop computer could not process the request. Try again.');
    } catch (_) {
      // The answer write itself failed — nothing more to do.
    }
  }
}

function scheduleDelete(doc) {
  const timer = setTimeout(() => {
    doc.delete().catch(() => {});
  }, ANSWER_TTL_MS);
  // A pending delete must never keep the server process alive on shutdown.
  if (typeof timer.unref === 'function') timer.unref();
}

async function startBookerMailboxApi() {
  if (started) return true;
  const db = await ensureDb();
  if (!db) {
    console.log('[booker] mailbox API watcher not started — Firebase mailbox disabled');
    return false;
  }
  unsubscribe = db.collection(API_COLLECTION)
    .where('status', '==', 'pending')
    .onSnapshot((snap) => {
      snap.docChanges().forEach((ch) => {
        if (ch.type !== 'added') return;
        handleApiRequest(ch.doc).catch((e) =>
          console.error('[booker] mailbox API handler error:', e.message)
        );
      });
    }, (err) => {
      console.error('[booker] mailbox API listener error:', err.message);
    });
  started = true;
  console.log('[booker] mailbox API watcher started (collection booker_api_requests)');
  return true;
}

function stopBookerMailboxApi() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  started = false;
}

function isMailboxApiStarted() {
  return started;
}

module.exports = {
  API_COLLECTION,
  DISPATCH,
  startBookerMailboxApi,
  stopBookerMailboxApi,
  isMailboxApiStarted,
  handleApiRequest,
};
