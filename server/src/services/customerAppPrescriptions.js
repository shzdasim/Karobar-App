// City Pharmacy customer app — prescription file uploads (2026-12-16).
//
// The Android app uploads prescription photos/PDFs through a Firestore
// chunked-base64 relay (2026-12-19: Firebase Storage needs a Blaze
// plan / provisioned bucket, which the shop does not have — uploads
// failed "Object does not exist at location"). No paid plan needed:
// Firestore is already the order relay.
//
//   customer_prescription_uploads/{uploadId}          manifest doc
//   customer_prescription_uploads/{uploadId}/chunks/{index}
//        { uid, index, data: base64 of <=600 KiB raw bytes }
//   (base64 doc ~800 KB, safely under Firestore's 1 MiB doc limit)
//
// Images are compressed on-device (max 2048px, JPEG quality steps,
// target <=1.2 MiB); PDFs are accepted up to 3 MiB raw. Hard relay cap
// 3 MiB/file, max 6 chunks. The order doc carries ONLY metadata:
//
//   prescription_files: [{ storage_path, file_name, content_type,
//     size_bytes, uploaded_at, relay: 'firestore', upload_id,
//     sha256, chunk_count }]
//
// storage_path stays the logical prescriptions/{uid}/{draft}/<file>
// identifier (binding + local naming); relay/upload_id/sha256/
// chunk_count say where the bytes actually are. LEGACY files without
// relay fields are fetched from Firebase Storage exactly as before
// (backward compat for orders placed by older app builds).
//
// No URLs ever: a download URL is a bearer credential for a medical
// document, so the order payload carries a storage path and the shop
// PC pulls the bytes itself through the Admin SDK (which bypasses
// Storage rules) into local storage. The desk then views/downloads
// through an authenticated, permission-gated, audited endpoint
// (routes/customerAppOrders.js) — the file is never public, never
// guessable, and every view/download/accept/reject is in the audit
// log.
//
// Validation is strict because the metadata is client-claimed:
//   - at most 5 files, each <= 10 MB (declared AND actual bytes)
//   - jpg/png/webp/pdf only, content_type must match the extension,
//     and the downloaded bytes must sniff as that type
//   - storage_path must be prescriptions/{uid}/<name> for the SAME uid
//     that placed the order (a customer cannot attach someone else's
//     prescription, or a catalogue/other object, by naming its path)
//   - no URL-shaped values anywhere in the metadata
//
// Local copies land under <storage>/prescriptions/ (the existing
// sale-invoice prescription directory) so convert-to-invoice can
// attach them through the existing sale_invoice_prescriptions
// mechanism. Until convert, the order row's prescription_files JSON
// is the record: metadata + download_status + local_path per file.
//
// Adapters are mockable. Legacy: anything with
// download(storagePath) -> Buffer | { buffer }. Relay: anything with
// fetchRelayUpload(file, order) -> Buffer, deleteRelayUpload(uploadId),
// listStaleRelayUploads(cutoffIso, limit) -> [{id, created_at}].
// Production defaults use the Admin SDK on the shop's Booker project
// (Firestore for the relay; Storage only for legacy files). Tests
// inject mocks via deps.storage / deps.prescriptionRelay or
// __setStorageAdapterForTests() / __setRelayAdapterForTests().
//
// After a relay file is safely on local disk its Firestore chunks are
// deleted (medical document: no reason to keep a cloud copy). Uploads
// never attached to an order (abandoned checkout) are swept by
// cleanupStalePrescriptionUploads() after 7 days (watcher supervisor,
// hourly); the manifest also carries expires_at for an optional
// Firestore TTL policy.
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { sniffMime, ensurePrescriptionsTable } = require('./prescriptions');
const { storageRoot } = require('../routes/storageFiles');

const MAX_PRESCRIPTION_FILES = 5;
const MAX_PRESCRIPTION_BYTES = 10 * 1024 * 1024; // 10 MB (legacy Storage files)
// Firestore relay limits — MUST match Android PrescriptionFileRules
// and firestore.rules.
const RELAY_COLLECTION = 'customer_prescription_uploads';
const MAX_RELAY_BYTES = 3 * 1024 * 1024; // 3 MiB raw (PDF cap; images compress far below)
const RELAY_CHUNK_RAW_BYTES = 600 * 1024; // 600 KiB raw -> ~800 KB base64 doc
const MAX_RELAY_CHUNKS = Math.ceil(MAX_RELAY_BYTES / RELAY_CHUNK_RAW_BYTES); // 6
const RELAY_STALE_MS = 7 * 24 * 60 * 60 * 1000;

