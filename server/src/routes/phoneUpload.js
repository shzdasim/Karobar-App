'use strict';
// Phone Upload hub routes (Malik-approved design 2026-12-27).
// Mounted at /api/phone-upload BEFORE the /api-wide auth routers:
// phone routes carry their own device-token gate (upload-only, no
// Karobar login), desktop routes carry login + permission checks.
//
// Desktop (login):
//   GET    /status                 QR + code, phones, pending, waiting
//   POST   /pairing/new-qr         global revoke + fresh QR
//   POST   /pairing/:id/approve    approve a waiting phone
//   POST   /pairing/:id/reject
//   DELETE /phones/:id             disconnect one phone (instant)
//   POST   /intent                 shortcut pre-fill for the phone
//   GET    /inbox?status=          Upload Inbox list
//   GET    /inbox/:id              one item (+ OCR result when ready)
//   GET    /inbox/:id/files/:fileId  preview/download a received file
//   POST   /inbox/:id/approve      invoice -> OCR review result;
//                                  licence/NTN -> customer slot;
//                                  other -> kept in inbox archive
//   POST   /inbox/:id/reject       {reason} -> phone shows Retake
//   GET    /waiting-count          sidebar badge
// Phone (device token, upload-only):
//   GET    /app, /pair/:token      phone page (English + Urdu)
//   POST   /phone/pair             code + phone name -> pending
//   GET    /phone/pair/:id         approval poll -> device token
//   GET    /phone/me, /phone/intent
//   GET    /phone/customers?q=     name/town/licence status only
//   GET    /phone/suppliers?q=     name only
//   POST   /phone/uploads          start (idempotent client id)
//   POST   /phone/uploads/:id/files?page_no=&name=   one file/page
//   POST   /phone/uploads/:id/finish
//   GET    /phone/uploads?client_ids=   own upload statuses
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../db');
const { authMiddleware, can, isAdmin, loadUserWithAccess } = require('../auth');
const dist = require('../services/distribution');
const hub = require('../services/phoneUpload');
const capture = require('../services/purchaseOcr/captureSessions');
const captureHttps = require('../services/purchaseOcr/captureHttps');
const { phoneUploadPageHtml } = require('../services/phoneUploadPage');
const { storageRoot, resolveStorageFile } = require('./storageFiles');

const router = express.Router();

const err = (status, message) => Object.assign(new Error(message), { status });

function isManager(user) {
  return isAdmin(user)
    || (user?.roles || []).some((r) => ['Manager', 'manager'].includes(r.name))
    || can(user, 'phone_upload.manage');
}
function canViewInbox(user) {
  return can(user, 'phone_upload.view', 'phone_upload.manage',
    'purchase-invoice.create', 'distribution.documents.view',
    'distribution.documents.manage');
}
function canApproveSection(user, section) {
  if (section === 'purchase_invoice') return can(user, 'purchase-invoice.create');
  if (section === 'other_document') {
    return can(user, 'phone_upload.manage', 'distribution.documents.manage');
  }
  return can(user, 'distribution.documents.manage');
}

async function ensureSchema() {
  try { await hub.ensurePhoneUploadSchema(); } catch (_) { /* migrator backstop */ }
  try { await dist.ensureDistributionSchema(); } catch (_) { /* migrator backstop */ }
}

function inboxDir(inboxId) {
  return path.join(storageRoot(), 'phone-upload', String(inboxId));
}
async function loadInbox(id) {
  const [rows] = await pool.query(
    'SELECT * FROM phone_upload_inbox WHERE id = ? LIMIT 1', [id]);
  return rows[0] || null;
}
async function loadFiles(inboxId) {
  const [rows] = await pool.query(
    'SELECT * FROM phone_upload_files WHERE inbox_id = ? ORDER BY page_no', [inboxId]);
  return rows;
}
async function deleteInboxFiles(inboxId) {
  const files = await loadFiles(inboxId);
  for (const f of files) {
    const resolved = resolveStorageFile(storageRoot(), f.stored_path);
    if (resolved) { try { fs.unlinkSync(resolved.full); } catch (_) { /* gone */ } }
  }
  await pool.query('DELETE FROM phone_upload_files WHERE inbox_id = ?', [inboxId]);
  await pool.query(
    'UPDATE phone_upload_inbox SET file_count = 0 WHERE id = ?', [inboxId]);
}

