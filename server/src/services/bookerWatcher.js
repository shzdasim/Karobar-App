// Booker pairing-claim watcher — the PC side of the Firebase mailbox.
// Listens to the `booker_pairing_claims` collection in Firestore; when a
// phone writes a claim (pairing code + device ID), the watcher validates it
// (processClaim) and writes the device token + business identity back into
// the same document. The phone polls/listens to its own claim document for
// the answer — the phone and this server never talk directly (plan §2.1).
//
// Claims are processed strictly one at a time (a promise chain): a pairing
// code is single-use, and sequential handling makes the burn atomic in
// practice — a second claim with the same code always sees claimed_at set.
//
// The watcher is env-gated through bookerFirebase: when no service-account
// key is configured it simply does not start, and the server boots normally.
const {
  ensureDb, getFieldValue, markFirebaseFailure, plainFirebaseError,
} = require('./bookerFirebase');
const { processClaim, audit } = require('./bookerPairing');
const bookerMailboxApi = require('./bookerMailboxApi');

const CLAIMS_COLLECTION = 'booker_pairing_claims';

let started = false;
let unsubscribe = null;
let listenerError = null; // plain words
let listenerErrorAt = null;

async function handleClaim(docSnap) {
  const doc = docSnap.ref;
  const data = docSnap.data() || {};
  // Re-read: only process while still pending (a reconnect can redeliver
  // a document that was already handled).
  const fresh = await doc.get();
  if (!fresh.exists || fresh.data().status !== 'pending') return;
  await doc.update({ status: 'processing', processed_at: getFieldValue().serverTimestamp() });
  let result;
  try {
    result = await processClaim({
      code: data.code || data.manual_code || '',
      deviceId: data.device_id,
      deviceName: data.device_name || null,
      claimUid: data.uid || null,
    });
  } catch (e) {
    console.error('[booker] claim processing failed:', e.message);
    await audit('pairing_claim.failed', {
      deviceId: data.device_id || null,
      detail: { error: 'server_error', message: e.message },
    });
    await doc.update({ status: 'failed', error: 'server_error', message: 'The shop server could not process this claim. Try again.' });
    return;
  }
  if (result.ok) {
    await doc.update({
      status: 'paired',
      device_token: result.device_token,
      pairing_id: result.pairing_id,
      booker: result.booker,
      business_name: result.business_name,
      scope: result.scope,
      scope_does_not_include: result.scope_does_not_include,
      paired_at: getFieldValue().serverTimestamp(),
    });
    console.log(`[booker] claim paired: device ${data.device_id} → booker ${result.booker.name} (pairing ${result.pairing_id})`);
  } else {
    await doc.update({ status: 'failed', error: result.error, message: result.message });
    console.log(`[booker] claim refused: device ${data.device_id} → ${result.error}`);
  }
}

async function startBookerWatcher() {
  if (started) return true;
  const db = await ensureDb();
  if (!db) {
    console.log('[booker] pairing-claim watcher not started — Firebase mailbox disabled');
    return false;
  }
  // Claims wait in Firebase while the PC is off and fire as 'added' when
  // the watcher (re)starts — the mailbox is also the queue (plan §2.1).
  let chain = Promise.resolve();
  unsubscribe = db.collection(CLAIMS_COLLECTION)
    .where('status', '==', 'pending')
    .onSnapshot((snap) => {
      snap.docChanges().forEach((ch) => {
        if (ch.type !== 'added') return;
        chain = chain
          .then(() => handleClaim(ch.doc))
          .catch((e) => console.error('[booker] claim handler error:', e.message));
      });
    }, (err) => {
      // Firestore terminates the listener on error. Claiming
      // "Running" after that is the 2026-12-23 photo lie: stop
      // claiming it, record plain health, and let the customer
      // supervisor / Test Connection reconnect restart us.
      console.error('[booker] watcher listener error:', err.message);
      started = false;
      unsubscribe = null;
      listenerError = plainFirebaseError(err).message;
      listenerErrorAt = new Date().toISOString();
      markFirebaseFailure(err);
      bookerMailboxApi.stopBookerMailboxApi();
    });
  started = true;
  listenerError = null;
  listenerErrorAt = null;
  console.log('[booker] pairing-claim watcher started (collection booker_pairing_claims)');
  // Mailbox API transport (Correction 1): the same mailbox now also carries
  // the phone's post-pairing calls (PIN, sync, catalogue, orders). It is a
  // separate listener on the same Firestore handle — a claim that arrives
  // during a reconnect gap still waits as 'pending' either way.
  await bookerMailboxApi.startBookerMailboxApi();
  return true;
}

function stopBookerWatcher() {
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
  started = false;
  bookerMailboxApi.stopBookerMailboxApi();
}

function isWatcherStarted() {
  return started;
}

function getWatcherHealth() {
  return {
    started,
    listener_error: listenerError,
    listener_error_at: listenerErrorAt,
  };
}

module.exports = {
  CLAIMS_COLLECTION,
  startBookerWatcher,
  stopBookerWatcher,
  isWatcherStarted,
  getWatcherHealth,
  handleClaim,
};
