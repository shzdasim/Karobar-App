'use strict';
// Scan with Phone for customer licence/NTN documents (Distribution
// Module 1). Reuses the purchase-OCR capture session store, HTTPS
// listener, phone page and QR pattern with a document target
// ({type:'customer-document', customerId, slot}) — same security:
// 128-bit one-time token (hashed at rest), 5-minute window extended
// by activity, one phone, 6-digit code + desktop approval, token
// killed the moment the document is stored. Differences from OCR,
// by design: single file, document limits (JPG/PNG/PDF, 10 MB,
// magic bytes must match the extension — the exact
// validateDocumentUpload rule direct upload uses), stored through
// the same saveCustomerDocument path (replace rule + audit row,
// actor = the desktop user who created the session), and NOT gated
// by purchase_ocr_enabled (that gate is inside the OCR router).
//
// Desktop (logged in, distribution.documents.manage):
//   POST   /api/customers/:id/documents/capture-session {slot}
//   GET    /api/customers/:id/documents/capture-session/:sessionId
//   POST   .../capture-session/:sessionId/approve
//   DELETE .../capture-session/:sessionId
// Phone (no login, token + approved phone cookie only):
//   GET    /api/document-capture/:token          (camera page)
//   GET    /api/document-capture/:token/status
//   POST   /api/document-capture/:token/upload?name=licence.jpg
//   POST   /api/document-capture/:token/finish   (stores, kills token)
const express = require('express');
const { authMiddleware, can, loadUserWithAccess } = require('../auth');
const { validationError } = require('../helpers');
const dist = require('../services/distribution');
const capture = require('../services/purchaseOcr/captureSessions');
const captureHttps = require('../services/purchaseOcr/captureHttps');
const { documentCapturePageHtml, captureErrorHtml } =
  require('../services/purchaseOcr/capturePage');
const distributionRoutes = require('./distribution');

const router = express.Router();

const SLOT_LABELS = { licence: 'Licence', ntn_certificate: 'NTN Certificate' };
const DOCUMENT_MIMES = ['image/jpeg', 'image/png', 'application/pdf'];

function phoneKey(req, res) {
  const cookie = String(req.headers.cookie || '');
  const m = cookie.match(/karobar_document_capture_phone=([a-f0-9]{32})/);
  if (m) return m[1];
  const key = require('crypto').randomBytes(16).toString('hex');
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `karobar_document_capture_phone=${key}; Path=/api/document-capture; HttpOnly; SameSite=Lax; Max-Age=900${secure}`);
  return key;
}

function documentSession(token) {
  const session = capture.getByToken(token);
  if (!session || !session.target || session.target.type !== 'customer-document') return null;
  return session;
}

// ---- Phone routes (public, token-gated; no Karobar login) ----
router.get('/document-capture/:token', (req, res) => {
  const session = documentSession(req.params.token);
  if (!session) {
    return res.status(410).type('html').send(
      captureErrorHtml('This QR code has expired.'));
  }
  const key = phoneKey(req, res);
  const joined = capture.phoneConnect(session, key);
  if (!joined.ok) return res.status(joined.status).type('html').send(captureErrorHtml(joined.message));
  return res.type('html').send(documentCapturePageHtml({
    code: session.code, label: SLOT_LABELS[session.target.slot] || 'Document',
  }));
});

router.get('/document-capture/:token/status', (req, res) => {
  const session = documentSession(req.params.token);
  if (!session) return res.status(410).json({ message: 'QR code expired.' });
  const key = phoneKey(req, res);
  const joined = capture.phoneConnect(session, key);
  if (!joined.ok) return res.status(joined.status).json({ message: joined.message });
  return res.json({
    approved: joined.approved, pages_received: session.pages.length,
    status: session.status, error: session.error,
  });
});

router.post('/document-capture/:token/upload',
  // Any content type (Safari labels camera photos itself); the real
  // type is checked from the bytes, exactly like direct upload.
  express.raw({ type: () => true, limit: '11mb' }),
  (req, res) => {
    const session = documentSession(req.params.token);
    if (!session) return res.status(410).json({ message: 'QR code expired. Show a new one on the computer.' });
    const key = phoneKey(req, res);
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const name = String(req.query.name || 'document-photo.jpg');
    // Identical validation to direct upload, before anything is held.
    const verdict = dist.validateDocumentUpload({
      slot: session.target.slot, originalName: name,
      size: buffer.length, head: buffer.subarray(0, 8),
    });
    if (!verdict.ok) return res.status(422).json({ message: verdict.message });
    // Retake replaces the held photo (still one file, approved phone).
    if (session.pages.length) capture.clearPages(session);
    const out = capture.addPage(session, key, { name, buffer });
    if (!out.ok) return res.status(out.status).json({ message: out.message });
    return res.json(out);
  });

router.use('/document-capture/:token/upload', (err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({
      message: 'Document is too large. Maximum size is 10 MB.',
    });
  }
  return res.status(400).json({
    message: 'The document could not be received. Please try again.',
  });
});