// Save a licence/NTN inbox file into the customer document slot via
// the exact Module 1 store path (validation + replace + audit).
async function saveDocumentFromInbox(row, actorUserId, sourceReason) {
  const distributionRoutes = require('./distribution');
  const customer = await distributionRoutes.loadCustomer(row.customer_id);
  if (!customer) throw err(404, 'Customer not found. It may have been deleted.');
  const files = await loadFiles(row.id);
  if (!files.length) throw err(422, 'The photo is no longer on this computer. Ask the phone to send it again.');
  const resolved = resolveStorageFile(storageRoot(), files[0].stored_path);
  if (!resolved) throw err(422, 'The photo is no longer on this computer. Ask the phone to send it again.');
  const buffer = fs.readFileSync(resolved.full);
  const { document } = await distributionRoutes.saveCustomerDocument({
    customer, slot: hub.SECTION_SLOT[row.section],
    originalName: files[0].original_name, buffer,
    userId: actorUserId, source: 'phone',
  });
  return document;
}

// Decide an inbox item. Shared by desktop approve and direct-save.
// Returns {status, ocr_result?, document?}. Throws {status,message}
// leaving the item waiting when the decision cannot complete (for
// example OCR off, or OCR could not read the invoice).
async function approveInbox(row, actorUser, { direct = false } = {}) {
  const now = new Date();
  if (row.section === 'purchase_invoice') {
    // Invoices always need approval, then OCR review. Nothing posts.
    const [[s]] = await pool.query(
      'SELECT purchase_ocr_enabled FROM settings WHERE id = 1 LIMIT 1').catch(() => [[null]]);
    if (!s || Number(s.purchase_ocr_enabled ?? 0) !== 1) {
      throw err(422, 'Invoice scanning (OCR) is off. Turn it on in Settings → Purchases, then approve again. The photos are safe in the inbox.');
    }
    const files = await loadFiles(row.id);
    if (!files.length) throw err(422, 'The invoice photos are no longer on this computer. Ask the phone to send them again.');
    const pages = files.map((f) => {
      const resolved = resolveStorageFile(storageRoot(), f.stored_path);
      if (!resolved) throw err(422, 'An invoice page is missing on this computer. Ask the phone to send it again.');
      return { name: f.original_name, mime: f.mime_type, buffer: fs.readFileSync(resolved.full) };
    });
    let result;
    try {
      const { scanFiles } = require('./purchaseOcr');
      result = await scanFiles(pages, null, null);
    } catch (e) {
      await pool.query(
        'UPDATE phone_upload_inbox SET ocr_error = ? WHERE id = ?',
        [String(e.message || 'OCR failed').slice(0, 500), row.id]);
      throw err(e.status || 422,
        `Invoice could not be read: ${e.message || 'please ask the phone for a clearer photo.'} It is still waiting in the inbox.`);
    }
    await pool.query(
      `UPDATE phone_upload_inbox
          SET status = 'approved', ocr_result = ?, ocr_error = NULL,
              decided_by = ?, decided_at = ? WHERE id = ?`,
      [JSON.stringify(result), actorUser.id, now, row.id]);
    await hub.audit({
      userId: actorUser.id, inboxId: row.id, action: 'approved',
      reason: `Phone Upload: ${row.phone_name || 'phone'} purchase invoice approved, OCR review ready`,
      after: { section: row.section, phone_name: row.phone_name },
    });
    return { ocr_result: result };
  }

  if (row.section === 'drug_licence' || row.section === 'ntn_certificate') {
    const document = await saveDocumentFromInbox(row, actorUser.id);
    await pool.query(
      `UPDATE phone_upload_inbox
          SET status = 'approved', direct_saved = ?, decided_by = ?, decided_at = ?
        WHERE id = ?`,
      [direct ? 1 : 0, actorUser.id, now, row.id]);
    // The copy now lives in the customer slot; the inbox copy goes.
    await deleteInboxFiles(row.id);
    await hub.audit({
      userId: actorUser.id, inboxId: row.id,
      action: direct ? 'direct_saved' : 'approved',
      reason: `Phone Upload: ${row.phone_name || 'phone'} ${hub.SECTION_LABELS[row.section]} `
        + `${direct ? 'saved directly (Settings choice)' : 'approved'} for ${row.target_label || 'customer'}`,
      after: { section: row.section, customer_id: row.customer_id, phone_name: row.phone_name },
    });
    return { document };
  }

  // Other Document: approved copy stays in the inbox archive,
  // downloadable from Upload Inbox beside the customer/supplier name.
  await pool.query(
    `UPDATE phone_upload_inbox
        SET status = 'approved', direct_saved = ?, decided_by = ?, decided_at = ?
      WHERE id = ?`,
    [direct ? 1 : 0, actorUser.id, now, row.id]);
  await hub.audit({
    userId: actorUser.id, inboxId: row.id,
    action: direct ? 'direct_saved' : 'approved',
    reason: `Phone Upload: ${row.phone_name || 'phone'} other document `
      + `${direct ? 'saved directly (Settings choice)' : 'approved'} for ${row.target_label || 'record'}`,
    after: { section: row.section, customer_id: row.customer_id, supplier_id: row.supplier_id, phone_name: row.phone_name },
  });
  return {};
}

