'use strict';
// Phone Upload hub (Malik-approved design 2026-12-27): scan QR once
// per computer session, phone page stays valid while this Karobar
// server is running, upload Purchase Invoice / Drug Licence / NTN
// Certificate / Other Document into a desktop Upload Inbox.
//
// Session model: pairing + paired phones live IN MEMORY ONLY, so a
// server/PC restart ends every phone session and a fresh QR is shown
// once. The inbox itself is in the database, so uploads already
// received survive a restart and can still be approved. New QR is
// the global revoke: it disconnects every paired phone at once.
// The 6-digit pairing code rotates every 10 minutes (short-lived);
// the QR itself stays good for the session so another phone can be
// added later with the current code + desktop approval.
//
// Security: 128-bit pairing + device tokens, hashed at rest in
// memory; pairing shown/approved by Admin/Manager only; phone
// routes are upload-only (upload, own status, customer/supplier
// name search with town + licence status only — never money, phone
// or NTN numbers); same-Wi-Fi HTTPS listener (3444) unchanged.
const crypto = require('crypto');
const { pool } = require('../db');
const dist = require('./distribution');
const capture = require('./purchaseOcr/captureSessions');
const { recordHistory } = require('./documentHistory');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const SECTIONS = ['purchase_invoice', 'drug_licence', 'ntn_certificate', 'other_document'];
const SECTION_LABELS = {
  purchase_invoice: 'Purchase Invoice',
  drug_licence: 'Drug Licence',
  ntn_certificate: 'NTN Certificate',
  other_document: 'Other Document',
};
const SECTION_SLOT = { drug_licence: 'licence', ntn_certificate: 'ntn_certificate' };
const CODE_TTL_MS = 10 * 60 * 1000;
const PENDING_TTL_MS = 5 * 60 * 1000;
const INTENT_TTL_MS = 30 * 60 * 1000;
const PAIR_MAX_FAILS = 5;
const PAIR_LOCK_MS = 5 * 60 * 1000;
const UPLOAD_RATE_PER_HOUR = 120;
const SEARCH_RATE_PER_MINUTE = 180;
const PERMISSIONS = ['phone_upload.view', 'phone_upload.manage'];

const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const newToken = () => crypto.randomBytes(16).toString('hex'); // 128-bit
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

// ---- In-memory session state (dies with the server process) ----
const state = {
  pairing: null, // {tokenHash, code, prevCode, codeExpiresAt, createdBy, hostIp, createdAt}
  pending: new Map(), // id -> {id, secretHash, phoneName, createdAt, expiresAt, status, deviceToken, phoneId}
  phones: new Map(), // phoneId -> {id, name, tokenHash, pairedBy, pairedAt, lastSeenAt, lastUploadAt}
  byDeviceHash: new Map(), // sha256(deviceToken) -> phoneId
  pairFails: new Map(), // ip -> {count, lockedUntil}
  uploadHits: new Map(), // phoneId -> [timestamps]
  searchHits: new Map(), // phoneId -> [timestamps]
  intent: null, // {section, customerId, supplierId, label, setBy, expiresAt}
};

function resetState() {
  state.pairing = null;
  state.pending.clear();
  state.phones.clear();
  state.byDeviceHash.clear();
  state.pairFails.clear();
  state.uploadHits.clear();
  state.searchHits.clear();
  state.intent = null;
}

// Create (or return) the session pairing QR. Only a desktop
// Admin/Manager opening Phone Upload creates it; the token never
// leaves the desktop except inside the QR image / URL.
function ensurePairing(userId) {
  const now = Date.now();
  if (!state.pairing) {
    const token = newToken();
    state.pairing = {
      token, tokenHash: hash(token), code: newCode(), prevCode: null,
      codeExpiresAt: now + CODE_TTL_MS, createdBy: userId || null,
      hostIp: capture.pickLanIp(), createdAt: now,
    };
  } else if (now > state.pairing.codeExpiresAt) {
    state.pairing.prevCode = state.pairing.code;
    state.pairing.code = newCode();
    state.pairing.codeExpiresAt = now + CODE_TTL_MS;
  }
  sweepPending(now);
  return state.pairing;
}