function relayChunkCount(sizeBytes) {
  return Math.ceil(Number(sizeBytes) / RELAY_CHUNK_RAW_BYTES);
}

// extension -> the only content_type accepted for it.
const ALLOWED_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

class PrescriptionError extends Error {
  constructor(status, code, message, field) {
    super(message);
    this.status = status;
    this.code = code;
    if (field) this.errors = { [field]: [message] };
  }
}
const reject = (code, message, field) => new PrescriptionError(422, code, message, field);

const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;

function normalizeUploadedAt(value, field) {
  let date = null;
  if (typeof value === 'number' && Number.isFinite(value)) date = new Date(value);
  else if (typeof value === 'string' && value.trim()) date = new Date(value.trim());
  if (!date || Number.isNaN(date.getTime())) {
    throw reject('prescription_file_invalid',
      'prescription_files[].uploaded_at must be an ISO timestamp.', field);
  }
  return date.toISOString();
}

// Validate + normalize the client-claimed metadata. `uid` is the
// order-placing customer's Firebase uid (watcher actor.relayUid, or
// payload uid on the desk import endpoint). Files without a uid to
// scope them to are refused: ownership cannot be proven.
// Returns [] for absent/empty. Throws PrescriptionError (422).
function validatePrescriptionFiles(input, { uid } = {}) {
  if (input === undefined || input === null) return [];
  const field = 'prescription_files';
  if (!Array.isArray(input)) {
    throw reject('prescription_files_invalid',
      'prescription_files must be an array.', field);
  }
  if (input.length > MAX_PRESCRIPTION_FILES) {
    throw reject('prescription_files_too_many',
      `At most ${MAX_PRESCRIPTION_FILES} prescription files can be attached to an order.`,
      field);
  }
  if (!input.length) return [];
  const ownerUid = String(uid || '').trim();
  if (!ownerUid || ownerUid.includes('/') || ownerUid.length > 128) {
    throw reject('prescription_uid_required',
      'Prescription files must be scoped to the customer account that uploaded them (uid missing).',
      field);
  }
  const seenPaths = new Set();
  const seenUploadIds = new Set();
  return input.map((raw, idx) => {
    const at = `${field}.${idx}`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw reject('prescription_file_invalid',
        'Each prescription file must be a metadata object.', at);
    }
    // No URLs, in any field, under any key: paths only.
    for (const [key, value] of Object.entries(raw)) {
      if (/url/i.test(key)) {
        throw reject('prescription_file_url_forbidden',
          'Prescription files are referenced by storage_path only — URLs are not accepted.',
          `${at}.${key}`);
      }
      if (typeof value === 'string' && URL_LIKE.test(value.trim())) {
        throw reject('prescription_file_url_forbidden',
          'Prescription files are referenced by storage_path only — URLs are not accepted.',
          `${at}.${key}`);
      }
    }
    const storagePath = String(raw.storage_path || '').trim();
    const segments = storagePath.split('/');
    const segmentOk = (s) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s)
      && s !== '.' && s !== '..';
    if (segments.length < 3
      || segments[0] !== 'prescriptions'
      || segments[1] !== ownerUid
      || !segments.slice(2).every(segmentOk)) {
      throw reject('prescription_file_path_invalid',
        'storage_path must be prescriptions/{uid}/<file> for the customer who placed the order.',
        `${at}.storage_path`);
    }
    if (seenPaths.has(storagePath)) {
      throw reject('prescription_file_duplicate',
        'The same prescription file is attached twice.', `${at}.storage_path`);
    }
    seenPaths.add(storagePath);

    const fileName = String(raw.file_name || '').trim();
    if (!fileName || fileName.length > 255
      || fileName.includes('/') || fileName.includes('\\')
      || fileName.startsWith('.')) {
      throw reject('prescription_file_invalid',
        'file_name must be a plain file name.', `${at}.file_name`);
    }
    const ext = path.extname(fileName).toLowerCase();
    const expectedType = ALLOWED_TYPES[ext];
    if (!expectedType) {
      throw reject('prescription_file_type_invalid',
        'Prescription files must be JPG, PNG, WEBP or PDF.', `${at}.file_name`);
    }
    // The stored object name must carry the same extension the desk
    // will be told about — no renaming a .exe claim into a .jpg.
    if (path.extname(segments[segments.length - 1]).toLowerCase() !== ext) {
      throw reject('prescription_file_type_invalid',
        'storage_path and file_name must have the same file type.',
        `${at}.storage_path`);
    }
    const contentType = String(raw.content_type || '').trim().toLowerCase();
    if (contentType !== expectedType) {
      throw reject('prescription_file_type_invalid',
        `content_type must be ${expectedType} for a ${ext} prescription file.`,
        `${at}.content_type`);
    }
    const sizeBytes = Number(raw.size_bytes);
    if (!Number.isInteger(sizeBytes) || sizeBytes < 1
      || sizeBytes > MAX_PRESCRIPTION_BYTES) {
      throw reject('prescription_file_size_invalid',
        `Each prescription file must be between 1 byte and ${MAX_PRESCRIPTION_BYTES / (1024 * 1024)} MB.`,
        `${at}.size_bytes`);
    }
    // Relay (new) vs legacy Storage (no relay fields). Anything else
    // claiming a relay is refused — never guess where bytes live.
    const relay = raw.relay === undefined || raw.relay === null
      ? null : String(raw.relay).trim().toLowerCase();
    let relayFields = { relay: null, upload_id: null, sha256: null, chunk_count: null };
    if (relay !== null) {
      if (relay !== 'firestore') {
        throw reject('prescription_file_relay_invalid',
          'prescription_files[].relay must be "firestore" when present.',
          `${at}.relay`);
      }
      const uploadId = String(raw.upload_id || '').trim();
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(uploadId)) {
        throw reject('prescription_file_upload_id_invalid',
          'prescription_files[].upload_id is missing or malformed.',
          `${at}.upload_id`);
      }
      if (seenUploadIds.has(uploadId)) {
        throw reject('prescription_file_duplicate',
          'The same prescription upload is attached twice.', `${at}.upload_id`);
      }
      seenUploadIds.add(uploadId);
      // The logical storage_path binds the upload to this order draft:
      // prescriptions/{uid}/{draft}/{upload_id}-{file_name}.
      if (!segments[segments.length - 1].startsWith(`${uploadId}-`)) {
        throw reject('prescription_file_path_invalid',
          'storage_path must name the relay upload_id for this order draft.',
          `${at}.storage_path`);
      }
      const sha256 = String(raw.sha256 || '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha256)) {
        throw reject('prescription_file_hash_invalid',
          'prescription_files[].sha256 must be the hex SHA-256 of the file.',
          `${at}.sha256`);
      }
      if (sizeBytes > MAX_RELAY_BYTES) {
        throw reject('prescription_file_size_invalid',
          `Each relayed prescription file must be ${MAX_RELAY_BYTES / (1024 * 1024)} MB or smaller `
          + '(photos are compressed on the phone; PDFs over 3 MB must be split or re-scanned smaller).',
          `${at}.size_bytes`);
      }
      const chunkCount = Number(raw.chunk_count);
      if (!Number.isInteger(chunkCount) || chunkCount !== relayChunkCount(sizeBytes)) {
        throw reject('prescription_file_chunk_count_invalid',
          'prescription_files[].chunk_count does not match size_bytes.',
          `${at}.chunk_count`);
      }
      relayFields = { relay, upload_id: uploadId, sha256, chunk_count: chunkCount };
    }
    return {
      storage_path: storagePath,
      file_name: fileName,
      content_type: contentType,
      size_bytes: sizeBytes,
      uploaded_at: normalizeUploadedAt(raw.uploaded_at, `${at}.uploaded_at`),
      ...relayFields,
      download_status: 'pending',
      local_path: null,
      downloaded_at: null,
      download_error: null,
      relay_cleaned_at: null,
    };
  });
}

