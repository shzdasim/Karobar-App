// City Pharmacy customer app relay adapter (Phase 1 Slice B 2026-12-15;
// Phase 2 Firebase relay 2026-12-16).
//
// Relay contract (architecture §2.2): the shop PC publishes a sanitized
// catalogue snapshot to a relay the customer app reads; the app appends
// order docs to a queue the PC pulls; the PC writes order status back.
// Every adapter implements:
//
//   writeSnapshot(manifest, chunks, profile, plan?)
//     -> { version, chunk_count, chunks_written, chunks_skipped,
//          stale_chunks_deleted, manifest_written }
//     plan (Perf Batch 4 lane C, from customerAppPublisher):
//     { unchanged, previous_chunk_hashes|null, previous_chunk_count|null,
//       chunk_hashes } — write only chunks whose hash differs from
//       previous_chunk_hashes (null = write all), delete stale chunk
//       ids previous_chunk_count.. by constructed id (null = previous
//       count unknown, one-time ids-only sweep). The manifest is
//       ALWAYS written: it carries the fresh version/published_at
//       and proves relay contact for the stale-catalogue logic, even
//       when plan.unchanged and zero chunks are written.
//   readOrderQueue()                         -> [orderDoc, ...]
//   writeOrderStatus(reference, statusDoc)   -> void
//
// FileRelayAdapter is the local relay: JSON files under a configurable
// directory (default <storage>/customer-app-relay/). Tests and desk
// development run against it; it proves the contract without Firebase.
//
// FirebaseRelayAdapter (Phase 2) reuses the SHOP's existing Booker
// Firebase project — the same Admin named app / service account / web
// config configured on the Bookers page (bookerFirebase.js) — with
// SEPARATE customer collections, never the booker ones:
//
//   customer_catalogue_manifest/current  manifest + shop profile
//   customer_catalogue_chunks/chunk-NNN  one doc per catalogue chunk
//   customer_orders/<doc>                app creates (relay_status
//                                        'pending'), PC watcher imports
//                                        and stamps relay_status
//   customer_order_status/<idempotency_key>
//                                        PC writes, app reads its own
//                                        (uid-scoped, see firestore.rules)
//   customer_feedback/<doc>              app creates (relay_status
//                                        'pending'), PC watcher imports
//                                        to the desk + stamps it
//
// The Admin SDK bypasses security rules; the client-facing rules the
// shop must paste into the Firebase console live in
// server/firestore.rules (MERGE with the booker rules, never replace).
// The service-account key is never read here — bookerFirebase owns it.
//
// Relay mode (resolveRelayMode): CUSTOMER_APP_RELAY=firebase forces
// Firebase, =file/off forces the file relay, and UNSET means "like the
// Booker": Firebase when the shop has configured its Firebase project
// (Bookers page key file or BOOKER_FIREBASE_KEY_PATH), file relay
// otherwise. The shop PC is an Electron install where nobody sets env
// vars, so auto-when-configured is the only mode Malik's shop would
// ever reach; a shop with no Firebase configured is byte-for-byte the
// Phase 1 behaviour. Publishing stays a manual, permission-gated desk
// action and ordering stays default OFF, so auto mode alone never
// exposes anything new: it only chooses WHERE a publish the desk
// explicitly requested goes, and lets the watcher see orders the
// customer app (which needs the shop's web config + rules) placed.
'use strict';

const fs = require('fs');
const path = require('path');

const COLLECTIONS = {
  manifest: 'customer_catalogue_manifest',
  chunks: 'customer_catalogue_chunks',
  orders: 'customer_orders',
  status: 'customer_order_status',
  feedback: 'customer_feedback',
  prescriptionReuploads: 'customer_prescription_reuploads',
};
const MANIFEST_DOC_ID = 'current';
// Perf Batch 2: customer-received stamps are only ever re-read
// inside a recent window. The old query (customer_received_at !=
// null, no bound) re-read EVERY historical received order from
// Firestore on each supervisor tick, forever, growing with every
// delivered order. 90 days is far beyond any real drain delay (the
// listener is primary; the queue is a safety net), and drained docs
// are stamped customer_received_drained_at so repeat reads inside
// the window skip the DB entirely.
const RECEIVED_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
function receivedWindowStart(nowMs = Date.now()) {
  return new Date(nowMs - RECEIVED_WINDOW_MS);
}
function receivedStampMs(value) {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate().getTime();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'object') {
    const sec = Number(value.seconds ?? value._seconds);
    return Number.isFinite(sec) && sec > 0 ? sec * 1000 : null;
  }
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? null : ms;
}
// Firestore caps a batch at 500 writes; stay under it.
const BATCH_LIMIT = 400;