function sweepPending(now = Date.now()) {
  for (const p of state.pending.values()) {
    if (p.status === 'pending' && now > p.expiresAt) p.status = 'expired';
    // Approved pending rows are kept only so the phone can collect
    // its device token; drop them an hour after pairing.
    if (now > p.expiresAt + 60 * 60 * 1000) state.pending.delete(p.id);
  }
}

// New QR = global revoke: every paired phone and pending request
// dies instantly, old QR token and code stop working.
function rotatePairing(userId) {
  const phones = state.phones.size;
  state.phones.clear();
  state.byDeviceHash.clear();
  state.pending.clear();
  state.intent = null;
  state.pairing = null;
  const pairing = ensurePairing(userId);
  return { pairing, disconnected: phones };
}

function pairingUrl(port, scheme) {
  if (!state.pairing) return null;
  const host = capture.pickLanIp();
  return host ? `${scheme}://${host}:${port}/api/phone-upload/pair/${state.pairing.token}` : null;
}

function ipChanged() {
  if (!state.pairing || !state.pairing.hostIp) return false;
  const nowIp = capture.pickLanIp();
  return Boolean(nowIp && nowIp !== state.pairing.hostIp);
}

// Phone submits code + name. Returns {pendingId, secret} or throws
// {status, message} in layman words. Never says the forbidden word
// for scanning again — the phone keeps its queue and uses Retry.
function requestPairing({ pairToken, code, phoneName, ip }) {
  const now = Date.now();
  const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
  if (!state.pairing || hash(pairToken || '') !== state.pairing.tokenHash) {
    fail(410, 'This connection has ended. Ask Admin or Manager to open Phone Upload on the computer and connect this phone again.');
  }
  const lock = state.pairFails.get(ip || 'unknown');
  if (lock && lock.lockedUntil > now) {
    fail(429, 'Too many wrong codes. Please wait 5 minutes and try again.');
  }
  ensurePairing(state.pairing.createdBy); // rotate code if due
  const given = String(code || '').trim();
  if (given !== state.pairing.code) {
    const entry = lock || { count: 0, lockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= PAIR_MAX_FAILS) {
      entry.lockedUntil = now + PAIR_LOCK_MS;
      entry.count = 0;
    }
    state.pairFails.set(ip || 'unknown', entry);
    if (given && given === state.pairing.prevCode) {
      fail(422, 'That code has expired. Look at the computer for the new 6-digit code.');
    }
    fail(422, 'Wrong code. Check the 6-digit code on the computer and try again.');
  }
  state.pairFails.delete(ip || 'unknown');
  const name = String(phoneName || '').trim().slice(0, 60) || 'Shop phone';
  const secret = newToken();
  const pending = {
    id: crypto.randomUUID(), secretHash: hash(secret), phoneName: name,
    createdAt: now, expiresAt: now + PENDING_TTL_MS, status: 'pending',
    deviceToken: null, phoneId: null,
  };
  state.pending.set(pending.id, pending);
  return { pendingId: pending.id, secret, phoneName: name };
}

function pendingForPhone(pendingId, secret) {
  sweepPending();
  const p = state.pending.get(String(pendingId || ''));
  if (!p || hash(secret || '') !== p.secretHash) return null;
  return p;
}

function approvePending(pendingId, userId) {
  sweepPending();
  const p = state.pending.get(String(pendingId || ''));
  if (!p) return { ok: false, status: 404, message: 'Pairing request not found.' };
  if (p.status === 'expired') {
    return { ok: false, status: 410, message: 'This pairing request expired. Ask the phone to enter the code again.' };
  }
  if (p.status !== 'pending') {
    return { ok: false, status: 409, message: 'This pairing request was already decided.' };
  }
  const deviceToken = newToken();
  const phone = {
    id: crypto.randomUUID(), name: p.phoneName, tokenHash: hash(deviceToken),
    pairedBy: userId || null, pairedAt: Date.now(),
    lastSeenAt: Date.now(), lastUploadAt: null,
  };
  state.phones.set(phone.id, phone);
  state.byDeviceHash.set(phone.tokenHash, phone.id);
  p.status = 'approved';
  p.deviceToken = deviceToken;
  p.phoneId = phone.id;
  return { ok: true, phone };
}