router.post('/document-capture/:token/finish', async (req, res) => {
  const session = documentSession(req.params.token);
  if (!session) return res.status(410).json({ message: 'QR code expired. Show a new one on the computer.' });
  const key = phoneKey(req, res);
  if (session.phoneKey !== key) {
    return res.status(403).json({ message: 'This phone is not the connected phone.' });
  }
  if (!['approved', 'receiving'].includes(session.status) || !session.pages.length) {
    return res.status(422).json({ message: 'Please take a photo first.' });
  }
  const page = session.pages[0];
  capture.beginSaving(session);
  try { await dist.ensureDistributionSchema(); } catch (_) { /* migrator backstop */ }
  try {
    // Re-check at store time: the customer must still exist and the
    // desktop user who created the session must still hold the
    // documents.manage permission (revocation inside the 5-minute
    // window must not let the phone store the document).
    const customer = await distributionRoutes.loadCustomer(session.target.customerId);
    if (!customer) throw Object.assign(new Error('Customer not found.'), { status: 404 });
    const actor = await loadUserWithAccess(session.userId);
    if (!can(actor, 'distribution.documents.manage')) {
      throw Object.assign(
        new Error('The computer user no longer has permission to manage documents.'),
        { status: 403 });
    }
    const { document } = await distributionRoutes.saveCustomerDocument({
      customer, slot: session.target.slot, originalName: page.name,
      buffer: page.buffer, userId: session.userId, source: 'phone',
    });
    capture.finishSession(session, { result: document, killToken: true });
    return res.json({ ok: true, document });
  } catch (e) {
    capture.finishSession(session, {
      error: (e && e.message) || 'The document could not be saved. Please show a new QR code and try again.',
      killToken: true,
    });
    return res.status(e.status || 500).json({ message: session.error });
  }
});

// ---- Desktop routes (login + distribution.documents.manage) ----
// Auth scoped to the capture-session paths only, so other
// /customers/* requests fall through untouched to their routers.
router.use('/customers/:id/documents/capture-session', authMiddleware);

async function desktopGate(req, res) {
  const customer = await distributionRoutes.loadCustomer(req.params.id);
  if (!customer) {
    res.status(404).json({ message: 'Customer not found' });
    return null;
  }
  if (!can(req.user, 'distribution.documents.manage')) {
    res.status(403).json({ message: 'This action is unauthorized.' });
    return null;
  }
  return customer;
}

// Only the user who created the session may poll/approve/cancel it,
// and only for the customer it targets.
function ownSession(req, res) {
  const session = capture.getById(req.params.sessionId);
  if (!session || !session.target || session.target.type !== 'customer-document'
      || Number(session.target.customerId) !== Number(req.params.id)
      || Number(session.userId) !== Number(req.user.id)) {
    res.status(404).json({ message: 'Capture session not found or expired.' });
    return null;
  }
  return session;
}

router.post('/customers/:id/documents/capture-session', async (req, res, next) => {
  try {
    const customer = await desktopGate(req, res);
    if (!customer) return;
    const slot = String(req.body?.slot || '');
    if (!SLOT_LABELS[slot]) {
      return validationError(res, { slot: ['Document slot must be licence or ntn_certificate.'] });
    }
    let scheme = 'https';
    let port = captureHttps.CAPTURE_HTTPS_PORT;
    let httpsError = null;
    try {
      // Lazy require: purchaseOcr mounts this router in its phone
      // app, so a top-level require here would be circular. By
      // request time both modules are fully loaded, and whichever
      // feature starts the listener first serves both.
      const { capturePhoneApp } = require('./purchaseOcr');
      const out = await captureHttps.ensureCaptureListener(capturePhoneApp);
      port = out.port;
    } catch (e) {
      scheme = 'http';
      port = parseInt(process.env.PORT, 10) || 3001;
      httpsError = e.message;
      console.error(`[capture-https] could not start, HTTP fallback: ${e.message}`);
    }
    const { session, url, addresses } = capture.createSession({
      userId: req.user.id,
      target: { type: 'customer-document', customerId: Number(customer.id), slot },
      capturePath: '/api/document-capture',
      maxPages: 1,
      maxPageBytes: 10 * 1024 * 1024,
      allowedMimes: DOCUMENT_MIMES,
      port, scheme,
    });
    if (!url) {
      capture.cancel(session);
      return res.status(422).json({
        message: 'No Wi-Fi/LAN address found on this computer. Connect the PC and phone to the same Wi-Fi, or use the phone hotspot.',
      });
    }
    const QRCode = require('qrcode');
    const qrDataUrl = await QRCode.toDataURL(url, { width: 320, margin: 1 });
    return res.json({
      id: session.id, code: session.code, url, qr_data_url: qrDataUrl,
      https: scheme === 'https', https_error: httpsError,
      status: session.status, slot,
      expires_at: new Date(session.expiresAt).toISOString(),
      addresses: addresses.map((a) => a.ip),
    });
  } catch (e) { return next(e); }
});

router.get('/customers/:id/documents/capture-session/:sessionId', async (req, res) => {
  const customer = await desktopGate(req, res);
  if (!customer) return;
  const session = ownSession(req, res);
  if (!session) return;
  return res.json(capture.publicStatus(session));
});

router.post('/customers/:id/documents/capture-session/:sessionId/approve', async (req, res) => {
  const customer = await desktopGate(req, res);
  if (!customer) return;
  const session = ownSession(req, res);
  if (!session) return;
  const out = capture.approve(session);
  if (!out.ok) return res.status(out.status).json({ message: out.message });
  return res.json(capture.publicStatus(session));
});

router.delete('/customers/:id/documents/capture-session/:sessionId', async (req, res) => {
  const customer = await desktopGate(req, res);
  if (!customer) return;
  const session = ownSession(req, res);
  if (!session) return;
  const out = capture.cancel(session);
  if (!out.ok) return res.status(out.status).json({ message: out.message });
  return res.json({ cancelled: true });
});

module.exports = router;
