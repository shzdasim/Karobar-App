// Booker Firebase mailbox — Admin SDK access to the shop's Firebase project.
// The mailbox is the meeting point between the booker phones and this server
// (plan §2.1): the phone writes claims to Firestore; the PC watcher
// (bookerWatcher.js) answers them. The server never talks to the phone
// directly, and the phone never talks to this server directly.
//
// Per-shop credentials (Stage 2 Firebase): the software runs in MANY shops,
// so each shop configures ITS OWN Firebase project on the Bookers page.
// - The service-account JSON is saved as a file on disk under the
//   Electron storage dir (KAROBAR_STORAGE_DIR/.private/, 0600) — NEVER
//   inside the app bundle: packaged Electron runs from app.asar (a
//   file), so mkdir under __dirname dies ENOTDIR on the shop PC. It is
//   NEVER stored in the database and NEVER returned to
//   the browser, logged, or included in an error message.
// - The database (booker_firebase_settings, single row id=1) holds ONLY
//   metadata the desk may display: project_id, client_email, the PUBLIC
//   Firebase web config (apiKey etc. are client identifiers, safe to embed
//   in the pairing QR), and the last Test-connection result.
// - BOOKER_FIREBASE_KEY_PATH remains as a fallback for shops that configured
//   the key by hand before the UI existed. The UI config wins when present.
//
// Live re-init: firebase-admin runs as a NAMED app ('booker') so save /
// disconnect can tear it down and rebuild it without a server restart.
// The route layer orchestrates the watcher around a reconnect (stop →
// reconnect → start); this module never requires the watcher (that would
// be a circular import).
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');

// Perf Batch 1: firebase-admin is ~half of backend module-load time and
// was required at boot even when Firebase is disabled. Load it lazily on
// first actual use (credentials configured / probe / teardown of a live
// app). Shops without Firebase never pay for it.
let firebaseAdmin = null;
function loadFirebaseAdmin() {
  if (!firebaseAdmin) {
    firebaseAdmin = {
      ...require('firebase-admin/app'),
      ...require('firebase-admin/firestore'),
    };
  }
  return firebaseAdmin;
}
function getFieldValue() {
  return loadFirebaseAdmin().FieldValue;
}

const APP_NAME = 'booker';
const UI_KEY_FILENAME = 'booker-firebase-service-account.json';
const TEST_DOC_COLLECTION = 'booker_mailbox_meta';
const TEST_DOC_ID = 'connection_test';

// Packaged Electron: __dirname is inside app.asar, so the key MUST live
// in the writable storage dir Electron passes (KAROBAR_STORAGE_DIR, same
// root as uploads/backups/WhatsApp auth). .private/ keeps it out of the
// authenticated /storage route (dotfile segments are refused there).
// Dev fallback keeps the historical in-tree location; a key saved there
// by an older build is still read (legacyUiKeyPath) and removed on
// disconnect, but new saves always go to uiKeyPath().
function uiKeyPath() {
  if (process.env.BOOKER_FIREBASE_UI_KEY_PATH) return process.env.BOOKER_FIREBASE_UI_KEY_PATH;
  if (process.env.KAROBAR_STORAGE_DIR) {
    return path.join(process.env.KAROBAR_STORAGE_DIR, '.private', UI_KEY_FILENAME);
  }
  return path.join(__dirname, 'storage', UI_KEY_FILENAME);
}

function legacyUiKeyPath() {
  return path.join(__dirname, 'storage', UI_KEY_FILENAME);
}

// City Pharmacy Android app is built against ONE Firebase project
// (google-services.json in the APK). A desktop configured with a
// different project saves fine for Booker, but customer orders/OTP
// would land in the other project and never reach this PC — warn
// loudly instead of failing silently. Env overrides for a rebuilt APK.
const CUSTOMER_APP_PROJECT_ID = process.env.CITY_PHARMACY_FIREBASE_PROJECT_ID || 'karobar-app-399ae';

function projectMismatchWarning(projectId) {
  if (!projectId || projectId === CUSTOMER_APP_PROJECT_ID) return null;
  return `This Firebase project is "${projectId}" but the City Pharmacy Android app uses "${CUSTOMER_APP_PROJECT_ID}". `
    + 'Customer orders and WhatsApp OTP will NOT reach this computer. '
    + `Paste the service-account JSON and web config from the "${CUSTOMER_APP_PROJECT_ID}" project instead.`;
}

// Format a Date as UTC 'YYYY-MM-DD HH:MM:SS' (driver-neutral storage).
function formatDbDatetime(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
}