function rejectPending(pendingId) {
  sweepPending();
  const p = state.pending.get(String(pendingId || ''));
  if (!p) return { ok: false, status: 404, message: 'Pairing request not found.' };
  if (p.status === 'pending') p.status = 'rejected';
  return { ok: true, phoneName: p.phoneName };
}

function disconnectPhone(phoneId) {
  const phone = state.phones.get(String(phoneId || ''));
  if (!phone) return null;
  state.phones.delete(phone.id);
  state.byDeviceHash.delete(phone.tokenHash);
  return phone;
}

function phoneFromToken(token) {
  if (!token) return null;
  const id = state.byDeviceHash.get(hash(token));
  const phone = id ? state.phones.get(id) : null;
  if (phone) phone.lastSeenAt = Date.now();
  return phone || null;
}

function publicPhones() {
  return [...state.phones.values()].map((p) => ({
    id: p.id, name: p.name,
    paired_at: new Date(p.pairedAt).toISOString(),
    last_seen_at: p.lastSeenAt ? new Date(p.lastSeenAt).toISOString() : null,
    last_upload_at: p.lastUploadAt ? new Date(p.lastUploadAt).toISOString() : null,
  }));
}

function publicPending() {
  sweepPending();
  return [...state.pending.values()]
    .filter((p) => p.status === 'pending')
    .map((p) => ({
      id: p.id, phone_name: p.phoneName,
      requested_at: new Date(p.createdAt).toISOString(),
      expires_at: new Date(p.expiresAt).toISOString(),
    }));
}

function setIntent(intent) {
  state.intent = { ...intent, expiresAt: Date.now() + INTENT_TTL_MS };
  return publicIntent();
}
function publicIntent() {
  if (!state.intent || Date.now() > state.intent.expiresAt) return null;
  const { section, customerId, supplierId, label } = state.intent;
  return { section, customer_id: customerId || null, supplier_id: supplierId || null, label: label || null };
}

// ---- Rate limits (per paired phone) ----
function rateLimited(map, key, limit, windowMs) {
  const now = Date.now();
  const hits = (map.get(key) || []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) { map.set(key, hits); return true; }
  hits.push(now);
  map.set(key, hits);
  return false;
}
const uploadRateLimited = (phoneId) =>
  rateLimited(state.uploadHits, phoneId, UPLOAD_RATE_PER_HOUR, 60 * 60 * 1000);
const searchRateLimited = (phoneId) =>
  rateLimited(state.searchHits, phoneId, SEARCH_RATE_PER_MINUTE, 60 * 1000);

// ---- Settings (settings row columns, additive) ----
async function phoneUploadSettings() {
  try {
    await ensurePhoneUploadSchema();
    const [[row]] = await pool.query(
      'SELECT phone_upload_enabled, phone_upload_document_approval FROM settings WHERE id = 1 LIMIT 1');
    return {
      enabled: !row || Number(row.phone_upload_enabled ?? 1) === 1,
      documentApproval: row && String(row.phone_upload_document_approval) === 'direct'
        ? 'direct' : 'approval',
    };
  } catch (_) {
    return { enabled: true, documentApproval: 'approval' };
  }
}