function defaultRelayDir() {
  if (process.env.CUSTOMER_APP_RELAY_DIR) return process.env.CUSTOMER_APP_RELAY_DIR;
  if (process.env.KAROBAR_STORAGE_DIR) {
    return path.join(process.env.KAROBAR_STORAGE_DIR, 'customer-app-relay');
  }
  return path.join(__dirname, '..', '..', '..', 'public', 'storage', 'customer-app-relay');
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

// Chunk indices the plan says to write. No plan / no previous
// hashes = every chunk (pre-Batch-4 behaviour, and the safe answer
// whenever remembered state is missing).
function plannedChunkWrites(chunks, plan) {
  const previous = plan?.previous_chunk_hashes;
  if (!Array.isArray(previous) || !Array.isArray(plan?.chunk_hashes)) {
    return chunks.map((_, i) => i);
  }
  return chunks
    .map((_, i) => i)
    .filter((i) => previous[i] !== plan.chunk_hashes[i]);
}

// Stale chunk indices from a larger previous snapshot, by remembered
// count only — no collection read. Null when the previous count is
// unknown and the caller must sweep ids itself.
function plannedStaleIndices(chunkCount, plan) {
  const previous = plan?.previous_chunk_count;
  if (!Number.isInteger(previous)) return null;
  const stale = [];
  for (let i = chunkCount; i < previous; i += 1) stale.push(i);
  return stale;
}

// References become filenames in the file relay; keep them to a safe set
// so a hostile reference can never escape the relay directory.
function safeName(reference) {
  const s = String(reference || '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!s || s === '.' || s === '..') throw new Error('Invalid order reference.');
  return s;
}

class FileRelayAdapter {
  constructor({ dir } = {}) {
    this.kind = 'file';
    this.dir = dir || defaultRelayDir();
    // Publish-state identity: hashes remembered for one relay dir
    // must never skip writes into another (empty) dir.
    this.stateKey = `file:${this.dir}`;
  }

  // Changed chunks and profile first, manifest last: a reader that
  // sees the new manifest can rely on every chunk it names already
  // being on disk. Unchanged chunks (plan hashes) are not rewritten;
  // stale chunk files from a larger previous snapshot are removed by
  // remembered count, or by filename sweep when the count is unknown.
  async writeSnapshot(manifest, chunks, profile, plan = null) {
    fs.mkdirSync(this.dir, { recursive: true });
    const writes = plannedChunkWrites(chunks, plan);
    for (const i of writes) {
      writeJsonAtomic(
        path.join(this.dir, `chunk-${String(i).padStart(3, '0')}.json`), chunks[i]);
    }
    let staleDeleted = 0;
    const stale = plannedStaleIndices(chunks.length, plan);
    if (stale) {
      for (const i of stale) {
        const file = path.join(this.dir, `chunk-${String(i).padStart(3, '0')}.json`);
        if (fs.existsSync(file)) { fs.unlinkSync(file); staleDeleted += 1; }
      }
    } else {
      for (const name of fs.readdirSync(this.dir)) {
        const m = /^chunk-(\d+)\.json$/.exec(name);
        if (m && Number(m[1]) >= chunks.length) {
          fs.unlinkSync(path.join(this.dir, name));
          staleDeleted += 1;
        }
      }
    }
    writeJsonAtomic(path.join(this.dir, 'profile.json'), profile);
    writeJsonAtomic(path.join(this.dir, 'manifest.json'), manifest);
    return {
      version: manifest.version,
      chunk_count: chunks.length,
      dir: this.dir,
      chunks_written: writes.length,
      chunks_skipped: chunks.length - writes.length,
      stale_chunks_deleted: staleDeleted,
      manifest_written: true,
    };
  }

  // Order docs dropped by the (future) customer client / import tests as
  // orders/<idempotency_key>.json. Missing dir = empty queue.
  async readOrderQueue() {
    const ordersDir = path.join(this.dir, 'orders');
    if (!fs.existsSync(ordersDir)) return [];
    return fs.readdirSync(ordersDir)
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => JSON.parse(fs.readFileSync(path.join(ordersDir, n), 'utf8')));
  }

  // Feedback docs dropped as feedback/<doc>.json (file-relay twin of
  // the customer_feedback collection; tests + desk development).
  async readFeedbackQueue() {
    const dir = path.join(this.dir, 'feedback');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => ({
        doc_id: n.replace(/\.json$/, ''),
        ...JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')),
      }))
      .filter((d) => d.relay_status === 'pending');
  }

  async writeOrderStatus(reference, statusDoc) {
    const statusDir = path.join(this.dir, 'status');
    fs.mkdirSync(statusDir, { recursive: true });
    writeJsonAtomic(path.join(statusDir, `${safeName(reference)}.json`), statusDoc);
  }

  // Status docs carrying a customer-confirmed receipt stamp
  // (customer_received_at), file-relay twin of the Firestore query
  // below. The doc id is the order's idempotency_key.
  async readCustomerReceivedQueue() {
    const statusDir = path.join(this.dir, 'status');
    if (!fs.existsSync(statusDir)) return [];
    const cutoff = receivedWindowStart().getTime();
    return fs.readdirSync(statusDir)
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => ({
        doc_id: n.replace(/\.json$/, ''),
        ...JSON.parse(fs.readFileSync(path.join(statusDir, n), 'utf8')),
      }))
      .filter((d) => d.customer_received_at
        && !d.customer_received_drained_at
        && (receivedStampMs(d.customer_received_at) ?? cutoff) >= cutoff);
  }

  // Stamp a status doc drained so it leaves the received queue.
  async markCustomerReceivedDrained(docId) {
    const statusDir = path.join(this.dir, 'status');
    fs.mkdirSync(statusDir, { recursive: true });
    const file = path.join(statusDir, `${safeName(docId)}.json`);
    const cur = fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    writeJsonAtomic(file, {
      ...cur,
      customer_received_drained_at: new Date().toISOString(),
    });
  }

  async readPrescriptionReuploadQueue() {
    const dir = path.join(this.dir, 'prescription-reuploads');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort()
      .map((n) => ({ doc_id: n.replace(/\.json$/, ''),
        ...JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) }))
      .filter((d) => d.relay_status === 'pending');
  }

  async updatePrescriptionReuploadDoc(docId, patch) {
    const dir = path.join(this.dir, 'prescription-reuploads');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safeName(docId)}.json`);
    const cur = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    writeJsonAtomic(file, { ...cur, ...patch });
  }
}

// Is a shop Firebase project configured (without initializing it)?
// UI key file (Bookers page) or the env key path — the two sources
// bookerFirebase.resolveCredentials() knows. Existence only; the key
// material is never read here.
function isFirebaseConfigured() {
  const { uiKeyPath, legacyUiKeyPath } = require('./bookerFirebase');
  if (fs.existsSync(uiKeyPath()) || fs.existsSync(legacyUiKeyPath())) return true;
  const envKey = process.env.BOOKER_FIREBASE_KEY_PATH;
  return Boolean(envKey && fs.existsSync(path.resolve(envKey)));
}

// 'firebase' | 'file' — see the header for the auto rule.
function resolveRelayMode(env = process.env) {
  const raw = String(env.CUSTOMER_APP_RELAY || '').trim().toLowerCase();
  if (raw === 'firebase') return 'firebase';
  if (raw === 'file' || raw === 'off' || raw === 'none') return 'file';
  return isFirebaseConfigured() ? 'firebase' : 'file';
}

function chunkDocId(index) {
  return `chunk-${String(index).padStart(3, '0')}`;
}

class FirebaseRelayAdapter {
  // db / dbProvider are injectable for tests (mock Firestore). In
  // production neither is passed and the handle comes from
  // bookerFirebase.ensureDb() — the shop's Booker project, shared.
  // An explicit keyPath is an existence gate only (Phase 1 stub
  // semantics, kept): a caller that names a missing key file gets the
  // loud not-configured error and never silently falls back to
  // whatever project happens to be configured.
  constructor({ db = null, dbProvider = null, keyPath = null } = {}) {
    this.kind = 'firebase';
    // Publish-state identity. The shop has one Firebase project
    // (Bookers-page config); switching projects is not detectable
    // here without resolving the Admin app, so a project switch
    // needs one forced publish (publishCatalogue { force: true }).
    this.stateKey = 'firebase';
    this.injectedDb = db;
    this.dbProvider = dbProvider;
    this.keyPath = keyPath;
    this.configured = Boolean(db || dbProvider)
      || (keyPath ? fs.existsSync(keyPath) : isFirebaseConfigured());
  }

  notConfigured(detail) {
    const err = new Error(
      'Customer app live relay not configured: no Firebase service '
      + 'account found for the customer app. Configure the shop '
      + 'Firebase project on the Bookers page (service account + web '
      + 'config), paste server/firestore.rules into the Firebase '
      + 'console, or set CUSTOMER_APP_RELAY=file to use the file relay.'
      + (detail ? ` (${detail})` : ''));
    err.code = 'CUSTOMER_APP_RELAY_NOT_CONFIGURED';
    err.status = 503;
    return err;
  }

  async resolveDb() {
    if (this.injectedDb) {
      return typeof this.injectedDb === 'function'
        ? this.injectedDb() : this.injectedDb;
    }
    if (this.dbProvider) return this.dbProvider();
    if (this.keyPath && !fs.existsSync(this.keyPath)) {
      throw this.notConfigured(`key file not found: ${this.keyPath}`);
    }
    // Lazy require: keeps this module loadable (and unit-testable with
    // a mock) without firebase-admin / the DB pool, and avoids any
    // require cycle through bookerFirebase.
    const bookerFirebase = require('./bookerFirebase');
    const db = await bookerFirebase.ensureDb();
    if (!db) throw this.notConfigured(bookerFirebase.getInitError() || undefined);
    return db;
  }

  // Batched changed-chunk writes first, manifest LAST (a client that
  // sees the new manifest can rely on every chunk it names; the
  // manifest write also happens on an unchanged publish, refreshing
  // published_at and proving relay contact), stale chunk docs from a
  // larger previous snapshot deleted after the manifest flips (a
  // client still reading the old manifest keeps its chunks until the
  // new one is visible).
  //
  // Perf Batch 4 lane C: stale ids come from the remembered previous
  // chunk count (chunk-<new> .. chunk-<previous-1>, constructed ids,
  // zero reads) — the old code downloaded the ENTIRE chunk
  // collection after every publish just to list ids. Only when the
  // previous count is unknown (first publish after upgrade with no
  // publish log, relay switch) does it sweep once with select() and
  // no fields, which returns document ids without bodies.
  async writeSnapshot(manifest, chunks, profile, plan = null) {
    const db = await this.resolveDb();
    const chunkCol = db.collection(COLLECTIONS.chunks);
    const writes = plannedChunkWrites(chunks, plan);
    for (let i = 0; i < writes.length; i += BATCH_LIMIT) {
      const batch = db.batch();
      writes.slice(i, i + BATCH_LIMIT).forEach((chunkIndex) => {
        batch.set(chunkCol.doc(chunkDocId(chunkIndex)), chunks[chunkIndex]);
      });
      await batch.commit();
    }
    await db.collection(COLLECTIONS.manifest).doc(MANIFEST_DOC_ID).set({
      ...manifest,
      profile,
    });
    const staleIndices = plannedStaleIndices(chunks.length, plan);
    let staleRefs;
    if (staleIndices) {
      staleRefs = staleIndices.map((i) => chunkCol.doc(chunkDocId(i)));
    } else {
      const existing = typeof chunkCol.select === 'function'
        ? await chunkCol.select().get()
        : await chunkCol.get();
      staleRefs = [];
      existing.forEach((doc) => {
        const m = /^chunk-(\d+)$/.exec(doc.id);
        if (m && Number(m[1]) >= chunks.length) staleRefs.push(doc.ref);
      });
    }
    for (let i = 0; i < staleRefs.length; i += BATCH_LIMIT) {
      const batch = db.batch();
      staleRefs.slice(i, i + BATCH_LIMIT).forEach((ref) => batch.delete(ref));
      await batch.commit();
    }
    return {
      version: manifest.version,
      chunk_count: chunks.length,
      relay: 'firebase',
      chunks_written: writes.length,
      chunks_skipped: chunks.length - writes.length,
      stale_chunks_deleted: staleRefs.length,
      manifest_written: true,
    };
  }

  // Pending order docs the customer app created, oldest first where
  // the client stamped created_at. Each doc carries its Firestore id
  // as doc_id so the watcher can stamp relay_status back on it.
  async readOrderQueue() {
    const db = await this.resolveDb();
    const snap = await db.collection(COLLECTIONS.orders)
      .where('relay_status', '==', 'pending').get();
    const docs = [];
    snap.forEach((doc) => docs.push({ doc_id: doc.id, ...(doc.data() || {}) }));
    docs.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    return docs;
  }

  // Status doc id is the order's idempotency_key when known (the
  // customer app knows it from the moment it places the order, long
  // before the desk assigns a CP- reference, so it can listen on this
  // doc immediately); reference is the fallback id. Merge-write so a
  // uid stamped by the watcher survives later desk transitions.
  async writeOrderStatus(reference, statusDoc) {
    const db = await this.resolveDb();
    const docId = safeName(statusDoc?.idempotency_key || reference);
    await db.collection(COLLECTIONS.status).doc(docId).set({
      ...statusDoc,
      reference: reference || statusDoc?.reference || null,
      updated_at: new Date().toISOString(),
    }, { merge: true });
    return { doc_id: docId };
  }

  // Stamp relay bookkeeping (imported/failed + reference/error) back
  // onto the customer_orders doc the app created.
  async updateOrderDoc(docId, patch) {
    const db = await this.resolveDb();
    await db.collection(COLLECTIONS.orders).doc(safeName(docId)).set(
      { ...patch, relay_updated_at: new Date().toISOString() }, { merge: true });
  }

  // Live pending-order listener (bookerWatcher pattern). handler
  // receives each added doc snapshot; the caller serializes handling.
  async readFeedbackQueue() {
    const db = await this.resolveDb();
    const snap = await db.collection(COLLECTIONS.feedback)
      .where('relay_status', '==', 'pending').get();
    const docs = [];
    snap.forEach((doc) => docs.push({ doc_id: doc.id, ...(doc.data() || {}) }));
    docs.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
    return docs;
  }

  async updateFeedbackDoc(docId, patch) {
    const db = await this.resolveDb();
    await db.collection(COLLECTIONS.feedback).doc(safeName(docId)).set(
      { ...patch, relay_updated_at: new Date().toISOString() }, { merge: true });
  }

  // Authenticated round-trip proving Google accepts the saved key
  // right now (supervisor health probe). Mock DBs in tests exercise
  // the same write+read through bookerFirebase.probeConnection.
  async probeConnection() {
    const db = await this.resolveDb();
    return require('./bookerFirebase').probeConnection(db);
  }

  async watchPendingFeedback(handler, onError) {
    const db = await this.resolveDb();
    return db.collection(COLLECTIONS.feedback)
      .where('relay_status', '==', 'pending')
      .onSnapshot((snap) => {
        snap.docChanges().forEach((ch) => {
          if (ch.type === 'added') handler(ch.doc);
        });
      }, (err) => {
        if (onError) onError(err);
        else console.error('[customer-app] feedback listener error:', err.message);
      });
  }

  // Customer-confirmed receipt stamps: status docs where the app
  // wrote customer_received_at (its one allowed client write, see
  // firestore.rules). The watcher drains each stamp into
  // order_requests.customer_received_at. Inequality on one field —
  // no composite index needed; docs without the field never match.
  async readCustomerReceivedQueue() {
    const db = await this.resolveDb();
    // Bounded window (Perf Batch 2): single-field range, no
    // composite index. Docs without the field never match; drained
    // docs are filtered here so the watcher does no DB work for them.
    const snap = await db.collection(COLLECTIONS.status)
      .where('customer_received_at', '>=', receivedWindowStart()).get();
    const docs = [];
    snap.forEach((doc) => docs.push({ doc_id: doc.id, ...(doc.data() || {}) }));
    return docs.filter((d) => d.customer_received_at
      && !d.customer_received_drained_at);
  }

  async markCustomerReceivedDrained(docId) {
    const db = await this.resolveDb();
    await db.collection(COLLECTIONS.status).doc(safeName(docId)).set(
      { customer_received_drained_at: new Date().toISOString() },
      { merge: true });
  }

  async watchCustomerReceived(handler, onError) {
    const db = await this.resolveDb();
    // Window fixed at watch start: bounds the initial snapshot to
    // recent stamps; every NEW stamp is after the cutoff by
    // construction. Auth recovery re-watches and recomputes it.
    return db.collection(COLLECTIONS.status)
      .where('customer_received_at', '>=', receivedWindowStart())
      .onSnapshot((snap) => {
        snap.docChanges().forEach((ch) => {
          // 'added' covers stamps made while the PC was off (initial
          // snapshot) and 'modified' a stamp landing on a doc that
          // already existed without one... a doc only enters this
          // query once the field is set, so both are handled; the
          // drain is idempotent (first stamp wins in the DB).
          // Drained docs re-enter on restart snapshot — skip them
          // here so history costs no DB query per doc.
          if ((ch.type === 'added' || ch.type === 'modified')
              && !ch.doc.data()?.customer_received_drained_at) handler(ch.doc);
        });
      }, (err) => {
        if (onError) onError(err);
        else console.error('[customer-app] received listener error:', err.message);
      });
  }

  async readPrescriptionReuploadQueue() {
    const db = await this.resolveDb();
    const snap = await db.collection(COLLECTIONS.prescriptionReuploads)
      .where('relay_status', '==', 'pending').get();
    const docs = [];
    snap.forEach((doc) => docs.push({ doc_id: doc.id, ...(doc.data() || {}) }));
    return docs;
  }

  async watchPrescriptionReuploads(handler, onError) {
    const db = await this.resolveDb();
    return db.collection(COLLECTIONS.prescriptionReuploads)
      .where('relay_status', '==', 'pending')
      .onSnapshot((snap) => {
        snap.docChanges().forEach((ch) => {
          if (ch.type === 'added') handler(ch.doc);
        });
      }, (err) => {
        if (onError) onError(err);
        else console.error('[customer-app] prescription reupload listener error:', err.message);
      });
  }

  async updatePrescriptionReuploadDoc(docId, patch) {
    const db = await this.resolveDb();
    await db.collection(COLLECTIONS.prescriptionReuploads).doc(safeName(docId)).set(
      { ...patch, relay_updated_at: new Date().toISOString() }, { merge: true });
  }

  async watchPendingOrders(handler, onError) {
    const db = await this.resolveDb();
    return db.collection(COLLECTIONS.orders)
      .where('relay_status', '==', 'pending')
      .onSnapshot((snap) => {
        snap.docChanges().forEach((ch) => {
          if (ch.type === 'added') handler(ch.doc);
        });
      }, (err) => {
        if (onError) onError(err);
        else console.error('[customer-app] relay listener error:', err.message);
      });
  }
}

function getRelayAdapter() {
  return resolveRelayMode() === 'firebase'
    ? new FirebaseRelayAdapter()
    : new FileRelayAdapter();
}

module.exports = {
  COLLECTIONS,
  MANIFEST_DOC_ID,
  FileRelayAdapter,
  FirebaseRelayAdapter,
  getRelayAdapter,
  resolveRelayMode,
  isFirebaseConfigured,
  defaultRelayDir,
  chunkDocId,
  RECEIVED_WINDOW_MS,
  receivedWindowStart,
};