// ============================ Phone page ============================
router.get('/app', (req, res) => res.type('html').send(phoneUploadPageHtml()));
router.get('/pair/:token', (req, res) => res.type('html').send(phoneUploadPageHtml()));

// ============================ Phone API =============================
function phoneGate(req, res) {
  const header = String(req.headers.authorization || '');
  const token = String(req.headers['x-phone-token'] || '')
    || (header.startsWith('Phone ') ? header.slice(6).trim() : '');
  const phone = hub.phoneFromToken(token);
  if (!phone) {
    res.status(401).json({
      message: 'This phone is not connected. Ask Admin or Manager to open Phone Upload on the computer and connect this phone again.',
      code: 'phone_not_connected',
    });
    return null;
  }
  return phone;
}

router.post('/phone/pair', async (req, res) => {
  try {
    await ensureSchema();
    const settings = await hub.phoneUploadSettings();
    if (!settings.enabled) {
      return res.status(403).json({ message: 'Phone Upload is turned off on the computer. Ask Admin or Manager.' });
    }
    const out = hub.requestPairing({
      pairToken: req.body?.pair_token, code: req.body?.code,
      phoneName: req.body?.phone_name, ip: req.ip,
    });
    return res.json({ pending_id: out.pendingId, secret: out.secret, phone_name: out.phoneName });
  } catch (e) {
    return res.status(e.status || 500).json({ message: e.message });
  }
});

router.get('/phone/pair/:id', (req, res) => {
  const p = hub.pendingForPhone(req.params.id, req.query.secret);
  if (!p) return res.status(404).json({ message: 'Pairing request not found.' });
  if (p.status === 'approved') {
    return res.json({ status: 'approved', device_token: p.deviceToken, phone_name: p.phoneName });
  }
  if (p.status === 'rejected') {
    return res.json({ status: 'rejected', message: 'The computer did not approve this phone. Ask Admin or Manager.' });
  }
  if (p.status === 'expired') {
    return res.json({ status: 'expired', message: 'This pairing request expired. Enter the code on the computer again.' });
  }
  return res.json({ status: 'pending' });
});

router.get('/phone/me', async (req, res) => {
  const phone = phoneGate(req, res);
  if (!phone) return;
  const settings = await hub.phoneUploadSettings();
  return res.json({
    phone_name: phone.name, enabled: settings.enabled,
    intent: hub.publicIntent(),
  });
});

router.get('/phone/intent', (req, res) => {
  const phone = phoneGate(req, res);
  if (!phone) return;
  return res.json({ intent: hub.publicIntent() });
});

// Customer picker: name, town and licence status ONLY. No balances,
// prices, phone numbers or NTN ever leave on a phone route.
router.get('/phone/customers', async (req, res, next) => {
  try {
    const phone = phoneGate(req, res);
    if (!phone) return;
    if (hub.searchRateLimited(phone.id)) {
      return res.status(429).json({ message: 'Too many searches. Please wait a little.' });
    }
    await ensureSchema();
    const q = String(req.query.q || '').trim().slice(0, 80);
    const params = [];
    let where = '';
    if (q) { where = 'WHERE c.name LIKE ?'; params.push(`%${q}%`); }
    let rows;
    try {
      [rows] = await pool.query(
        `SELECT c.id, c.name, c.drug_licence_no, c.drug_licence_expiry,
                c.registration_no, c.registration_expiry, t.name AS town
           FROM customers c
           LEFT JOIN distribution_towns t ON t.id = c.town_id
           ${where} ORDER BY c.name LIMIT 30`, params);
    } catch (_) {
      // Distribution columns not migrated yet: name only, still safe.
      [rows] = await pool.query(
        `SELECT id, name FROM customers ${q ? 'WHERE name LIKE ?' : ''} ORDER BY name LIMIT 30`,
        q ? [`%${q}%`] : []);
    }
    return res.json(rows.map((r) => ({
      id: Number(r.id), name: r.name, town: r.town || null,
      licence_status: dist.licenceStatus(r, {}),
    })));
  } catch (e) { return next(e); }
});