// ---- Schema (runtime ensure; migrator + schema files are the record) ----
function tableDdl() {
  if (isSqlite) {
    return [
      `CREATE TABLE IF NOT EXISTS phone_upload_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        client_upload_id VARCHAR(80) NOT NULL,
        section VARCHAR(40) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'receiving',
        customer_id INTEGER NULL, supplier_id INTEGER NULL,
        target_label VARCHAR(255) NULL, note TEXT NULL,
        phone_id VARCHAR(80) NULL, phone_name VARCHAR(120) NULL,
        paired_by INTEGER NULL,
        file_count INTEGER NOT NULL DEFAULT 0,
        combined_sha256 VARCHAR(80) NULL, duplicate_of_id INTEGER NULL,
        direct_saved TINYINT(1) NOT NULL DEFAULT 0,
        reject_reason TEXT NULL, ocr_result TEXT NULL, ocr_error TEXT NULL,
        decided_by INTEGER NULL, decided_at TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT phone_upload_client_unique UNIQUE (client_upload_id))`,
      `CREATE TABLE IF NOT EXISTS phone_upload_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        inbox_id INTEGER NOT NULL, page_no INTEGER NOT NULL DEFAULT 1,
        original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
        mime_type VARCHAR(100) NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 VARCHAR(80) NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT phone_upload_file_inbox_fk FOREIGN KEY (inbox_id)
          REFERENCES phone_upload_inbox (id) ON DELETE CASCADE,
        CONSTRAINT phone_upload_file_page_unique UNIQUE (inbox_id, page_no))`,
    ];
  }
  return [
    `CREATE TABLE IF NOT EXISTS phone_upload_inbox (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      client_upload_id VARCHAR(80) NOT NULL,
      section VARCHAR(40) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'receiving',
      customer_id BIGINT UNSIGNED NULL, supplier_id BIGINT UNSIGNED NULL,
      target_label VARCHAR(255) NULL, note TEXT NULL,
      phone_id VARCHAR(80) NULL, phone_name VARCHAR(120) NULL,
      paired_by BIGINT UNSIGNED NULL,
      file_count INT NOT NULL DEFAULT 0,
      combined_sha256 VARCHAR(80) NULL, duplicate_of_id BIGINT UNSIGNED NULL,
      direct_saved TINYINT(1) NOT NULL DEFAULT 0,
      reject_reason TEXT NULL, ocr_result MEDIUMTEXT NULL, ocr_error TEXT NULL,
      decided_by BIGINT UNSIGNED NULL, decided_at DATETIME NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY phone_upload_client_unique (client_upload_id),
      KEY idx_phone_upload_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS phone_upload_files (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      inbox_id BIGINT UNSIGNED NOT NULL, page_no INT NOT NULL DEFAULT 1,
      original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
      mime_type VARCHAR(100) NOT NULL, size_bytes BIGINT NOT NULL DEFAULT 0,
      sha256 VARCHAR(80) NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY phone_upload_file_page_unique (inbox_id, page_no),
      CONSTRAINT phone_upload_file_inbox_fk FOREIGN KEY (inbox_id)
        REFERENCES phone_upload_inbox (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  ];
}

let schemaReady = null;
function ensurePhoneUploadSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const ddl of tableDdl()) {
        try { await pool.query(ddl); } catch (_) { /* migrator backstop */ }
      }
      // Settings columns (additive; defaults keep existing shops as
      // designed: hub on, documents need approval).
      try {
        const [cols] = await pool.query('SHOW COLUMNS FROM settings');
        const have = new Set(cols.map((c) => c.Field));
        const add = [
          ['phone_upload_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
          ['phone_upload_document_approval', "VARCHAR(16) NOT NULL DEFAULT 'approval'"],
        ];
        for (const [col, def] of add) {
          if (!have.has(col)) {
            try { await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* backstop */ }
          }
        }
      } catch (_) { /* settings table absent on a bare DB */ }
      // Permissions: create once. Manage (pairing) goes to Admin and
      // to a Manager role when the shop has one — nobody else.
      // View goes to Admin plus roles that already approve invoices
      // or documents, so the waiting badge reaches the right desk.
      for (const name of PERMISSIONS) {
        try {
          await pool.query(
            "INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')", [name]);
        } catch (_) { /* permissions table absent on bare DB */ }
      }
      try {
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
              AND p.name = 'phone_upload.manage'
              AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')`);
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
              AND p.name = 'phone_upload.view'
              AND (r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
                OR r.id IN (SELECT rhp.role_id FROM role_has_permissions rhp
                            JOIN permissions pp ON pp.id = rhp.permission_id
                            WHERE pp.name IN ('purchase-invoice.create',
                              'distribution.documents.view',
                              'distribution.documents.manage')))`);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ---- Upload validation (Module 1 document rules reused) ----
// Returns {ok, mime, ext} or {ok:false, message} in layman words.
function validateUploadFile({ section, originalName, buffer }) {
  const size = buffer ? buffer.length : 0;
  if (!size) return { ok: false, message: 'Photo is empty. Please take it again.' };
  if (section === 'purchase_invoice') {
    if (size > 15 * 1024 * 1024) {
      return { ok: false, message: 'Photo too big — max 15 MB per page. Please take it again.' };
    }
    const mime = capture.sniffType(buffer);
    if (!mime) {
      return { ok: false, message: 'Only JPG/PNG photos or PDF are accepted.' };
    }
    const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'application/pdf': '.pdf', 'image/webp': '.webp' }[mime];
    return { ok: true, mime, ext };
  }
  // Documents: exact Module 1 rule (JPG/PNG/PDF, 10 MB, magic bytes
  // must match the extension). Other Document reuses the same rule.
  const slot = SECTION_SLOT[section] || 'licence';
  const verdict = dist.validateDocumentUpload({
    slot, originalName, size, head: buffer.subarray(0, 8),
  });
  if (!verdict.ok) {
    const message = /too large/i.test(verdict.message)
      ? 'Photo too big — max 10 MB. Please take it again or choose a smaller photo.'
      : /must be a JPG/i.test(verdict.message)
        ? 'Only JPG/PNG photos or PDF are accepted.'
        : verdict.message;
    return { ok: false, message };
  }
  return { ok: true, mime: verdict.mime, ext: verdict.ext };
}

function maxFilesFor(section) {
  return section === 'purchase_invoice' ? 60 : 1;
}

// ---- Audit (document_histories hash chain, same as Module 1) ----
async function audit({ userId = null, inboxId = 0, action, reason, after = null }) {
  try {
    await recordHistory({
      userId, entityType: 'phone_upload', entityId: Number(inboxId) || 0,
      action, reason, before: null, after,
    });
  } catch (e) {
    console.error('[audit] phone upload history write failed:', e.message);
  }
}

function serializeInbox(row, files = null) {
  if (!row) return null;
  const out = {
    id: Number(row.id),
    client_upload_id: row.client_upload_id,
    section: row.section,
    section_label: SECTION_LABELS[row.section] || row.section,
    status: row.status,
    customer_id: row.customer_id ? Number(row.customer_id) : null,
    supplier_id: row.supplier_id ? Number(row.supplier_id) : null,
    target_label: row.target_label || null,
    note: row.note || null,
    phone_name: row.phone_name || null,
    file_count: Number(row.file_count || 0),
    duplicate_of_id: row.duplicate_of_id ? Number(row.duplicate_of_id) : null,
    direct_saved: Number(row.direct_saved || 0) === 1,
    reject_reason: row.reject_reason || null,
    ocr_error: row.ocr_error || null,
    has_ocr_result: Boolean(row.ocr_result),
    decided_by: row.decided_by ? Number(row.decided_by) : null,
    decided_at: row.decided_at || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
  if (files) {
    out.files = files.map((f) => ({
      id: Number(f.id), page_no: Number(f.page_no),
      original_name: f.original_name, mime_type: f.mime_type,
      size_bytes: Number(f.size_bytes || 0),
    }));
  }
  return out;
}

module.exports = {
  SECTIONS, SECTION_LABELS, SECTION_SLOT, PERMISSIONS,
  CODE_TTL_MS, PENDING_TTL_MS,
  ensurePairing, rotatePairing, pairingUrl, ipChanged,
  requestPairing, pendingForPhone, approvePending, rejectPending,
  disconnectPhone, phoneFromToken, publicPhones, publicPending,
  setIntent, publicIntent,
  uploadRateLimited, searchRateLimited,
  phoneUploadSettings, ensurePhoneUploadSchema,
  validateUploadFile, maxFilesFor, audit, serializeInbox,
  resetState, _state: state,
};