// Tolerant read of the stored JSON (desk serialization / hold logic).
function parsePrescriptionFiles(value) {
  if (Array.isArray(value)) return value;
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

// Desk-safe view of one file: no storage_path, no local_path — the
// desk addresses files by index through the audited endpoint.
function serializePrescriptionFile(file, index) {
  return {
    index,
    file_name: file.file_name || null,
    content_type: file.content_type || null,
    size_bytes: Number(file.size_bytes) || 0,
    uploaded_at: file.uploaded_at || null,
    download_status: file.download_status || 'pending',
    download_error: file.download_error || null,
    available: file.download_status === 'downloaded' && Boolean(file.local_path),
    is_image: String(file.content_type || '').startsWith('image/'),
    is_pdf: file.content_type === 'application/pdf',
  };
}

// ---- adapters (mockable) -------------------------------------------------
let adapterOverride = null;
function __setStorageAdapterForTests(adapter) {
  adapterOverride = adapter || null;
}
let relayAdapterOverride = null;
function __setRelayAdapterForTests(adapter) {
  relayAdapterOverride = adapter || null;
}

// Pure reassembly + verification of one relay upload. `manifest` is the
// customer_prescription_uploads doc, `chunkDocs` its chunks subcollection
// docs ({index, data}), `expected` the order-file metadata (+ uid /
// orderDraftId when known). Every mismatch throws a distinct, honest
// error — a corrupt or swapped upload must never reach the pharmacist
// as if it were the customer's prescription. Returns the file Buffer.
function reassembleRelayUpload(manifest, chunkDocs, expected = {}) {
  const fail = (msg) => { throw new Error(`Prescription relay upload ${msg}`); };
  if (!manifest || typeof manifest !== 'object') fail('manifest is missing (upload not found).');
  if (manifest.status !== 'complete') {
    fail(`is not complete (status: ${manifest.status || 'unknown'}).`);
  }
  if (expected.uid && String(manifest.uid || '') !== String(expected.uid)) {
    fail('belongs to a different customer account.');
  }
  if (expected.orderDraftId
    && String(manifest.order_draft_id || '') !== String(expected.orderDraftId)) {
    fail('belongs to a different order draft.');
  }
  const sizeBytes = Number(manifest.size_bytes);
  const chunkCount = Number(manifest.chunk_count);
  const sha256 = String(manifest.sha256 || '').toLowerCase();
  if (!Number.isInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > MAX_RELAY_BYTES) {
    fail(`declares an invalid size (${manifest.size_bytes}).`);
  }
  if (!Number.isInteger(chunkCount) || chunkCount !== relayChunkCount(sizeBytes)
    || chunkCount > MAX_RELAY_CHUNKS) {
    fail(`declares an invalid chunk_count (${manifest.chunk_count}).`);
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) fail('declares an invalid sha256.');
  if (expected.size_bytes != null && Number(expected.size_bytes) !== sizeBytes) {
    fail('size does not match the order metadata.');
  }
  if (expected.sha256 && String(expected.sha256).toLowerCase() !== sha256) {
    fail('hash does not match the order metadata.');
  }
  if (expected.chunk_count != null && Number(expected.chunk_count) !== chunkCount) {
    fail('chunk_count does not match the order metadata.');
  }
  if (expected.content_type
    && String(manifest.content_type || '') !== String(expected.content_type)) {
    fail('content_type does not match the order metadata.');
  }
  if (!Array.isArray(chunkDocs) || chunkDocs.length !== chunkCount) {
    fail(`has ${Array.isArray(chunkDocs) ? chunkDocs.length : 0} of ${chunkCount} chunks.`);
  }
  const byIndex = new Map();
  for (const doc of chunkDocs) {
    const index = Number(doc?.index);
    if (!Number.isInteger(index) || index < 0 || index >= chunkCount) {
      fail(`has a chunk with invalid index (${doc?.index}).`);
    }
    if (byIndex.has(index)) fail(`has chunk ${index} twice.`);
    if (expected.uid && doc.uid != null && String(doc.uid) !== String(expected.uid)) {
      fail('has a chunk belonging to a different customer account.');
    }
    const data = String(doc?.data || '');
    if (!data || data.length % 4 !== 0
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      fail(`chunk ${index} is not valid base64.`);
    }
    const buf = Buffer.from(data, 'base64');
    // Strict round-trip: Buffer.from silently ignores some junk.
    if (buf.toString('base64') !== data) fail(`chunk ${index} is not valid base64.`);
    const expectedRaw = index === chunkCount - 1
      ? sizeBytes - RELAY_CHUNK_RAW_BYTES * (chunkCount - 1)
      : RELAY_CHUNK_RAW_BYTES;
    if (buf.length !== expectedRaw) {
      fail(`chunk ${index} is ${buf.length} bytes, expected ${expectedRaw}.`);
    }
    byIndex.set(index, buf);
  }
  const buffer = Buffer.concat(
    Array.from({ length: chunkCount }, (_, i) => byIndex.get(i)));
  if (buffer.length !== sizeBytes) {
    fail(`reassembled to ${buffer.length} bytes, expected ${sizeBytes}.`);
  }
  const actualSha = crypto.createHash('sha256').update(buffer).digest('hex');
  if (actualSha !== sha256) {
    fail('failed its SHA-256 check (corrupt or tampered) — ask the customer to re-upload.');
  }
  return buffer;
}

// Production relay adapter: Firestore via Admin SDK (bypasses rules).
function firestoreRelayAdapter() {
  async function db() {
    const bookerFirebase = require('./bookerFirebase');
    const live = await bookerFirebase.ensureDb();
    if (!live) {
      const err = new Error(
        'Firebase is not configured: configure the shop Firebase project '
        + 'on the Bookers page first.'
        + (bookerFirebase.getInitError()
          ? ` (${bookerFirebase.getInitError()})` : ''));
      err.code = 'CUSTOMER_APP_FIREBASE_NOT_CONFIGURED';
      err.status = 503;
      throw err;
    }
    return live;
  }
  return {
    kind: 'firestore-relay',
    async fetchRelayUpload(file, order) {
      const firestore = await db();
      const ref = firestore.collection(RELAY_COLLECTION).doc(file.upload_id);
      const snap = await ref.get();
      if (!snap.exists) {
        throw new Error('Prescription relay upload manifest is missing '
          + '(upload not found — it may have expired; ask the customer to re-upload).');
      }
      const chunksSnap = await ref.collection('chunks').get();
      return reassembleRelayUpload(snap.data(),
        chunksSnap.docs.map((d) => d.data()), {
          uid: order?.relay_uid || null,
          orderDraftId: order?.idempotency_key || null,
          size_bytes: file.size_bytes,
          sha256: file.sha256,
          chunk_count: file.chunk_count,
          content_type: file.content_type,
        });
    },
    async deleteRelayUpload(uploadId) {
      const firestore = await db();
      const ref = firestore.collection(RELAY_COLLECTION).doc(uploadId);
      const chunksSnap = await ref.collection('chunks').get();
      const batch = firestore.batch();
      chunksSnap.docs.forEach((d) => batch.delete(d.ref));
      batch.delete(ref);
      await batch.commit();
    },
    async listStaleRelayUploads(cutoffIso, limit) {
      const firestore = await db();
      const snap = await firestore.collection(RELAY_COLLECTION)
        .where('created_at', '<', cutoffIso)
        .limit(limit)
        .get();
      return snap.docs.map((d) => ({ id: d.id, created_at: d.data()?.created_at || null }));
    },
  };
}
function resolveRelayAdapter(deps = {}) {
  return deps.prescriptionRelay || relayAdapterOverride || firestoreRelayAdapter();
}

// Delete one relay upload's cloud copy (after local import, or stale
// sweep). Best-effort by contract of the callers that ignore failure:
// the local file is already safe, and the stale sweep retries.
async function cleanupRelayUpload(uploadId, deps = {}) {
  if (!uploadId) return false;
  await resolveRelayAdapter(deps).deleteRelayUpload(uploadId);
  return true;
}

// Sweep relay uploads older than RELAY_STALE_MS (abandoned checkouts,
// cancelled uploads, imported files whose cleanup failed). Bounded
// per run; returns { scanned, deleted, failed }.
async function cleanupStalePrescriptionUploads(deps = {}) {
  const adapter = resolveRelayAdapter(deps);
  if (typeof adapter.listStaleRelayUploads !== 'function') {
    return { scanned: 0, deleted: 0, failed: 0, skipped: 'adapter-unsupported' };
  }
  const nowMs = deps.now ? deps.now() : Date.now();
  const maxAgeMs = Number(deps.maxAgeMs) > 0 ? Number(deps.maxAgeMs) : RELAY_STALE_MS;
  const cutoffIso = new Date(nowMs - maxAgeMs).toISOString();
  const limit = Math.min(Math.max(Number(deps.limit) || 50, 1), 200);
  const stale = await adapter.listStaleRelayUploads(cutoffIso, limit);
  let deleted = 0;
  let failed = 0;
  for (const item of stale || []) {
    try {
      await adapter.deleteRelayUpload(item.id);
      deleted += 1;
    } catch (e) {
      failed += 1;
      console.error('[customer-app] stale prescription relay cleanup failed '
        + `for ${item.id}:`, e.message);
    }
  }
  return { scanned: (stale || []).length, deleted, failed, cutoff: cutoffIso };
}

// Production adapter: Firebase Admin Storage bucket of the shop's
// configured project. Lazy require keeps this module loadable (and
// the validator unit-testable) without firebase-admin configured.
function firebaseStorageAdapter() {
  return {
    kind: 'firebase-admin-storage',
    async download(storagePath) {
      const bookerFirebase = require('./bookerFirebase');
      const bucket = await bookerFirebase.ensureStorageBucket();
      const [buffer] = await bucket.file(storagePath).download();
      return buffer;
    },
  };
}
function resolveAdapter(deps = {}) {
  return deps.storage || adapterOverride || firebaseStorageAdapter();
}

function localStoredName(orderId, file) {
  const hash = crypto.createHash('sha256')
    .update(file.upload_id || file.storage_path).digest('hex').slice(0, 16);
  const ext = path.extname(String(file.file_name || '')).toLowerCase();
  const safeBase = path.basename(String(file.file_name || 'prescription'), ext)
    .replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'prescription';
  return `customer-app-${orderId}-${hash}-${safeBase}${ext}`;
}

// Fetch every not-yet-local file of an order into local storage
// (Firestore relay for new uploads, Firebase Storage for legacy),
// verifying actual size + sniffed type against the claimed metadata
// (a lying client cannot smuggle a different payload past the desk).
// Persists per-file download_status on the order row. Returns
// { files, downloaded, failed } with the updated metadata array;
// individual failures are recorded, not thrown, so one bad file does
// not strand the rest — the caller decides (watcher retries, desk
// view reports). `order` is the raw order_requests row.
// Per-order mutex (2026-12-19 live bug CP-2026-0003): watcher import,
// watcher retry and desk View/Download could run ensure* concurrently
// on the same pending row. The winner wrote the local file and deleted
// the Firestore chunks BEFORE persisting download_status/local_path;
// the loser then fetched a deleted manifest (or collided on the shared
// tmp name), marked the file failed, and its unconditional UPDATE
// overwrote the winner's downloaded row — permanently unviewable.
// Fix: serialize per order, re-read the row inside the lock, recover
// an orphaned deterministic local file by sha256, persist BEFORE any
// chunk deletion, unique tmp names, never downgrade downloaded.
const ensureLocks = new Map();
function ensureLocalPrescriptionFiles(order, deps = {}) {
  const key = String(order?.id ?? 'unknown');
  const prior = ensureLocks.get(key) || Promise.resolve();
  const run = prior.catch(() => {}).then(
    () => ensureLocalPrescriptionFilesLocked(order, deps));
  ensureLocks.set(key, run);
  run.catch(() => {}).finally(() => {
    if (ensureLocks.get(key) === run) ensureLocks.delete(key);
  });
  return run;
}

async function ensureLocalPrescriptionFilesLocked(order, deps = {}) {
  const db = deps.db || pool;
  // Re-read inside the lock: a queued caller holds a stale snapshot.
  if (order?.id) {
    try {
      const [rows] = await db.query(
        'SELECT prescription_files, relay_uid, idempotency_key FROM order_requests WHERE id = ? LIMIT 1',
        [order.id]);
      if (rows?.length) {
        order.prescription_files = rows[0].prescription_files;
        if (!order.relay_uid && rows[0].relay_uid) order.relay_uid = rows[0].relay_uid;
        if (!order.idempotency_key && rows[0].idempotency_key) {
          order.idempotency_key = rows[0].idempotency_key;
        }
      }
    } catch { /* fall back to caller's snapshot */ }
  }
  const files = parsePrescriptionFiles(order?.prescription_files)
    .map((f) => ({ ...f }));
  if (!files.length) return { files, downloaded: 0, failed: 0 };
  const adapter = resolveAdapter(deps);
  const dir = path.join(storageRoot(), 'prescriptions');
  let downloaded = 0;
  let failed = 0;
  let changed = false;
  const pendingCleanups = [];
  for (const file of files) {
    const isRelay = file.relay === 'firestore' && file.upload_id;
    const localExists = file.local_path
      && fs.existsSync(path.join(storageRoot(), ...String(file.local_path).split('/')));
    if (file.download_status === 'downloaded' && localExists) {
      if (isRelay && !file.relay_cleaned_at) pendingCleanups.push(file);
      continue;
    }
    // Recovery: deterministic local file from a crashed/raced import
    // whose DB row was overwritten. Re-link only on exact sha256
    // (relay) or size+sniff (legacy) proof — never guess.
    try {
      const storedName = localStoredName(order.id, file);
      const dest = path.join(dir, storedName);
      if (fs.existsSync(dest)) {
        const buf = fs.readFileSync(dest);
        const shaOk = !isRelay || !file.sha256
          || crypto.createHash('sha256').update(buf).digest('hex') === file.sha256;
        if (buf.length && shaOk
          && sniffMime(buf.subarray(0, 16)) === file.content_type) {
          file.local_path = `prescriptions/${storedName}`;
          file.size_bytes = buf.length;
          file.download_status = 'downloaded';
          file.downloaded_at = file.downloaded_at || new Date().toISOString();
          file.download_error = null;
          downloaded += 1;
          changed = true;
          if (isRelay && !file.relay_cleaned_at) pendingCleanups.push(file);
          continue;
        }
      }
    } catch { /* recovery is best-effort; normal fetch below */ }
    try {
      const result = isRelay
        ? await resolveRelayAdapter(deps).fetchRelayUpload(file, order)
        : await adapter.download(file.storage_path);
      const buffer = Buffer.isBuffer(result) ? result : result?.buffer;
      if (!buffer || !buffer.length) {
        throw new Error('Downloaded prescription file is empty.');
      }
      if (buffer.length > (isRelay ? MAX_RELAY_BYTES : MAX_PRESCRIPTION_BYTES)) {
        throw new Error(isRelay
          ? 'Relayed prescription file exceeds the 3 MB limit.'
          : 'Downloaded prescription file exceeds the 10 MB limit.');
      }
      if (isRelay && file.sha256
        && crypto.createHash('sha256').update(buffer).digest('hex') !== file.sha256) {
        throw new Error('Prescription relay upload failed its SHA-256 check '
          + '(corrupt or tampered) — ask the customer to re-upload.');
      }
      if (sniffMime(buffer.subarray(0, 16)) !== file.content_type) {
        throw new Error('Downloaded prescription contents do not match its declared type.');
      }
      fs.mkdirSync(dir, { recursive: true });
      const storedName = localStoredName(order.id, file);
      const dest = path.join(dir, storedName);
      const tmp = `${dest}.tmp-${process.pid}-${crypto.randomUUID()}`;
      fs.writeFileSync(tmp, buffer, { mode: 0o600 });
      fs.renameSync(tmp, dest);
      // Verify the saved file is viewable before it counts.
      const saved = fs.readFileSync(dest);
      if (saved.length !== buffer.length
        || (isRelay && file.sha256
          && crypto.createHash('sha256').update(saved).digest('hex') !== file.sha256)) {
        throw new Error('Saved prescription file failed verification.');
      }
      file.local_path = `prescriptions/${storedName}`;
      file.size_bytes = buffer.length;
      file.download_status = 'downloaded';
      file.downloaded_at = new Date().toISOString();
      file.download_error = null;
      downloaded += 1;
      if (isRelay && !file.relay_cleaned_at) pendingCleanups.push(file);
    } catch (e) {
      // Never downgrade a downloaded entry.
      if (file.download_status !== 'downloaded' || !localExists) {
        file.download_status = 'failed';
        file.local_path = null;
        file.download_error = String(e.message || e).slice(0, 500);
        failed += 1;
      }
    }
    changed = true;
  }
  if (changed) {
    await db.query(
      'UPDATE order_requests SET prescription_files = ?, updated_at = NOW() WHERE id = ?',
      [JSON.stringify(files), order.id]);
    order.prescription_files = JSON.stringify(files);
  }
  // Chunks are deleted ONLY after downloaded+local_path is persisted.
  let cleaned = false;
  for (const file of pendingCleanups) {
    if (file.download_status !== 'downloaded' || !file.local_path) continue;
    try {
      await cleanupRelayUpload(file.upload_id, deps);
      file.relay_cleaned_at = new Date().toISOString();
      cleaned = true;
    } catch (cleanupErr) {
      console.error('[customer-app] prescription relay cleanup failed '
        + `(stale sweep will retry): ${cleanupErr.message}`);
    }
  }
  if (cleaned) {
    await db.query(
      'UPDATE order_requests SET prescription_files = ?, updated_at = NOW() WHERE id = ?',
      [JSON.stringify(files), order.id]).catch(() => {});
    order.prescription_files = JSON.stringify(files);
  }
  return { files, downloaded, failed };
}

// Absolute local path for a downloaded file, containment-checked
// inside <storage>/prescriptions/ (the stored local_path is our own
// writing, but never trust a DB string with the filesystem).
function localFilePath(file) {
  const rel = String(file?.local_path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!rel.startsWith('prescriptions/')) return null;
  const segments = rel.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..' || s.startsWith('.'))) return null;
  const root = path.resolve(storageRoot(), 'prescriptions');
  const full = path.resolve(storageRoot(), ...segments);
  if (!full.startsWith(root + path.sep)) return null;
  try {
    if (!fs.statSync(full).isFile()) return null;
  } catch { return null; }
  return full;
}

// Attach the order's downloaded prescription files to the converted
// invoice through the existing sale_invoice_prescriptions mechanism
// (source 'customer_app'). Idempotent per (invoice, stored_path): a
// convert replay attaches nothing twice. The order-level link
// (order_requests.sale_invoice_id + prescription_files JSON) is
// recorded regardless by the convert path itself.
async function attachPrescriptionFilesToInvoice(order, invoiceId, deps = {}) {
  const db = deps.db || pool;
  const files = parsePrescriptionFiles(order?.prescription_files)
    .filter((f) => f.download_status === 'downloaded' && f.local_path);
  if (!files.length || !invoiceId) return 0;
  await ensurePrescriptionsTable();
  let attached = 0;
  for (const file of files) {
    const [existing] = await db.query(
      'SELECT id FROM sale_invoice_prescriptions WHERE sale_invoice_id = ? AND stored_path = ? LIMIT 1',
      [invoiceId, file.local_path]);
    if (existing.length) continue;
    await db.query(
      `INSERT INTO sale_invoice_prescriptions
         (sale_invoice_id, staged_by, original_name, stored_path, mime_type,
          size_bytes, source, whatsapp_message_id, uploaded_by, attached_at)
       VALUES (?, NULL, ?, ?, ?, ?, 'customer_app', NULL, NULL, CURRENT_TIMESTAMP)`,
      [invoiceId, String(file.file_name || 'prescription').slice(0, 255),
        file.local_path, file.content_type, Number(file.size_bytes) || 0]);
    attached += 1;
  }
  return attached;
}

module.exports = {
  MAX_PRESCRIPTION_FILES,
  MAX_PRESCRIPTION_BYTES,
  RELAY_COLLECTION,
  MAX_RELAY_BYTES,
  RELAY_CHUNK_RAW_BYTES,
  MAX_RELAY_CHUNKS,
  RELAY_STALE_MS,
  relayChunkCount,
  reassembleRelayUpload,
  cleanupRelayUpload,
  cleanupStalePrescriptionUploads,
  ALLOWED_TYPES,
  PrescriptionError,
  validatePrescriptionFiles,
  parsePrescriptionFiles,
  serializePrescriptionFile,
  ensureLocalPrescriptionFiles,
  localFilePath,
  attachPrescriptionFilesToInvoice,
  __setStorageAdapterForTests,
  __setRelayAdapterForTests,
};