router.get('/phone/suppliers', async (req, res, next) => {
  try {
    const phone = phoneGate(req, res);
    if (!phone) return;
    if (hub.searchRateLimited(phone.id)) {
      return res.status(429).json({ message: 'Too many searches. Please wait a little.' });
    }
    const q = String(req.query.q || '').trim().slice(0, 80);
    const [rows] = await pool.query(
      `SELECT id, name FROM suppliers ${q ? 'WHERE name LIKE ?' : ''} ORDER BY name LIMIT 30`,
      q ? [`%${q}%`] : []);
    return res.json(rows.map((r) => ({ id: Number(r.id), name: r.name })));
  } catch (e) { return next(e); }
});

router.post('/phone/uploads', async (req, res, next) => {
  try {
    const phone = phoneGate(req, res);
    if (!phone) return;
    await ensureSchema();
    const settings = await hub.phoneUploadSettings();
    if (!settings.enabled) {
      return res.status(403).json({ message: 'Phone Upload is turned off on the computer. Your uploads stay safe on this phone.' });
    }
    const clientId = String(req.body?.client_upload_id || '').trim().slice(0, 80);
    const section = String(req.body?.section || '');
    if (!clientId) return res.status(422).json({ message: 'Upload could not start. Please try again.' });
    if (!hub.SECTIONS.includes(section)) {
      return res.status(422).json({ message: 'Please choose what you are sending.' });
    }
    // Idempotent start: Retry after a network drop returns the same
    // inbox item, never a duplicate.
    const [existing] = await pool.query(
      'SELECT * FROM phone_upload_inbox WHERE client_upload_id = ? LIMIT 1', [clientId]);
    if (existing.length) {
      const row = existing[0];
      const files = await loadFiles(row.id);
      return res.json({
        id: Number(row.id), status: row.status, duplicate: true,
        received_pages: files.map((f) => Number(f.page_no)),
      });
    }
    if (hub.uploadRateLimited(phone.id)) {
      return res.status(429).json({ message: 'Too many uploads in one hour. Please wait and use Retry.' });
    }
    const customerId = req.body?.customer_id ? Number(req.body.customer_id) : null;
    const supplierId = req.body?.supplier_id ? Number(req.body.supplier_id) : null;
    let targetLabel = null;
    if (section === 'drug_licence' || section === 'ntn_certificate') {
      if (!customerId) return res.status(422).json({ message: 'Please pick the customer first.' });
      const [[c]] = await pool.query('SELECT id, name FROM customers WHERE id = ? LIMIT 1', [customerId]);
      if (!c) return res.status(404).json({ message: 'Customer not found. Please pick again.' });
      targetLabel = c.name;
    } else if (section === 'other_document') {
      if (!customerId && !supplierId) {
        return res.status(422).json({ message: 'Please pick a customer or supplier first.' });
      }
      if (customerId) {
        const [[c]] = await pool.query('SELECT id, name FROM customers WHERE id = ? LIMIT 1', [customerId]);
        if (!c) return res.status(404).json({ message: 'Customer not found. Please pick again.' });
        targetLabel = c.name;
      } else {
        const [[s]] = await pool.query('SELECT id, name FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
        if (!s) return res.status(404).json({ message: 'Supplier not found. Please pick again.' });
        targetLabel = s.name;
      }
    }
    const note = String(req.body?.note || '').trim().slice(0, 500) || null;
    const [ins] = await pool.query(
      `INSERT INTO phone_upload_inbox
         (client_upload_id, section, status, customer_id, supplier_id,
          target_label, note, phone_id, phone_name, paired_by)
       VALUES (?, ?, 'receiving', ?, ?, ?, ?, ?, ?, ?)`,
      [clientId, section, customerId, supplierId, targetLabel, note,
        phone.id, phone.name, phone.pairedBy]);
    return res.status(201).json({ id: Number(ins.insertId), status: 'receiving', received_pages: [] });
  } catch (e) { return next(e); }
});

router.post('/phone/uploads/:id/files',
  express.raw({ type: () => true, limit: '16mb' }),
  async (req, res, next) => {
    try {
      const phone = phoneGate(req, res);
      if (!phone) return;
      await ensureSchema();
      const row = await loadInbox(req.params.id);
      if (!row || row.phone_id !== phone.id) {
        return res.status(404).json({ message: 'Upload not found on this computer. Use Retry.' });
      }
      if (row.status !== 'receiving') {
        return res.json({ ok: true, status: row.status, already_received: true });
      }
      const pageNo = Math.max(1, Math.min(60, parseInt(req.query.page_no, 10) || 1));
      if (pageNo > hub.maxFilesFor(row.section)) {
        return res.status(422).json({ message: 'Only one document photo is accepted.' });
      }
      const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const name = String(req.query.name || 'phone-photo.jpg').slice(0, 255);
      const verdict = hub.validateUploadFile({ section: row.section, originalName: name, buffer });
      if (!verdict.ok) return res.status(422).json({ message: verdict.message });
      fs.mkdirSync(inboxDir(row.id), { recursive: true });
      const storedName = `page-${pageNo}-${crypto.randomBytes(4).toString('hex')}${verdict.ext}`;
      const dest = path.join(inboxDir(row.id), storedName);
      fs.writeFileSync(dest, buffer);
      const storedPath = `phone-upload/${row.id}/${storedName}`;
      const sha = crypto.createHash('sha256').update(buffer).digest('hex');
      const [old] = await pool.query(
        'SELECT * FROM phone_upload_files WHERE inbox_id = ? AND page_no = ? LIMIT 1',
        [row.id, pageNo]);
      if (old.length) {
        const resolved = resolveStorageFile(storageRoot(), old[0].stored_path);
        if (resolved && resolved.full !== dest) { try { fs.unlinkSync(resolved.full); } catch (_) { /* gone */ } }
        await pool.query(
          `UPDATE phone_upload_files
              SET original_name = ?, stored_path = ?, mime_type = ?, size_bytes = ?, sha256 = ?
            WHERE id = ?`,
          [name, storedPath, verdict.mime, buffer.length, sha, old[0].id]);
      } else {
        await pool.query(
          `INSERT INTO phone_upload_files
             (inbox_id, page_no, original_name, stored_path, mime_type, size_bytes, sha256)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [row.id, pageNo, name, storedPath, verdict.mime, buffer.length, sha]);
      }
      const files = await loadFiles(row.id);
      await pool.query(
        'UPDATE phone_upload_inbox SET file_count = ? WHERE id = ?', [files.length, row.id]);
      return res.json({ ok: true, page_no: pageNo, received_pages: files.map((f) => Number(f.page_no)) });
    } catch (e) { return next(e); }
  });

router.use('/phone/uploads/:id/files', (err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({ message: 'Photo too big — max 10 MB for documents, 15 MB per invoice page.' });
  }
  return res.status(400).json({ message: 'The photo could not be received. Use Retry.' });
});

router.post('/phone/uploads/:id/finish', async (req, res, next) => {
  try {
    const phone = phoneGate(req, res);
    if (!phone) return;
    await ensureSchema();
    const row = await loadInbox(req.params.id);
    if (!row || row.phone_id !== phone.id) {
      return res.status(404).json({ message: 'Upload not found on this computer. Use Retry.' });
    }
    if (row.status !== 'receiving') {
      return res.json({ ok: true, status: row.status, already_finished: true });
    }
    const files = await loadFiles(row.id);
    if (!files.length) {
      return res.status(422).json({ message: 'Please take a photo first.' });
    }
    const combined = crypto.createHash('sha256')
      .update(files.map((f) => f.sha256 || '').join(':')).digest('hex');
    // Same photo sent twice (different queue item): flag it in the
    // inbox so the approver sees it, never silently drop either.
    const [dup] = await pool.query(
      `SELECT id FROM phone_upload_inbox
        WHERE combined_sha256 = ? AND section = ? AND id != ?
          AND status IN ('waiting', 'approved')
          AND ((customer_id IS NULL AND ? IS NULL) OR customer_id = ?)
        ORDER BY id LIMIT 1`,
      [combined, row.section, row.id, row.customer_id, row.customer_id]);
    await pool.query(
      `UPDATE phone_upload_inbox
          SET status = 'waiting', combined_sha256 = ?, duplicate_of_id = ?, file_count = ?
        WHERE id = ?`,
      [combined, dup.length ? dup[0].id : null, files.length, row.id]);
    phone.lastUploadAt = Date.now();
    await hub.audit({
      userId: phone.pairedBy, inboxId: row.id, action: 'uploaded',
      reason: `Phone Upload: ${phone.name} sent ${hub.SECTION_LABELS[row.section]}`
        + (row.target_label ? ` for ${row.target_label}` : '')
        + ` (${files.length} file${files.length === 1 ? '' : 's'})`,
      after: { section: row.section, customer_id: row.customer_id, supplier_id: row.supplier_id, phone_name: phone.name },
    });

    // Documents may save directly when Settings says so. Invoices
    // always wait for approval. Direct save acts as the desktop
    // user who approved this phone, re-checked at save time.
    const settings = await hub.phoneUploadSettings();
    if (row.section !== 'purchase_invoice' && settings.documentApproval === 'direct') {
      const actor = phone.pairedBy ? await loadUserWithAccess(phone.pairedBy) : null;
      if (actor && canApproveSection(actor, row.section)) {
        try {
          const fresh = await loadInbox(row.id);
          await approveInbox(fresh, actor, { direct: true });
          return res.json({ ok: true, status: 'approved', direct_saved: true });
        } catch (e) {
          // Fall back to waiting: a human approves it in the inbox.
          console.error('[phone-upload] direct save fell back to inbox:', e.message);
        }
      }
    }
    return res.json({ ok: true, status: 'waiting', duplicate_of_id: dup.length ? Number(dup[0].id) : null });
  } catch (e) { return next(e); }
});

router.get('/phone/uploads', async (req, res, next) => {
  try {
    const phone = phoneGate(req, res);
    if (!phone) return;
    await ensureSchema();
    const clientIds = String(req.query.client_ids || '')
      .split(',').map((s) => s.trim()).filter(Boolean).slice(0, 100);
    let rows;
    if (clientIds.length) {
      [rows] = await pool.query(
        `SELECT * FROM phone_upload_inbox
          WHERE phone_id = ? OR client_upload_id IN (${clientIds.map(() => '?').join(', ')})
          ORDER BY id DESC LIMIT 100`,
        [phone.id, ...clientIds]);
    } else {
      [rows] = await pool.query(
        'SELECT * FROM phone_upload_inbox WHERE phone_id = ? ORDER BY id DESC LIMIT 100',
        [phone.id]);
    }
    return res.json(rows.map((r) => ({
      client_upload_id: r.client_upload_id, section: r.section,
      section_label: hub.SECTION_LABELS[r.section] || r.section,
      target_label: r.target_label, customer_id: r.customer_id,
      supplier_id: r.supplier_id, status: r.status,
      reject_reason: r.reject_reason, direct_saved: Number(r.direct_saved || 0) === 1,
      created_at: r.created_at,
    })));
  } catch (e) { return next(e); }
});

// ============================ Desktop API ===========================
router.use(authMiddleware);

async function pairingPayload(req, userId) {
  const pairing = hub.ensurePairing(userId);
  let scheme = 'https';
  let port = captureHttps.CAPTURE_HTTPS_PORT;
  let httpsError = null;
  try {
    const { capturePhoneApp } = require('./purchaseOcr');
    const out = await captureHttps.ensureCaptureListener(capturePhoneApp);
    port = out.port;
  } catch (e) {
    scheme = 'http';
    port = parseInt(process.env.PORT, 10) || 3001;
    httpsError = e.message;
    console.error(`[capture-https] could not start, HTTP fallback: ${e.message}`);
  }
  const url = hub.pairingUrl(port, scheme);
  let qrDataUrl = null;
  if (url) {
    const QRCode = require('qrcode');
    qrDataUrl = await QRCode.toDataURL(url, { width: 320, margin: 1 });
  }
  return {
    code: pairing.code, url, qr_data_url: qrDataUrl,
    https: scheme === 'https', https_error: httpsError,
    code_expires_at: new Date(pairing.codeExpiresAt).toISOString(),
    addresses: capture.lanAddresses().map((a) => a.ip),
    ip_changed: hub.ipChanged(),
  };
}

router.get('/status', async (req, res, next) => {
  try {
    if (!canViewInbox(req.user) && !isManager(req.user)) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    await ensureSchema();
    const settings = await hub.phoneUploadSettings();
    const [[waiting]] = await pool.query(
      "SELECT COUNT(*) AS n FROM phone_upload_inbox WHERE status = 'waiting'");
    const out = {
      enabled: settings.enabled,
      document_approval: settings.documentApproval,
      can_pair: isManager(req.user),
      phones: hub.publicPhones(),
      pending: hub.publicPending(),
      waiting_count: Number(waiting?.n || 0),
      intent: hub.publicIntent(),
      pairing: null,
    };
    // QR + code are pairing secrets: Admin/Manager only.
    if (out.can_pair && settings.enabled) {
      out.pairing = await pairingPayload(req, req.user.id);
    }
    return res.json(out);
  } catch (e) { return next(e); }
});

router.get('/waiting-count', async (req, res, next) => {
  try {
    if (!canViewInbox(req.user)) return res.json({ waiting_count: 0, pending_count: 0 });
    await ensureSchema();
    const [[waiting]] = await pool.query(
      "SELECT COUNT(*) AS n FROM phone_upload_inbox WHERE status = 'waiting'");
    // A phone waiting for approval is waiting work too: the sidebar
    // badge must show it even when the Phone Upload page is closed.
    return res.json({
      waiting_count: Number(waiting?.n || 0),
      pending_count: hub.publicPending().length,
    });
  } catch (e) { return next(e); }
});

router.post('/pairing/new-qr', async (req, res, next) => {
  try {
    if (!isManager(req.user)) {
      return res.status(403).json({ message: 'Only Admin or Manager can show a new QR code.' });
    }
    await ensureSchema();
    const { disconnected } = hub.rotatePairing(req.user.id);
    await hub.audit({
      userId: req.user.id, action: 'new_qr',
      reason: `Phone Upload: new QR shown by ${req.user.name || 'desktop user'}; ${disconnected} phone(s) disconnected`,
      after: { disconnected },
    });
    return res.json({
      disconnected, pairing: await pairingPayload(req, req.user.id),
      phones: [], pending: [],
    });
  } catch (e) { return next(e); }
});

router.post('/pairing/:id/approve', async (req, res, next) => {
  try {
    if (!isManager(req.user)) {
      return res.status(403).json({ message: 'Only Admin or Manager can approve a phone.' });
    }
    const out = hub.approvePending(req.params.id, req.user.id);
    if (!out.ok) return res.status(out.status).json({ message: out.message });
    await hub.audit({
      userId: req.user.id, action: 'paired',
      reason: `Phone Upload: phone "${out.phone.name}" connected, approved by ${req.user.name || 'desktop user'}`,
      after: { phone_name: out.phone.name },
    });
    return res.json({ ok: true, phones: hub.publicPhones(), pending: hub.publicPending() });
  } catch (e) { return next(e); }
});

router.post('/pairing/:id/reject', async (req, res, next) => {
  try {
    if (!isManager(req.user)) {
      return res.status(403).json({ message: 'Only Admin or Manager can decide pairing.' });
    }
    const out = hub.rejectPending(req.params.id);
    if (!out.ok) return res.status(out.status).json({ message: out.message });
    await hub.audit({
      userId: req.user.id, action: 'pairing_rejected',
      reason: `Phone Upload: phone "${out.phoneName}" was not approved by ${req.user.name || 'desktop user'}`,
      after: { phone_name: out.phoneName },
    });
    return res.json({ ok: true, pending: hub.publicPending() });
  } catch (e) { return next(e); }
});

router.delete('/phones/:id', async (req, res, next) => {
  try {
    if (!isManager(req.user)) {
      return res.status(403).json({ message: 'Only Admin or Manager can disconnect a phone.' });
    }
    const phone = hub.disconnectPhone(req.params.id);
    if (!phone) return res.status(404).json({ message: 'Phone not found. It may already be disconnected.' });
    await hub.audit({
      userId: req.user.id, action: 'disconnected',
      reason: `Phone Upload: phone "${phone.name}" disconnected by ${req.user.name || 'desktop user'}`,
      after: { phone_name: phone.name },
    });
    return res.json({ ok: true, phones: hub.publicPhones() });
  } catch (e) { return next(e); }
});

// Shortcut pre-fill: Scan Invoice / Scan with Phone buttons set the
// section (+ customer) the connected phone opens first.
router.post('/intent', async (req, res, next) => {
  try {
    if (!canViewInbox(req.user) && !isManager(req.user)) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    await ensureSchema();
    const section = String(req.body?.section || '');
    if (!hub.SECTIONS.includes(section)) {
      return res.status(422).json({ message: 'Unknown upload section.' });
    }
    const customerId = req.body?.customer_id ? Number(req.body.customer_id) : null;
    const supplierId = req.body?.supplier_id ? Number(req.body.supplier_id) : null;
    let label = null;
    if (customerId) {
      const [[c]] = await pool.query('SELECT name FROM customers WHERE id = ? LIMIT 1', [customerId]);
      label = c ? c.name : null;
    } else if (supplierId) {
      const [[s]] = await pool.query('SELECT name FROM suppliers WHERE id = ? LIMIT 1', [supplierId]);
      label = s ? s.name : null;
    }
    const intent = hub.setIntent({ section, customerId, supplierId, label, setBy: req.user.id });
    return res.json({ ok: true, intent, phones_connected: hub.publicPhones().length });
  } catch (e) { return next(e); }
});

router.get('/inbox', async (req, res, next) => {
  try {
    if (!canViewInbox(req.user)) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    await ensureSchema();
    const status = String(req.query.status || 'waiting');
    const allowed = ['waiting', 'approved', 'rejected', 'all'];
    if (!allowed.includes(status)) {
      return res.status(422).json({ message: 'Unknown inbox filter.' });
    }
    // 'receiving' rows show in Waiting/All as "Receiving…" so the
    // desktop sees an upload arriving live instead of an empty
    // inbox while the phone is still sending pages.
    const [rows] = status === 'all'
      ? await pool.query(
        'SELECT * FROM phone_upload_inbox ORDER BY id DESC LIMIT 200')
      : status === 'waiting'
        ? await pool.query(
          "SELECT * FROM phone_upload_inbox WHERE status IN ('waiting', 'receiving') ORDER BY id DESC LIMIT 200")
        : await pool.query(
          'SELECT * FROM phone_upload_inbox WHERE status = ? ORDER BY id DESC LIMIT 200', [status]);
    const out = [];
    for (const row of rows) {
      out.push(hub.serializeInbox(row, await loadFiles(row.id)));
    }
    const [[waiting]] = await pool.query(
      "SELECT COUNT(*) AS n FROM phone_upload_inbox WHERE status = 'waiting'");
    return res.json({ items: out, waiting_count: Number(waiting?.n || 0) });
  } catch (e) { return next(e); }
});

router.get('/inbox/:id', async (req, res, next) => {
  try {
    if (!canViewInbox(req.user)) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    await ensureSchema();
    const row = await loadInbox(req.params.id);
    if (!row) return res.status(404).json({ message: 'Inbox item not found.' });
    const out = hub.serializeInbox(row, await loadFiles(row.id));
    if (row.ocr_result) {
      try { out.ocr_result = JSON.parse(row.ocr_result); } catch (_) { out.ocr_result = null; }
    }
    return res.json(out);
  } catch (e) { return next(e); }
});

router.get('/inbox/:id/files/:fileId', async (req, res, next) => {
  try {
    if (!canViewInbox(req.user)) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    await ensureSchema();
    const [[file]] = await pool.query(
      'SELECT * FROM phone_upload_files WHERE id = ? AND inbox_id = ? LIMIT 1',
      [req.params.fileId, req.params.id]);
    if (!file) return res.status(404).json({ message: 'File not found.' });
    const resolved = resolveStorageFile(storageRoot(), file.stored_path);
    if (!resolved) return res.status(404).json({ message: 'File is missing on this computer.' });
    res.set('Content-Type', file.mime_type);
    res.set('X-Content-Type-Options', 'nosniff');
    const disposition = req.query.download ? 'attachment' : 'inline';
    res.set('Content-Disposition',
      `${disposition}; filename="${String(file.original_name).replace(/["\r\n]/g, '_')}"`);
    return res.sendFile(resolved.full);
  } catch (e) { return next(e); }
});