let app = null;
let db = null;
let initError = null;
let active = null; // { source: 'ui' | 'env', projectId, clientEmail }
let initPromise = null; // concurrent ensureDb() shares ONE init (see init)
// Real contact health (2026-12-19: UNAUTHENTICATED at 12:47 while UI
// said "watcher running" and OTP silently died). Listener registration
// proves nothing; only an authenticated Firestore round-trip does.
let lastSuccessfulContactAt = null;
let lastAuthError = null;
let lastAuthErrorAt = null;

function isUnauthenticatedError(e) {
  return e?.code === 16 || e?.code === '16'
    || /UNAUTHENTICATED|invalid authentication credentials/i.test(String(e?.message || e || ''));
}
function markFirebaseSuccess() {
  lastSuccessfulContactAt = new Date().toISOString();
  lastAuthError = null; lastAuthErrorAt = null;
}
function markFirebaseFailure(e) {
  if (isUnauthenticatedError(e)) {
    lastAuthError = String(e?.message || e);
    lastAuthErrorAt = new Date().toISOString();
  }
}
function getFirebaseHealth() {
  return {
    state: lastAuthError ? 'auth_failed' : (lastSuccessfulContactAt ? 'healthy' : 'unknown'),
    last_successful_contact_at: lastSuccessfulContactAt,
    last_auth_error: lastAuthError,
    last_auth_error_at: lastAuthErrorAt,
  };
}

// ---- Validation (never include key material in an error message) --------

function parseServiceAccount(input) {
  let obj = input;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch (_) {
      const err = new Error('Service-account key is not valid JSON.');
      err.status = 422;
      throw err;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    const err = new Error('Service-account key must be a JSON object.');
    err.status = 422;
    throw err;
  }
  if (obj.type !== 'service_account') {
    const err = new Error('Service-account key must have "type": "service_account".');
    err.status = 422;
    throw err;
  }
  if (!obj.project_id || typeof obj.project_id !== 'string') {
    const err = new Error('Service-account key is missing "project_id".');
    err.status = 422;
    throw err;
  }
  if (!obj.private_key || typeof obj.private_key !== 'string' || !obj.private_key.includes('BEGIN PRIVATE KEY')) {
    const err = new Error('Service-account key is missing a valid "private_key".');
    err.status = 422;
    throw err;
  }
  if (!obj.client_email || typeof obj.client_email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(obj.client_email)) {
    const err = new Error('Service-account key is missing a valid "client_email".');
    err.status = 422;
    throw err;
  }
  return { serviceAccount: obj, projectId: obj.project_id, clientEmail: obj.client_email };
}

const WEB_CONFIG_FIELDS = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId'];

// Pull the known web-config fields out of a pasted Firebase console
// snippet (or JSON text). Tolerates a const/let/var wrapper, unquoted or
// quoted keys, single or double quotes, trailing commas/semicolons and
// extra whitespace. Returns null when no field is found at all; a partial
// object otherwise, so the caller can report exactly which fields are
// missing instead of a generic "not valid JSON".
function extractWebConfigFields(text) {
  if (typeof text !== 'string') return null;
  const out = {};
  for (const f of [...WEB_CONFIG_FIELDS, 'measurementId']) {
    const m = text.match(new RegExp(`['"]?${f}['"]?\\s*:\\s*['"]([^'"]+)['"]`));
    if (m) out[f] = m[1];
  }
  return Object.keys(out).length ? out : null;
}

function parseWebConfig(input) {
  let obj = input;
  if (typeof obj === 'string') {
    try {
      obj = JSON.parse(obj);
    } catch (_) {
      // The Firebase console shows the config as a JS snippet, not JSON:
      // const firebaseConfig = { apiKey: "...", ... }; — unquoted keys,
      // an optional const/let/var wrapper and a trailing semicolon.
      // Every shop owner pastes that snippet, so accept it: extract the
      // known fields directly. No eval, no code execution.
      obj = extractWebConfigFields(obj);
      if (!obj) {
        const err = new Error('Firebase web config is not valid JSON. Paste the firebaseConfig from the Firebase console — the code snippet or JSON both work.');
        err.status = 422;
        throw err;
      }
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    const err = new Error('Firebase web config must be a JSON object (the firebaseConfig from your web app).');
    err.status = 422;
    throw err;
  }
  const missing = WEB_CONFIG_FIELDS.filter((f) => !obj[f] || typeof obj[f] !== 'string');
  if (missing.length) {
    const err = new Error(`Firebase web config is missing: ${missing.join(', ')}.`);
    err.status = 422;
    throw err;
  }
  const out = {};
  for (const f of WEB_CONFIG_FIELDS) out[f] = obj[f];
  if (obj.measurementId && typeof obj.measurementId === 'string') out.measurementId = obj.measurementId;
  return out;
}

// ---- Credential resolution ----------------------------------------------
// UI file wins. A UI file that exists but is unreadable/invalid is a config
// error (reported, not silently masked by falling back to the env key).

function readUiKeyFile() {
  const p = fs.existsSync(uiKeyPath()) ? uiKeyPath() : legacyUiKeyPath();
  if (!fs.existsSync(p)) return null;
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    const err = new Error('Could not read the saved service-account key file.');
    err.status = 500;
    throw err;
  }
  return { ...parseServiceAccount(raw), source: 'ui', keyPath: p };
}

