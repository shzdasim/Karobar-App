// Booker Firebase mailbox — Admin SDK access to project karobar-app-399ae.
// The mailbox is the meeting point between the booker phones and this server
// (plan §2.1): the phone writes claims to Firestore; the PC watcher
// (bookerWatcher.js) answers them. The server never talks to the phone
// directly, and the phone never talks to this server directly.
//
// The service-account key is NOT in the repo. It comes from the env var
// BOOKER_FIREBASE_KEY_PATH (the shop PC's credential — keep it private).
// When the key is absent the mailbox is disabled: the server still boots
// and the desk pairing page reports the watcher as unavailable.
const fs = require('fs');
const path = require('path');

let db = null;
let initError = null;
let initAttempted = false;

function init() {
  if (db || initAttempted) return db;
  initAttempted = true;
  const keyPath = process.env.BOOKER_FIREBASE_KEY_PATH;
  if (!keyPath) {
    initError = 'BOOKER_FIREBASE_KEY_PATH is not set — Firebase mailbox disabled';
    console.log('[booker] Firebase mailbox disabled (no service-account key configured)');
    return null;
  }
  try {
    const resolved = path.resolve(keyPath);
    if (!fs.existsSync(resolved)) {
      initError = 'Service-account key not found at ' + resolved;
      console.error('[booker] ' + initError);
      return null;
    }
    const admin = require('firebase-admin');
    const { getFirestore } = require('firebase-admin/firestore');
    // eslint-disable-next-line global-require
    const serviceAccount = require(resolved);
    // init() is guarded by initAttempted, so this runs once per process.
    // (firebase-admin v13+ is modular: there is no admin.apps array —
    // use getApps() from 'firebase-admin/app' if a guard is ever needed.)
    admin.initializeApp({ credential: admin.cert(serviceAccount) });
    db = getFirestore();
    console.log('[booker] Firebase mailbox connected (project karobar-app-399ae)');
    return db;
  } catch (e) {
    initError = 'Firebase init failed: ' + e.message;
    console.error('[booker] ' + initError);
    return null;
  }
}

function getDb() {
  return db || init();
}

function isEnabled() {
  return !!getDb();
}

function getInitError() {
  return initError;
}

module.exports = { init, getDb, isEnabled, getInitError };