router.post('/inbox/:id/approve', async (req, res, next) => {
  try {
    await ensureSchema();
    const row = await loadInbox(req.params.id);
    if (!row) return res.status(404).json({ message: 'Inbox item not found.' });
    if (!canApproveSection(req.user, row.section)) {
      return res.status(403).json({
        message: row.section === 'purchase_invoice'
          ? 'You need purchase invoice permission to approve invoice uploads.'
          : 'You need document permission to approve this upload.',
      });
    }
    if (row.status !== 'waiting') {
      return res.status(409).json({ message: `This upload is already ${row.status}.` });
    }
    const out = await approveInbox(row, req.user);
    const fresh = await loadInbox(row.id);
    return res.json({
      ok: true, item: hub.serializeInbox(fresh, await loadFiles(row.id)),
      ocr_result: out.ocr_result || null, document: out.document || null,
    });
  } catch (e) {
    if (e && e.status) return res.status(e.status).json({ message: e.message });
    return next(e);
  }
});

router.post('/inbox/:id/reject', async (req, res, next) => {
  try {
    await ensureSchema();
    const row = await loadInbox(req.params.id);
    if (!row) return res.status(404).json({ message: 'Inbox item not found.' });
    if (!canApproveSection(req.user, row.section) && !isManager(req.user)) {
      return res.status(403).json({ message: 'You do not have permission to reject this upload.' });
    }
    if (row.status !== 'waiting') {
      return res.status(409).json({ message: `This upload is already ${row.status}.` });
    }
    const reason = String(req.body?.reason || '').trim().slice(0, 500)
      || 'Photo was not clear. Please take it again.';
    await pool.query(
      `UPDATE phone_upload_inbox
          SET status = 'rejected', reject_reason = ?, decided_by = ?, decided_at = ?
        WHERE id = ?`,
      [reason, req.user.id, new Date(), row.id]);
    await deleteInboxFiles(row.id);
    await hub.audit({
      userId: req.user.id, inboxId: row.id, action: 'rejected',
      reason: `Phone Upload: ${hub.SECTION_LABELS[row.section]} from ${row.phone_name || 'phone'} rejected by ${req.user.name || 'desktop user'} — ${reason}`,
      after: { section: row.section, customer_id: row.customer_id, phone_name: row.phone_name },
    });
    const fresh = await loadInbox(row.id);
    return res.json({ ok: true, item: hub.serializeInbox(fresh, []) });
  } catch (e) { return next(e); }
});

module.exports = router;
module.exports.approveInbox = approveInbox;