function readEnvKey() {
  const keyPath = process.env.BOOKER_FIREBASE_KEY_PATH;
  if (!keyPath) return null;
  const resolved = path.resolve(keyPath);
  if (!fs.existsSync(resolved)) {
    const err = new Error('Service-account key not found at ' + resolved);
    err.status = 500;
    throw err;
  }
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch (_) {
    const err = new Error('Could not read the service-account key file.');
    err.status = 500;
    throw err;
  }
  return { ...parseServiceAccount(raw), source: 'env', keyPath: resolved };
}

function resolveCredentials() {
  const ui = readUiKeyFile();
  if (ui) return ui;
  return readEnvKey();
}

// ---- Admin SDK lifecycle --------------------------------------------------

async function teardown() {
  if (app) {
    try {
      await loadFirebaseAdmin().deleteApp(app);
    } catch (_) {
      // Already gone or mid-teardown — the fresh init below decides.
    }
  }
  app = null;
  db = null;
  active = null;
}

async function init() {
  // Already up: nothing to do.
  if (db && app) return db;
  // ROOT CAUSE 2026-12-18 (watcher never running after restart):
  // boot starts bookerWatcher and customerAppWatcher concurrently;
  // both called ensureDb()->init(). Two racing inits: first
  // initializeApp('booker') wins, second throws "app already
  // exists", its catch teardown() deleted the winner's app and
  // nulled db — customer watcher start then failed with
  // not-configured and (pre-fix) never retried. Deterministic on
  // every restart; config save worked only because that route
  // starts the watchers sequentially. Share one init promise.
  if (initPromise) return initPromise;
  initPromise = doInit().finally(() => { initPromise = null; });
  return initPromise;
}

async function doInit() {
  if (db && app) return db;
  initError = null;
  let creds;
  try {
    creds = resolveCredentials();
  } catch (e) {
    initError = e.message;
    console.error('[booker] ' + initError);
    return null;
  }
  if (!creds) {
    initError = 'BOOKER_FIREBASE_KEY_PATH is not set and no Firebase project is configured on the Bookers page — Firebase mailbox disabled';
    console.log('[booker] Firebase mailbox disabled (no service-account key configured)');
    return null;
  }
  try {
    await teardown();
    const { initializeApp, cert, getFirestore } = loadFirebaseAdmin();
    app = initializeApp({ credential: cert(creds.serviceAccount) }, APP_NAME);
    db = getFirestore(app);
    active = { source: creds.source, projectId: creds.projectId, clientEmail: creds.clientEmail };
    console.log(`[booker] Firebase mailbox connected (project ${creds.projectId}, via ${creds.source})`);
    return db;
  } catch (e) {
    initError = 'Firebase init failed: ' + e.message;
    console.error('[booker] ' + initError);
    await teardown();
    return null;
  }
}

// Rebuild the Admin SDK from the current credential source (called after a
// save/disconnect). The caller stops the watcher first and restarts it after.
async function reconnect() {
  if (initPromise) await initPromise.catch(() => {});
  await teardown();
  initError = null;
  return init();
}

async function ensureDb() {
  return db || init();
}

