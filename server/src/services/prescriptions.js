// Sale-invoice prescription attachments (2026-12-13, Malik): staff drag a
// prescription image/PDF from the in-app WhatsApp chat (or the OS) onto
// the sale invoice create/show page; the file is stored on disk under
// <storage>/prescriptions/ and its metadata row links it to the invoice.
//
// Create-page flow: the invoice does not exist yet, so uploads land as
// STAGED rows (sale_invoice_id NULL, staged_by = uploader). The create
// payload carries prescription_upload_ids and the create transaction
// attaches them; an attach endpoint covers the idempotent-replay path.
// Staged rows older than 24h are orphans (abandoned create) and are swept
// — row + file — on the next stage/list call, so abandoning a create
// never leaks files forever.
//
// Files are served through the existing authed/signed /storage route
// (routes/storageFiles.js); list responses carry short-lived signed URLs
// so <img> thumbnails work without a Bearer header.
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { signedStorageUrl } = require('./signedUrls');
const { storageRoot } = require('../routes/storageFiles');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const STAGED_TTL_HOURS = 24;
const MAX_PER_INVOICE = 20;

// ext -> canonical mime. Anything else is refused: a prescription is a
// photo/scan or a PDF, never an executable/document macro carrier.
const ALLOWED = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

let tableReady = null;
function ensurePrescriptionsTable() {
  if (!tableReady) {
    tableReady = (async () => {
      if (isSqlite) {
        await pool.query(`CREATE TABLE IF NOT EXISTS sale_invoice_prescriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          sale_invoice_id INTEGER NULL,
          staged_by INTEGER NULL,
          original_name VARCHAR(255) NOT NULL,
          stored_path VARCHAR(500) NOT NULL,
          mime_type VARCHAR(100) NOT NULL,
          size_bytes INTEGER NOT NULL DEFAULT 0,
          source VARCHAR(20) NOT NULL DEFAULT 'upload',
          whatsapp_message_id INTEGER NULL,
          uploaded_by INTEGER NULL,
          attached_at TEXT NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
        )`);
        await pool.query('CREATE INDEX IF NOT EXISTS idx_rx_invoice ON sale_invoice_prescriptions (sale_invoice_id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_rx_staged ON sale_invoice_prescriptions (sale_invoice_id, created_at)');
      } else {
        await pool.query(`CREATE TABLE IF NOT EXISTS sale_invoice_prescriptions (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          sale_invoice_id BIGINT UNSIGNED NULL,
          staged_by BIGINT UNSIGNED NULL,
          original_name VARCHAR(255) NOT NULL,
          stored_path VARCHAR(500) NOT NULL,
          mime_type VARCHAR(100) NOT NULL,
          size_bytes BIGINT NOT NULL DEFAULT 0,
          source VARCHAR(20) NOT NULL DEFAULT 'upload',
          whatsapp_message_id BIGINT UNSIGNED NULL,
          uploaded_by BIGINT UNSIGNED NULL,
          attached_at DATETIME NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_rx_invoice (sale_invoice_id),
          KEY idx_rx_staged (sale_invoice_id, created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      }
    })().catch((e) => { tableReady = null; throw e; });
  }
  return tableReady;
}

// Magic-byte sniff: the extension alone is a client claim. Returns the
// detected mime or null.
function sniffMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  if (buf.toString('ascii', 0, 4) === '%PDF') return 'application/pdf';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function prescriptionsDir() {
  return path.join(storageRoot(), 'prescriptions');
}

function removeStoredFile(storedPath) {
  try {
    const rel = String(storedPath || '').replace(/^\/+/, '');
    if (!rel.startsWith('prescriptions/')) return;
    fs.unlinkSync(path.join(storageRoot(), ...rel.split('/')));
  } catch (_) { /* already gone */ }
}

// Validate + move a multer-saved temp file into prescriptions/ and insert
// its metadata row. `file` is a multer file object (path/originalname/
// size). Throws {status, message} on a refused file (temp file removed).
async function storePrescriptionFile({ file, invoiceId = null, userId, source = 'upload', whatsappMessageId = null }) {
  await ensurePrescriptionsTable();
  const ext = path.extname(String(file.originalname || '')).toLowerCase();
  const expected = ALLOWED[ext];
  const reject = (message) => {
    try { fs.unlinkSync(file.path); } catch (_) {}
    const err = new Error(message);
    err.status = 422;
    throw err;
  };
  if (!expected) reject('Prescription must be an image (JPG, PNG, WEBP, GIF) or a PDF.');
  let head;
  try {
    const fd = fs.openSync(file.path, 'r');
    head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
  } catch (_) { reject('Uploaded file could not be read.'); }
  const sniffed = sniffMime(head);
  if (sniffed !== expected) reject('File contents do not match its type. Upload a real image or PDF prescription.');

  if (invoiceId) {
    const [[cnt]] = await pool.query(
      'SELECT COUNT(*) AS n FROM sale_invoice_prescriptions WHERE sale_invoice_id = ?', [invoiceId]);
    if (Number(cnt.n) >= MAX_PER_INVOICE) reject(`An invoice can hold at most ${MAX_PER_INVOICE} prescriptions.`);
  }

  fs.mkdirSync(prescriptionsDir(), { recursive: true });
  const safeBase = path.basename(String(file.originalname || 'prescription'), ext)
    .replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) || 'prescription';
  const storedName = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeBase}${ext}`;
  const dest = path.join(prescriptionsDir(), storedName);
  try {
    fs.renameSync(file.path, dest);
  } catch (_) {
    fs.copyFileSync(file.path, dest);
    try { fs.unlinkSync(file.path); } catch (_) {}
  }
  const storedPath = `prescriptions/${storedName}`;
  const [ins] = await pool.query(
    `INSERT INTO sale_invoice_prescriptions
       (sale_invoice_id, staged_by, original_name, stored_path, mime_type, size_bytes, source, whatsapp_message_id, uploaded_by, attached_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${invoiceId ? 'CURRENT_TIMESTAMP' : 'NULL'})`,
    [invoiceId, invoiceId ? null : userId, String(file.originalname || storedName).slice(0, 255),
     storedPath, expected, Number(file.size || 0),
     source === 'whatsapp' ? 'whatsapp' : 'upload',
     whatsappMessageId ? Number(whatsappMessageId) : null, userId]);
  const [[row]] = await pool.query('SELECT * FROM sale_invoice_prescriptions WHERE id = ?', [ins.insertId]);
  return row;
}

// Auto-naming (Malik): a prescription is called after the patient —
// "Malik Asim's prescription", then "... prescription 2", "3", ...
// Computed at read time (never stored), so filling/changing the patient
// name after upload renames it everywhere immediately, and existing rows
// get the name too. Fallback: customer name, else plain "Prescription".
// original_name stays untouched in the DB.
function prescriptionDisplayName(patientName, customerName, index = 1) {
  const who = String(patientName || '').trim() || String(customerName || '').trim();
  const n = Number(index) || 1;
  const suffix = n > 1 ? ` ${n}` : '';
  if (!who) return `Prescription${suffix}`;
  const poss = /s$/i.test(who) ? `${who}'` : `${who}'s`;
  return `${poss} prescription${suffix}`;
}
function prescriptionDownloadName(row, displayName) {
  const ext = path.extname(String(row?.original_name || '')).toLowerCase()
    || ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'application/pdf': '.pdf' }[row?.mime_type] || '');
  return `${displayName}${ext}`;
}

function serializePrescription(row, ctx = {}) {
  if (!row) return null;
  const displayName = prescriptionDisplayName(
    ctx.patientName ?? row.patient_name, ctx.customerName ?? row.customer_name,
    ctx.index ?? row.rx_index ?? 1);
  return {
    display_name: displayName,
    download_name: prescriptionDownloadName(row, displayName),
    id: row.id,
    sale_invoice_id: row.sale_invoice_id ?? null,
    original_name: row.original_name,
    mime_type: row.mime_type,
    size_bytes: Number(row.size_bytes || 0),
    source: row.source || 'upload',
    whatsapp_message_id: row.whatsapp_message_id ?? null,
    uploaded_by: row.uploaded_by ?? null,
    uploaded_by_name: row.uploaded_by_name ?? null,
    created_at: row.created_at ?? null,
    attached_at: row.attached_at ?? null,
    url: signedStorageUrl(row.stored_path),
    is_image: String(row.mime_type || '').startsWith('image/'),
    is_pdf: row.mime_type === 'application/pdf',
  };
}

async function listPrescriptions(invoiceId) {
  await ensurePrescriptionsTable();
  const [rows] = await pool.query(
    `SELECT p.*, u.name AS uploaded_by_name,
            si.patient_name AS patient_name, c.name AS customer_name
       FROM sale_invoice_prescriptions p
       LEFT JOIN users u ON u.id = p.uploaded_by
       LEFT JOIN sale_invoices si ON si.id = p.sale_invoice_id
       LEFT JOIN customers c ON c.id = si.customer_id
      WHERE p.sale_invoice_id = ?
      ORDER BY p.id ASC`, [invoiceId]);
  return rows.map((row, i) => serializePrescription(row, { index: i + 1 }));
}

// Attach staged uploads to a freshly created invoice. Only the uploader's
// own still-staged rows move — a foreign or already-attached id is ignored
// (never steals another cashier's staged prescription). Runs on the
// caller's connection so create+attach commit together.
async function attachStagedPrescriptions(conn, invoiceId, ids, userId) {
  const clean = [...new Set((Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, MAX_PER_INVOICE);
  if (!clean.length) return 0;
  await ensurePrescriptionsTable();
  const placeholders = clean.map(() => '?').join(',');
  const [res] = await conn.query(
    `UPDATE sale_invoice_prescriptions
        SET sale_invoice_id = ?, staged_by = NULL, attached_at = CURRENT_TIMESTAMP
      WHERE id IN (${placeholders}) AND sale_invoice_id IS NULL AND staged_by = ?`,
    [invoiceId, ...clean, userId]);
  return Number(res.affectedRows || 0);
}

// Orphan sweep: staged rows nobody attached within the TTL (abandoned
// create page) lose row + file. Best-effort, called on stage/list.
async function sweepStaleStaged() {
  try {
    await ensurePrescriptionsTable();
    const stale = isSqlite
      ? `created_at < datetime('now', '-${STAGED_TTL_HOURS} hours')`
      : `created_at < DATE_SUB(NOW(), INTERVAL ${STAGED_TTL_HOURS} HOUR)`;
    const [rows] = await pool.query(
      `SELECT id, stored_path FROM sale_invoice_prescriptions WHERE sale_invoice_id IS NULL AND ${stale} LIMIT 200`);
    for (const row of rows) {
      await pool.query('DELETE FROM sale_invoice_prescriptions WHERE id = ? AND sale_invoice_id IS NULL', [row.id]);
      removeStoredFile(row.stored_path);
    }
    return rows.length;
  } catch (_) {
    return 0;
  }
}

async function deletePrescriptionRow(row) {
  await pool.query('DELETE FROM sale_invoice_prescriptions WHERE id = ?', [row.id]);
  removeStoredFile(row.stored_path);
}

module.exports = {
  ensurePrescriptionsTable,
  storePrescriptionFile,
  serializePrescription,
  prescriptionDisplayName,
  prescriptionDownloadName,
  listPrescriptions,
  attachStagedPrescriptions,
  sweepStaleStaged,
  deletePrescriptionRow,
  removeStoredFile,
  sniffMime,
  ALLOWED,
  MAX_PER_INVOICE,
  STAGED_TTL_HOURS,
};
