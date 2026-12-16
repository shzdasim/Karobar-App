// City Pharmacy customer app — prescription file uploads (2026-12-16).
//
// The Android app uploads prescription photos/PDFs to Firebase Storage
// under prescriptions/{uid}/... (uid = its anonymous-auth uid, scoped
// by server/storage.rules) and puts ONLY metadata on the order doc:
//
//   prescription_files: [{ storage_path, file_name, content_type,
//                          size_bytes, uploaded_at }]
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
// The storage adapter is mockable: anything with
// download(storagePath) -> Buffer | { buffer } works. Production
// default is Firebase Admin Storage on the shop's Booker project
// (bookerFirebase.ensureStorageBucket). Tests inject a mock via
// deps.storage or __setStorageAdapterForTests().
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { sniffMime, ensurePrescriptionsTable } = require('./prescriptions');
const { storageRoot } = require('../routes/storageFiles');

const MAX_PRESCRIPTION_FILES = 5;
const MAX_PRESCRIPTION_BYTES = 10 * 1024 * 1024; // 10 MB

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
    return {
      storage_path: storagePath,
      file_name: fileName,
      content_type: contentType,
      size_bytes: sizeBytes,
      uploaded_at: normalizeUploadedAt(raw.uploaded_at, `${at}.uploaded_at`),
      download_status: 'pending',
      local_path: null,
      downloaded_at: null,
      download_error: null,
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
    available: file.download_status === 'downloaded' && Boolean(file.local_path),
    is_image: String(file.content_type || '').startsWith('image/'),
    is_pdf: file.content_type === 'application/pdf',
  };
}

// ---- storage adapter (mockable) -----------------------------------------
let adapterOverride = null;
function __setStorageAdapterForTests(adapter) {
  adapterOverride = adapter || null;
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
    .update(file.storage_path).digest('hex').slice(0, 16);
  const ext = path.extname(String(file.file_name || '')).toLowerCase();
  const safeBase = path.basename(String(file.file_name || 'prescription'), ext)
    .replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'prescription';
  return `customer-app-${orderId}-${hash}-${safeBase}${ext}`;
}

// Download every not-yet-local file of an order into local storage,
// verifying actual size + sniffed type against the claimed metadata
// (a lying client cannot smuggle a different payload past the desk).
// Persists per-file download_status on the order row. Returns
// { files, downloaded, failed } with the updated metadata array;
// individual failures are recorded, not thrown, so one bad file does
// not strand the rest — the caller decides (watcher retries, desk
// view reports). `order` is the raw order_requests row.
async function ensureLocalPrescriptionFiles(order, deps = {}) {
  const db = deps.db || pool;
  const files = parsePrescriptionFiles(order?.prescription_files)
    .map((f) => ({ ...f }));
  if (!files.length) return { files, downloaded: 0, failed: 0 };
  const adapter = resolveAdapter(deps);
  const dir = path.join(storageRoot(), 'prescriptions');
  let downloaded = 0;
  let failed = 0;
  let changed = false;
  for (const file of files) {
    if (file.download_status === 'downloaded' && file.local_path
      && fs.existsSync(path.join(storageRoot(), ...String(file.local_path).split('/')))) {
      continue;
    }
    try {
      const result = await adapter.download(file.storage_path);
      const buffer = Buffer.isBuffer(result) ? result : result?.buffer;
      if (!buffer || !buffer.length) {
        throw new Error('Downloaded prescription file is empty.');
      }
      if (buffer.length > MAX_PRESCRIPTION_BYTES) {
        throw new Error('Downloaded prescription file exceeds the 10 MB limit.');
      }
      if (sniffMime(buffer.subarray(0, 16)) !== file.content_type) {
        throw new Error('Downloaded prescription contents do not match its declared type.');
      }
      fs.mkdirSync(dir, { recursive: true });
      const storedName = localStoredName(order.id, file);
      const dest = path.join(dir, storedName);
      const tmp = `${dest}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, buffer, { mode: 0o600 });
      fs.renameSync(tmp, dest);
      file.local_path = `prescriptions/${storedName}`;
      file.size_bytes = buffer.length; // actual bytes are the truth
      file.download_status = 'downloaded';
      file.downloaded_at = new Date().toISOString();
      file.download_error = null;
      downloaded += 1;
    } catch (e) {
      file.download_status = 'failed';
      file.local_path = null;
      file.download_error = String(e.message || e).slice(0, 500);
      failed += 1;
    }
    changed = true;
  }
  if (changed) {
    await db.query(
      'UPDATE order_requests SET prescription_files = ?, updated_at = NOW() WHERE id = ?',
      [JSON.stringify(files), order.id]);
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
  ALLOWED_TYPES,
  PrescriptionError,
  validatePrescriptionFiles,
  parsePrescriptionFiles,
  serializePrescriptionFile,
  ensureLocalPrescriptionFiles,
  localFilePath,
  attachPrescriptionFilesToInvoice,
  __setStorageAdapterForTests,
};