// Firebase Admin Storage bucket of the same shop project (customer-app
// prescription downloads). The bucket name comes from the shop's saved
// web config (storageBucket — a public client identifier) or
// CUSTOMER_APP_STORAGE_BUCKET; the Admin app itself is initialized
// with credentials only, so getStorage(app).bucket(name) needs the
// explicit name. Throws a coded 503 when Firebase or the bucket is
// not configured — never guesses a bucket name from the project id
// (the default bucket suffix differs across project generations).
async function ensureStorageBucket() {
  const live = await ensureDb();
  if (!live || !app) {
    const err = new Error(
      'Firebase Storage is not configured: configure the shop Firebase '
      + 'project on the Bookers page first.'
      + (initError ? ` (${initError})` : ''));
    err.code = 'CUSTOMER_APP_STORAGE_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
  const bucketName = String(process.env.CUSTOMER_APP_STORAGE_BUCKET || '').trim()
    || (await getWebConfig())?.storageBucket
    || '';
  if (!bucketName) {
    const err = new Error(
      'Firebase Storage bucket is not configured: save the shop web '
      + 'config (with storageBucket) on the Bookers page, or set '
      + 'CUSTOMER_APP_STORAGE_BUCKET.');
    err.code = 'CUSTOMER_APP_STORAGE_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
  const { getStorage } = require('firebase-admin/storage');
  return getStorage(app).bucket(bucketName);
}

// Firebase Admin Auth of the same shop project (customer-app WhatsApp
// OTP: custom claims + reset custom tokens). Throws a coded 503 when
// Firebase is not configured — never a guessed/default app.
async function ensureAuth() {
  const live = await ensureDb();
  if (!live || !app) {
    const err = new Error(
      'Firebase Auth is not configured: configure the shop Firebase '
      + 'project on the Bookers page first.'
      + (initError ? ` (${initError})` : ''));
    err.code = 'CUSTOMER_APP_AUTH_NOT_CONFIGURED';
    err.status = 503;
    throw err;
  }
  const { getAuth } = require('firebase-admin/auth');
  return getAuth(app);
}

// Current Firestore handle (null when the mailbox is disabled). No lazy
// init — init is explicit (boot, save, test, disconnect) so a sync caller
// can never block on credential I/O.
function getDb() {
  return db;
}

function isEnabled() {
  return !!db;
}

function getInitError() {
  return initError;
}

function getActiveProjectId() {
  return active ? active.projectId : null;
}

function getActiveSource() {
  return active ? active.source : null;
}

// ---- Metadata table (booker_firebase_settings, single row id=1) -----------
// Reads tolerate a missing table (migrate not run yet) — they report "no
// config" instead of crashing the desk. Writes throw a clear error.

async function readSettingsRow() {
  try {
    const [rows] = await pool.query('SELECT * FROM booker_firebase_settings WHERE id = 1 LIMIT 1');
    return rows.length ? rows[0] : null;
  } catch (e) {
    if (/no such table|doesn't exist/i.test(e.message)) return null;
    throw e;
  }
}

async function writeSettingsRow({ projectId, clientEmail, webConfig }) {
  try {
    await pool.query(
      `INSERT INTO booker_firebase_settings (id, project_id, client_email, web_config, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE project_id = VALUES(project_id), client_email = VALUES(client_email),
         web_config = VALUES(web_config), updated_at = VALUES(updated_at)`,
      [projectId, clientEmail, webConfig ? JSON.stringify(webConfig) : null, formatDbDatetime(new Date())]
    );
  } catch (e) {
    if (/no such table|doesn't exist/i.test(e.message)) {
      const err = new Error('Firebase settings table is missing — run "npm run migrate" in server/ first.');
      err.status = 500;
      throw err;
    }
    throw e;
  }
}

async function deleteSettingsRow() {
  try {
    await pool.query('DELETE FROM booker_firebase_settings WHERE id = 1');
  } catch (e) {
    if (/no such table|doesn't exist/i.test(e.message)) return;
    throw e;
  }
}

async function recordTestResult({ ok, error = null }) {
  try {
    await pool.query(
      'UPDATE booker_firebase_settings SET last_tested_at = ?, last_test_ok = ?, last_test_error = ? WHERE id = 1',
      [formatDbDatetime(new Date()), ok ? 1 : 0, error]
    );
  } catch (_) {
    // The test result itself must not fail a passing connection test.
  }
}

function parseStoredWebConfig(row) {
  if (!row || !row.web_config) return null;
  try {
    const obj = JSON.parse(row.web_config);
    return parseWebConfig(obj);
  } catch (_) {
    return null;
  }
}

async function getWebConfig() {
  const row = await readSettingsRow();
  return parseStoredWebConfig(row);
}

// What the QR generator needs: the active project id + the shop's public
// web config (null when the shop has not configured Firebase in the UI).
async function getQrFirebase() {
  return {
    project: getActiveProjectId(),
    webConfig: await getWebConfig(),
  };
}

// ---- Status / save / test / disconnect (route layer) ----------------------

async function getStatus() {
  const row = await readSettingsRow();
  const webConfig = parseStoredWebConfig(row);
  return {
    configured: !!active,
    source: getActiveSource(),
    project_id: active ? active.projectId : (row ? row.project_id : null),
    client_email: active ? active.clientEmail : (row ? row.client_email : null),
    web_config: webConfig,
    warning: projectMismatchWarning(active ? active.projectId : (row ? row.project_id : null)),
    error: initError,
    last_test: row
      ? { at: row.last_tested_at || null, ok: row.last_test_ok === null ? null : row.last_test_ok === 1, error: row.last_test_error || null }
      : { at: null, ok: null, error: null },
  };
}

async function saveUiConfig({ serviceAccount, webConfig }) {
  const sa = parseServiceAccount(serviceAccount);
  const wc = parseWebConfig(webConfig);
  if (wc.projectId !== sa.projectId) {
    const err = new Error(
      `Firebase web config is for project "${wc.projectId}" but the service-account key is for "${sa.projectId}" — both must be from the same Firebase project.`
    );
    err.status = 422;
    throw err;
  }
  const dir = path.dirname(uiKeyPath());
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(uiKeyPath(), JSON.stringify(sa.serviceAccount, null, 2), { mode: 0o600 });
  } catch (e) {
    const err = new Error(
      `Could not save the service-account key file (${e.code || e.message}). `
      + 'The app storage folder is not writable — restart the app and try again; '
      + 'if it persists, check antivirus/folder permissions on the shop PC.');
    err.status = 500;
    throw err;
  }
  try {
    fs.chmodSync(uiKeyPath(), 0o600);
  } catch (_) {}
  await writeSettingsRow({ projectId: sa.projectId, clientEmail: sa.clientEmail, webConfig: wc });
  // Re-init against the just-saved key. If the key is valid JSON but the
  // project rejects it, the config stays saved and the error is reported —
  // the admin can fix the key and save again.
  await reconnect();
  return getStatus();
}

async function disconnectUiConfig() {
  for (const p of [uiKeyPath(), legacyUiKeyPath()]) {
    try {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    } catch (_) {}
  }
  await deleteSettingsRow();
  // Re-init: falls back to BOOKER_FIREBASE_KEY_PATH when one is set.
  await reconnect();
  return getStatus();
}

// Authenticated heartbeat: write + read. This is the ONLY proof the
// saved key is currently accepted by Google (init/listener setup are
// local-only). Used by Test connection and the watcher supervisor.
async function probeConnection(liveDb = null) {
  const live = liveDb || await ensureDb();
  if (!live) {
    const err = new Error(initError || 'Firebase mailbox is not configured.');
    err.code = 'CUSTOMER_APP_FIREBASE_NOT_CONFIGURED';
    throw err;
  }
  try {
    const ref = live.collection(TEST_DOC_COLLECTION).doc(TEST_DOC_ID);
    await ref.set({
      tested_at: getFieldValue().serverTimestamp(),
      project_id: getActiveProjectId(),
      source: getActiveSource(),
    });
    const snap = await ref.get();
    if (!snap.exists) throw new Error('Heartbeat write succeeded but the document could not be read back.');
    markFirebaseSuccess();
    return { ok: true, project_id: getActiveProjectId(), tested_at: lastSuccessfulContactAt };
  } catch (e) {
    markFirebaseFailure(e);
    throw e;
  }
}

async function testConnection() {
  try {
    const result = await probeConnection();
    await recordTestResult({ ok: true });
    return result;
  } catch (e) {
    const error = e.code === 'CUSTOMER_APP_FIREBASE_NOT_CONFIGURED'
      ? e.message : 'Connection test failed: ' + e.message;
    await recordTestResult({ ok: false, error });
    return { ok: false, project_id: getActiveProjectId(), error };
  }
}

module.exports = {
  getFieldValue,
  init,
  reconnect,
  ensureDb,
  ensureStorageBucket,
  ensureAuth,
  getDb,
  isEnabled,
  getInitError,
  getActiveProjectId,
  getActiveSource,
  getWebConfig,
  getQrFirebase,
  getStatus,
  saveUiConfig,
  disconnectUiConfig,
  testConnection,
  probeConnection,
  isUnauthenticatedError,
  markFirebaseSuccess,
  markFirebaseFailure,
  getFirebaseHealth,
  parseServiceAccount,
  parseWebConfig,
  uiKeyPath,
  legacyUiKeyPath,
  projectMismatchWarning,
  CUSTOMER_APP_PROJECT_ID,
};
