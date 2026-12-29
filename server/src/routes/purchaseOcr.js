'use strict';
// Purchase-invoice OCR (Phase 1 backend). Mounted at /api/purchase-ocr
// BEFORE the /api-wide routers, with its own auth + permission.
// Setting purchase_ocr_enabled defaults OFF: every endpoint 403s and
// nothing else in the app changes. Scan/review NEVER post or save an
// invoice and NEVER create a product; the only write is an explicit
// human-picked supplier alias (POST /alias).
const express = require('express');
const { pool } = require('../db');
const { serialize } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const ocrEngine = require('../services/purchaseOcr/ocrEngine');
const { parseInvoicePages, parseDateText } = require('../services/purchaseOcr/tableParse');
const review = require('../services/purchaseOcr/review');
const capture = require('../services/purchaseOcr/captureSessions');
const captureHttps = require('../services/purchaseOcr/captureHttps');
const smartOcr = require('../services/purchaseOcr/smartOcr');
const serverIdentity = require('../services/serverIdentity');
const {
  capturePageHtml, captureErrorHtml, captureSetupHtml,
} = require('../services/purchaseOcr/capturePage');

const router = express.Router();

async function ocrSettings() {
  try {
    const [[row]] = await pool.query(
      'SELECT purchase_ocr_enabled, smart_ocr_enabled FROM settings WHERE id = 1 LIMIT 1');
    return {
      ocr: Boolean(row) && Number(row.purchase_ocr_enabled ?? 0) === 1,
      smart: Boolean(row) && Number(row.smart_ocr_enabled ?? 0) === 1,
    };
  } catch (_) {
    return { ocr: false, smart: false }; // column not migrated yet = OFF
  }
}
async function ocrEnabled() { return (await ocrSettings()).ocr; }

router.use(async (req, res, next) => {
  try {
    if (!req.path.startsWith('/smart-') && !(await ocrEnabled())) {
      return res.status(403).json({
        message: 'Purchase invoice OCR is off. Turn it on in Settings first.',
        purchase_ocr_enabled: false,
      });
    }
    next();
  } catch (e) { next(e); }
});

// ---- QR phone capture (public, token-gated; no Karobar login) ----
// The phone has no account: the 128-bit one-time token in the QR,
// the 6-digit code match, and desktop approval are the gate. These
// routes are upload-only and die with the session.
function phoneKey(req, res) {
  const cookie = String(req.headers.cookie || '');
  const m = cookie.match(/karobar_capture_phone=([a-f0-9]{32})/);
  if (m) return m[1];
  const key = require('crypto').randomBytes(16).toString('hex');
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `karobar_capture_phone=${key}; Path=/api/purchase-ocr/capture; HttpOnly; SameSite=Lax; Max-Age=900${secure}`);
  return key;
}

// One-time phone setup (public; the CA certificate is public
// material — the private key never leaves this computer). Lets a
// shop phone trust this computer's capture CA so Safari stops
// showing "This Connection Is Not Private" for the QR page.
function captureCertsForRequest() {
  return serverIdentity.ensureCaptureCertificates(
    capture.lanAddresses().map((a) => a.ip));
}

router.get('/capture-setup', (req, res) => {
  const certs = captureCertsForRequest();
  return res.type('html').send(captureSetupHtml({
    caName: certs.caName, caFingerprint: certs.caFingerprint,
  }));
});

router.get('/capture-ca.crt', (req, res) => {
  const certs = captureCertsForRequest();
  res.setHeader('Content-Disposition', 'attachment; filename="karobar-capture-ca.crt"');
  return res.type('application/x-x509-ca-cert').send(certs.caCertPem);
});

router.get('/capture-ca.mobileconfig', (req, res) => {
  const certs = captureCertsForRequest();
  const der = new (require('crypto').X509Certificate)(certs.caCertPem).raw;
  const b64 = der.toString('base64').match(/.{1,52}/g).join('\n');
  // Stable UUID from the CA fingerprint: reinstalling replaces the
  // same profile instead of stacking duplicates.
  const h = certs.caFingerprint.replace(/:/g, '').toLowerCase();
  const uuid = `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>PayloadContent</key>
  <array>
    <dict>
      <key>PayloadCertificateFileName</key>
      <string>karobar-capture-ca.crt</string>
      <key>PayloadContent</key>
      <data>
${b64}
      </data>
      <key>PayloadDescription</key>
      <string>Lets this phone open the Karobar invoice QR page from your shop computer without a security warning.</string>
      <key>PayloadDisplayName</key>
      <string>${certs.caName}</string>
      <key>PayloadIdentifier</key>
      <string>com.karobar.capture.ca.${h.slice(0, 8)}</string>
      <key>PayloadType</key>
      <string>com.apple.security.root</string>
      <key>PayloadUUID</key>
      <string>${uuid}</string>
      <key>PayloadVersion</key>
      <integer>1</integer>
    </dict>
  </array>
  <key>PayloadDescription</key>
  <string>One-time setup so this phone can send invoice photos to your shop computer.</string>
  <key>PayloadDisplayName</key>
  <string>Karobar Phone Setup</string>
  <key>PayloadIdentifier</key>
  <string>com.karobar.capture.setup.${h.slice(0, 8)}</string>
  <key>PayloadRemovalDisallowed</key>
  <false/>
  <key>PayloadType</key>
  <string>Configuration</string>
  <key>PayloadUUID</key>
  <string>${uuid.replace(/^./, 'b')}</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
</dict>
</plist>
`;
  res.setHeader('Content-Disposition', 'attachment; filename="karobar-phone-setup.mobileconfig"');
  return res.type('application/x-apple-aspen-config').send(plist);
});

router.get('/capture/:token', (req, res) => {
  const session = capture.getByToken(req.params.token);
  if (!session) {
    return res.status(410).type('html').send(
      captureErrorHtml('This QR code has expired.'));
  }
  const key = phoneKey(req, res);
  const joined = capture.phoneConnect(session, key);
  if (!joined.ok) return res.status(joined.status).type('html').send(captureErrorHtml(joined.message));
  return res.type('html').send(capturePageHtml({ code: session.code }));
});

router.get('/capture/:token/status', (req, res) => {
  const session = capture.getByToken(req.params.token);
  if (!session) return res.status(410).json({ message: 'QR code expired.' });
  const key = phoneKey(req, res);
  const joined = capture.phoneConnect(session, key);
  if (!joined.ok) return res.status(joined.status).json({ message: joined.message });
  return res.json({ approved: joined.approved, pages_received: session.pages.length,
    pages_total: session.pagesTotal || session.pages.length, status: session.status,
    progress: session.progress, error: session.error });
});

router.post('/capture/:token/upload',
  // Accept any content type: Safari may label a camera photo with
  // its own type. The real type is checked from the file bytes.
  express.raw({ type: () => true, limit: '16mb' }),
  (req, res) => {
    const session = capture.getByToken(req.params.token);
    if (!session) return res.status(410).json({ message: 'QR code expired. Show a new one on the computer.' });
    const key = phoneKey(req, res);
    const out = capture.addPage(session, key, {
      name: req.query.name || 'invoice-photo.jpg',
      buffer: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
    });
    if (!out.ok) return res.status(out.status).json({ message: out.message });
    return res.json(out);
  });

// Upload errors (for example a photo over the size limit) must
// reach the phone as plain JSON — Safari shows an HTML error page
// as the meaningless "string did not match the expected pattern".
router.use('/capture/:token/upload', (err, req, res, next) => {
  if (err && (err.type === 'entity.too.large' || err.status === 413)) {
    return res.status(413).json({
      message: 'This photo is too large. Please take it again or choose a smaller photo.',
    });
  }
  return res.status(400).json({
    message: 'The photo could not be received. Please try again.',
  });
});

router.post('/capture/:token/finish', async (req, res) => {
  const session = capture.getByToken(req.params.token);
  if (!session) return res.status(410).json({ message: 'QR code expired. Show a new one on the computer.' });
  const key = phoneKey(req, res);
  if (session.phoneKey !== key) {
    return res.status(403).json({ message: 'This phone is not the connected phone.' });
  }
  if (!session.pages.length) {
    return res.status(422).json({ message: 'Please take a photo first.' });
  }
  if (session.status === 'ocr' || session.status === 'done') return res.json({ ok: true });
  // From here the session cannot expire: it stays until the review
  // is ready or OCR fails, however long reading takes. Phone and
  // desktop both poll progress; neither is told "Done" early.
  capture.beginOcr(session);
  const pages = session.pages;
  scanFiles(pages, session.supplierId, (progress) => { session.progress = progress; })
    .then((out) => capture.finishOcr(session, { result: out }))
    .catch((e) => capture.finishOcr(session, {
      error: (e && e.message) || 'OCR failed. Please try a clearer photo.',
    }));
  return res.json({ ok: true });
});

// Everything below needs a logged-in user with purchase permission.
router.use(authMiddleware);
router.use(requirePerm('purchase-invoice.create'));

// GET /api/purchase-ocr/status
router.get('/status', async (req, res) => {
  res.json({
    enabled: true,
    models_present: ocrEngine.modelsPresent(),
    // 'packaged' | 'dev' | 'installed' — panel guidance when missing:
    // a dev checkout needs `npm run ocr:models`, an old installed
    // shell needs the full update. Never mix the two messages.
    models_source: ocrEngine.modelsSource(),
    engine_ready: ocrEngine.engineReady(),
  });
});

// ---- Smart OCR help (optional MiniCPM exception reader) ----
// Reachable while purchase OCR is off so Settings can show download
// state; still behind login + purchase permission below.
router.get('/smart-status', async (req, res) => {
  const s = await ocrSettings();
  res.json({ ...smartOcr.status(s.smart), purchase_ocr_enabled: s.ocr });
});
router.post('/smart-download', async (req, res) => {
  const s = await ocrSettings();
  smartOcr.startDownload();
  res.json(smartOcr.status(s.smart));
});
router.delete('/smart-model', async (req, res) => {
  try {
    const out = smartOcr.removeModel();
    const s = await ocrSettings();
    res.json({ ...out, ...smartOcr.status(s.smart) });
  } catch (e) {
    res.status(e.status || 500).json({ message: e.message });
  }
});

// Start (or reuse) the capture HTTPS listener for the current LAN
// IPs. Returns {port, certs, addresses}; throws when the port
// cannot bind. Shared with document capture (same listener, same
// phone app below — whoever starts it first serves both).
async function ensureCaptureListener() {
  return captureHttps.ensureCaptureListener(capturePhoneApp);
}

// POST /api/purchase-ocr/capture-session {supplier_id?} — desktop
// shows the QR; phone scans it on the same Wi-Fi. No typed IP.
// The QR is HTTPS (iPhone Safari HTTPS-Only refuses HTTP LAN URLs).
// If the HTTPS port cannot start, fall back to the plain-HTTP QR
// and say so plainly — Android still works, iPhone may not.
router.post('/capture-session', async (req, res, next) => {
  try {
    let scheme = 'https';
    let port = captureHttps.CAPTURE_HTTPS_PORT;
    let httpsError = null;
    try {
      const out = await ensureCaptureListener();
      port = out.port;
    } catch (e) {
      scheme = 'http';
      port = parseInt(process.env.PORT, 10) || 3001;
      httpsError = e.message;
      console.error(`[capture-https] could not start, HTTP fallback: ${e.message}`);
    }
    const { session, url, addresses } = capture.createSession({
      userId: req.user && req.user.id,
      supplierId: req.body && req.body.supplier_id ? Number(req.body.supplier_id) : null,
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
      https: scheme === 'https',
      https_error: httpsError,
      status: session.status,
      expires_at: new Date(session.expiresAt).toISOString(),
      addresses: addresses.map((a) => a.ip),
    });
  } catch (e) { return next(e); }
});

// POST /api/purchase-ocr/capture-setup-info — desktop shows a setup
// QR; the phone installs this computer's capture CA once so the
// invoice QR opens without a security warning afterwards.
router.post('/capture-setup-info', async (req, res, next) => {
  try {
    const out = await ensureCaptureListener();
    const host = capture.pickLanIp();
    if (!host) {
      return res.status(422).json({
        message: 'No Wi-Fi/LAN address found on this computer. Connect the PC and phone to the same Wi-Fi, or use the phone hotspot.',
      });
    }
    const url = `https://${host}:${out.port}/api/purchase-ocr/capture-setup`;
    const QRCode = require('qrcode');
    const qrDataUrl = await QRCode.toDataURL(url, { width: 320, margin: 1 });
    return res.json({
      url, qr_data_url: qrDataUrl,
      ca_name: out.certs.caName,
      ca_fingerprint: out.certs.caFingerprint,
    });
  } catch (e) {
    return res.status(422).json({
      message: `Could not start the secure phone connection on this computer: ${e.message}`,
    });
  }
});

// GET /api/purchase-ocr/capture-session/:id — desktop poll.
router.get('/capture-session/:id', (req, res) => {
  const session = capture.getById(req.params.id);
  if (!session) return res.status(404).json({ message: 'Capture session not found or expired.' });
  return res.json(serialize(capture.publicStatus(session)));
});

// POST /api/purchase-ocr/capture-session/:id/approve — code matched.
router.post('/capture-session/:id/approve', (req, res) => {
  const session = capture.getById(req.params.id);
  const out = capture.approve(session);
  if (!out.ok) return res.status(out.status).json({ message: out.message });
  return res.json(capture.publicStatus(session));
});

// DELETE /api/purchase-ocr/capture-session/:id — kill token now.
router.delete('/capture-session/:id', (req, res) => {
  const session = capture.getById(req.params.id);
  const out = capture.cancel(session);
  if (!out.ok) return res.status(out.status).json({ message: out.message });
  return res.json({ cancelled: true });
});

// POST /api/purchase-ocr/warmup — load ONNX sessions ahead of first scan
// (panel mount). Never blocks the UI; failure surfaces on scan.
router.post('/warmup', async (req, res) => {
  if (!ocrEngine.modelsPresent()) {
    return res.json({ ready: false, models_present: false });
  }
  ocrEngine.warmup().catch(() => {});
  return res.json({ ready: ocrEngine.engineReady(), models_present: true, warming: true });
});

function pdfTextToParsed(text) {
  // Text-layer PDF: one row per text line carrying name + trailing
  // numbers (tp qty amount). Best-effort; review flags weak rows.
  const rows = [];
  let supplierName = null; let number = null; let date = null; let total = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!supplierName && /(sales|distributor|agency|pharma|cosm)/i.test(line) && line.length < 80) supplierName = line;
    const invM = line.match(/(?:inv\.?\s*no\.?|invoice\s*(?:no|#))\s*[:=]?\s*(\d{3,})/i);
    if (invM && !number) number = invM[1];
    if (!date) date = parseDateText(line);
    const totalM = line.match(/(?:grand total|net payable|total amount)\D*([\d,]+\.?\d*)/i);
    if (totalM) total = Number(totalM[1].replace(/,/g, ''));
    const rowM = line.match(/^(.{3,}?)\s+([\d,]+\.?\d*)\s+(\d+)\s+([\d,]+\.?\d*)$/);
    if (rowM && /[A-Za-z]{3,}/.test(rowM[1]) && !/total|amount|qty|price/i.test(rowM[1])) {
      const tp = Number(rowM[2].replace(/,/g, ''));
      const qty = Number(rowM[3]);
      const amount = Number(rowM[4].replace(/,/g, ''));
      rows.push({
        invoice_name: rowM[1].trim(), brand: null, mrp: null, tp, qty, bonus: 0,
        batch: null, expiry: null, amount, disc_pct: 0,
        gst: 0, add_gst: 0, net: amount, conf: 1,
        flags: Math.abs(qty * tp - amount) > 0.51
          ? [`amount mismatch: qty*tp=${(qty * tp).toFixed(2)} vs ${amount}`] : [],
      });
    }
  }
  const sum = (k) => Math.round(rows.reduce((s, r) => s + (Number(r[k]) || 0), 0) * 100) / 100;
  return {
    format: 'pdf-text', supplier_name: supplierName,
    invoice: { number, date, total: total ?? (rows.length ? sum('net') : null), gst: 0, add_gst: 0, advance_tax: null },
    rows,
    totals: { amount: sum('amount'), gst: 0, add_gst: 0, net: sum('net'), printed: {} },
    warnings: ['PDF text layer used — check every row against the invoice'],
  };
}

// OCR one page, retrying quarter-turns when the upright read finds
// no invoice rows. A sideways/upside-down photo OCRs as gibberish
// and parses to 0 rows ("page layout not recognised") even when the
// photo itself is perfectly readable — phone canvas conversion can
// strip EXIF orientation and send exactly that (Al Aziz invoice,
// 2026-12-24: upright 12 rows, rotated 0). Retries run only on a
// 0-row page, sequentially, stopping at the first orientation that
// yields rows, so normal scans pay nothing.
function pageParseScore(lines) {
  const parsed = parseInvoicePages([lines]);
  let score = parsed.rows.length * 3;
  for (const r of parsed.rows) {
    if (r.qty > 0) score += 2;
    if (r.tp > 0) score += 2;
    if (r.amount != null) score += 1;
    if (r.batch) score += 1;
    if (r.qty > 0 && r.tp > 0 && r.amount != null &&
        Math.abs(r.qty * r.tp - r.amount) <= Math.max(1.5, r.amount * 0.02)) score += 3;
    score -= (r.flags || []).length;
  }
  return { parsed, score };
}

async function ocrPageWithOrientation(buffer, scanWarnings, onRetry = null) {
  const first = await ocrEngine.ocrImage(buffer);
  const firstScore = pageParseScore(first.lines);
  const badRows = firstScore.parsed.rows.filter((r) => !(r.qty > 0) || !(r.tp > 0)).length;
  const needsHiRes = firstScore.parsed.rows.length === 0 ||
    badRows >= Math.max(1, Math.ceil(firstScore.parsed.rows.length * 0.25));
  if (!needsHiRes) return first;
  // Far phone photo: invoice occupies part of frame, detector scale
  // too small (2026-12-29 degraded Premier simulation: 80% frame
  // width collapsed to 3 rows; detMax 2560 recovered 12). Try hi-res
  // before orientation rotations; accept only on clear score gain.
  try {
    if (onRetry) onRetry();
    const hi = await ocrEngine.ocrImage(buffer, { detMax: 2560 });
    if (pageParseScore(hi.lines).score > firstScore.score) {
      scanWarnings.push(
        'Photo was far/small — re-read at higher resolution. Please check every row.');
      hi.seconds = Math.round((first.seconds + hi.seconds) * 100) / 100;
      if (firstScore.parsed.rows.length > 0) return hi;
      // 0-row first read: hi-res may still be sideways gibberish;
      // only accept outright when it found rows.
      if (pageParseScore(hi.lines).parsed.rows.length > 0) return hi;
    }
  } catch (_) { /* hi-res is best-effort */ }
  if (firstScore.parsed.rows.length > 0) return first;
  for (const degrees of [90, -90, 180]) {
    if (onRetry) onRetry();
    let rotated;
    try {
      rotated = await ocrEngine.rotateImage(buffer, degrees);
    } catch (_) {
      return first;
    }
    const retry = await ocrEngine.ocrImage(rotated);
    if (parseInvoicePages([retry.lines]).rows.length > 0) {
      scanWarnings.push(
        'Photo was sideways or upside down — rotated automatically. Please check every row.');
      retry.seconds = Math.round((first.seconds + retry.seconds) * 100) / 100;
      retry.orientation_degrees = degrees;
      return retry;
    }
  }
  return first;
}

// Shared scan core: desktop drag-drop and QR phone capture both end
// here. files: [{name, mime, buffer}]. Throws {status, message}.
async function scanFiles(files, supplierId, onProgress = null) {
    const progress = (stage, page = 0, pages = 0) => { try { if (onProgress) onProgress({ stage, page, pages }); } catch (_) {} };
    if (!files.length) {
      throw Object.assign(new Error('Send at least one invoice photo or PDF.'), { status: 422 });
    }
    if (files.length > 60) {
      throw Object.assign(new Error('Maximum 60 pages per scan.'), { status: 422 });
    }
    const t0 = Date.now();
    const imageBuffers = [];
    const scanWarnings = [];
    let pdfParsed = null;
    for (const file of files) {
      const buffer = file.buffer;
      if (!buffer || !buffer.length) {
        throw Object.assign(new Error(`File "${file.name || '?'}" has no data.`), { status: 422 });
      }
      if (buffer.length > 15 * 1024 * 1024) {
        throw Object.assign(new Error(`File "${file.name || '?'}" is larger than 15MB.`), { status: 422 });
      }
      const isPdf = /pdf/i.test(String(file.mime || '')) ||
        /\.pdf$/i.test(String(file.name || '')) ||
        buffer.subarray(0, 5).toString('latin1') === '%PDF-';
      if (isPdf) {
        const text = ocrEngine.extractPdfText(buffer);
        if (text && text.replace(/\s/g, '').length >= 50) {
          pdfParsed = pdfTextToParsed(text);
          continue;
        }
        let extracted;
        try {
          extracted = await ocrEngine.extractPdfImages(buffer, { maxImages: 60 });
        } catch (e) {
          if (e && e.status === 422) throw e;
          throw e;
        }
        for (const image of extracted.images) imageBuffers.push(image.buffer);
        scanWarnings.push(
          `Scanned PDF: OCR read ${extracted.images.length} page image(s) — check every row`);
        if (extracted.truncated) {
          scanWarnings.push('PDF has more than 60 page images — only the first 60 were read');
        }
        if (extracted.unsupported.length) {
          scanWarnings.push(
            `Some PDF images (${extracted.unsupported.join(', ')}) could not be read`);
        }
        continue;
      }
      imageBuffers.push(buffer);
    }
    // Sequential pages: each OCR already uses every CPU thread, so
    // parallel pages only thrash and slow each other down.
    const ocrResults = [];
    for (let i = 0; i < imageBuffers.length; i++) {
      progress('Reading invoice', i + 1, imageBuffers.length);
      ocrResults.push(await ocrPageWithOrientation(imageBuffers[i], scanWarnings,
        () => progress('Photo looks sideways — trying another way', i + 1, imageBuffers.length)));
      if (imageBuffers.length > 6) imageBuffers[i] = null; // free photo, keep lines; <=6 kept for enlarged second read
    }
    progress('Checking rows and matching products', imageBuffers.length, imageBuffers.length);
    const pages = ocrResults.map((r) => r.lines);
    const pageTimings = ocrResults.map((r) => ({
      seconds: r.seconds, detMax: r.detMax, timing: r.timing,
      orientation_degrees: r.orientation_degrees || 0,
    }));
    const parsed = pdfParsed && !pages.length
      ? pdfParsed
      : parseInvoicePages(pages);
    // Rigorous second pass (Malik 2026-12-29: his Premier invoice was
    // 2 pages and this used to run single-photo only): flagged
    // batch/expiry/qty/price rows get an enlarged table-crop re-read
    // per page; only those fields merge, matched by batch or name,
    // arithmetic must agree, and every merge is flagged.
    if (!pdfParsed && imageBuffers.length >= 1 && imageBuffers.length <= 6 &&
        parsed.rows.length &&
        parsed.rows.some((r) => !(r.qty > 0) || !(r.tp > 0) ||
          (r.flags || []).some((f) =>
            /batch missing|expiry missing|expiry year repaired|qty repaired|qty derived|qty is 0|qty missing|tp missing|price was in qty|amount mismatch/.test(f)))) {
      let merged = 0;
      for (let pageIdx = 0; pageIdx < imageBuffers.length; pageIdx++) {
        if (!imageBuffers[pageIdx]) continue;
        try {
          const crop = await ocrEngine.cropTableRegion(imageBuffers[pageIdx], pages[pageIdx]);
          if (!crop) continue;
          const second = parseInvoicePages([(await ocrEngine.ocrImage(crop)).lines]);
          const norm = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
          for (const row of parsed.rows) {
            const cand = second.rows.find((r) => row.batch && r.batch === row.batch) ||
              second.rows.find((r) => norm(r.invoice_name) &&
                (norm(r.invoice_name) === norm(row.invoice_name) ||
                  norm(r.invoice_name).startsWith(norm(row.invoice_name).slice(0, 12)) ||
                  norm(row.invoice_name).startsWith(norm(r.invoice_name).slice(0, 12))));
            if (!cand) continue;
            const flagged = (re) => (row.flags || []).some((f) => re.test(f));
            if (cand.batch && (!row.batch || flagged(/batch missing/))) {
              if (row.batch !== cand.batch) { row.batch = cand.batch; merged++; }
              row.flags = row.flags.filter((f) => !/batch missing/.test(f));
            }
            if (cand.expiry && (!row.expiry || flagged(/expiry missing|expiry year repaired/))) {
              if (row.expiry !== cand.expiry) {
                row.flags.push(`expiry confirmed by enlarged second read (${row.expiry || 'missing'} -> ${cand.expiry}) — check invoice`);
                row.expiry = cand.expiry; merged++;
              }
              row.flags = row.flags.filter((f) => !/expiry missing|expiry year repaired/.test(f));
            }
            const qtyBad = !(row.qty > 0) || flagged(/qty repaired|qty derived|qty is 0|qty missing|price was in qty/);
            const tpBad = !(row.tp > 0) || flagged(/tp missing|price was in qty/);
            if ((qtyBad || tpBad) && cand.qty > 0 && cand.tp > 0 &&
                (row.amount == null ||
                  Math.abs(cand.qty * cand.tp - row.amount) <= Math.max(1.5, row.amount * 0.02))) {
              if (cand.qty !== row.qty || cand.tp !== row.tp) {
                row.flags.push(`qty/price confirmed by enlarged second read (qty ${row.qty} -> ${cand.qty}, TP ${row.tp} -> ${cand.tp}) — check invoice`);
                row.qty = cand.qty; row.tp = cand.tp; merged++;
              }
              row.flags = row.flags.filter((f) => !/qty is 0|qty missing|tp missing/.test(f));
            }
          }
        } catch (_) { /* second pass is best-effort; first parse stands */ }
      }
      if (merged) {
        parsed.warnings.push(
          'Enlarged second read checked batch/expiry/quantity/price — please check flagged rows.');
      }
    }
    if (pdfParsed && pages.length) {
      parsed.warnings.push('PDF page(s) in the same scan were ignored — scan PDF and photos separately');
    }
    parsed.warnings.push(...scanWarnings);
    let out = await review.buildReview(parsed, { supplierId: supplierId || null });
    // Smart OCR help: ONLY when normal rows do not add up to the
    // printed total (or no rows), the user turned it on, the model
    // is downloaded, and RAM gate passes. Candidate amounts only —
    // the total solver re-decides; process is killed after the job.
    try {
      const s = await ocrSettings();
      if (s.smart && imageBuffers.length === 1 && imageBuffers[0] &&
          smartOcr.needsSmartHelp(out) && smartOcr.modelPresent() &&
          smartOcr.sidecarExe() && smartOcr.ramGate().ok) {
        progress('Smart OCR help is checking this difficult invoice', 1, 1);
        // Table crop, not full page: benchmark 2026-12-25 full-page
        // MiniCPM missed Hafiz specials (552s VM); crop read them exact.
        let smartImage = imageBuffers[0];
        try {
          const crop = await ocrEngine.cropTableRegion(imageBuffers[0], pages[0]);
          if (crop) smartImage = crop;
        } catch (_) { /* full page fallback */ }
        const text = await smartOcr.runSmartRead(smartImage);
        const attached = smartOcr.attachCandidates(
          parsed.rows, smartOcr.parseSmartCandidates(text));
        if (attached > 0) {
          parsed.warnings.push(
            'Smart OCR help read extra amounts on this invoice — ' +
            'picked only where the printed total matches. Please check every row.');
          out = await review.buildReview(parsed, { supplierId: supplierId || null });
        } else {
          out.warnings = [...(out.warnings || []),
            'Smart OCR help could not add anything — please check the rows manually.'];
        }
        out.smart_ocr_used = true;
      }
    } catch (e) {
      out.warnings = [...(out.warnings || []),
        `Smart OCR help skipped: ${e.message}`];
    }
    out.format = parsed.format;
    if (parsed.separate_invoices) out.separate_invoices = parsed.separate_invoices;
    out.page_timings = pageTimings;
    out.seconds = Math.round((Date.now() - t0) / 10) / 100;
    return out;
}

// POST /api/purchase-ocr/scan {files:[{name,mime,dataBase64}], supplier_id?}
router.post('/scan', async (req, res, next) => {
  try {
    const raw = Array.isArray(req.body && req.body.files) ? req.body.files : [];
    const files = raw.map((file) => ({
      name: (file && file.name) || '?',
      mime: (file && file.mime) || '',
      buffer: Buffer.from(
        String((file && file.dataBase64) || '').replace(/^data:[^;]+;base64,/, ''), 'base64'),
    }));
    const out = await scanFiles(files,
      req.body.supplier_id ? Number(req.body.supplier_id) : null);
    return res.json(serialize(out));
  } catch (e) {
    if (e && e.status === 422) return res.status(422).json({ message: e.message });
    if (e && /models missing|not installed/.test(e.message || '')) {
      return res.status(503).json({ message: e.message });
    }
    return next(e);
  }
});


// ---- Async multi-page scan jobs (desktop) ----
// A 30-50 page invoice cannot ride one JSON request (50MB body cap,
// base64 bloat, no progress, HTTP timeout risk). Pages upload one by
// one as raw binary, OCR runs in background with progress, desktop
// polls. In-memory only, owner-only, dies after result is collected
// or 30 minutes. Same scanFiles core as phone capture.
const scanJobs = new Map();
function sweepScanJobs(now = Date.now()) {
  for (const [id, j] of scanJobs) {
    if (j.status === 'ocr') continue; // never expire mid-read
    if (now > j.expiresAt) scanJobs.delete(id);
  }
}
router.post('/scan-jobs', (req, res) => {
  sweepScanJobs();
  const id = require('crypto').randomUUID();
  scanJobs.set(id, {
    id, userId: req.user && req.user.id, status: 'receiving',
    files: [], totalBytes: 0, progress: null, result: null, error: null,
    supplierId: req.body && req.body.supplier_id ? Number(req.body.supplier_id) : null,
    expiresAt: Date.now() + 30 * 60 * 1000,
  });
  return res.json({ id, max_pages: 60 });
});
function ownScanJob(req, res) {
  sweepScanJobs();
  const job = scanJobs.get(req.params.id);
  if (!job || (job.userId && req.user && job.userId !== req.user.id)) {
    res.status(404).json({ message: 'Scan session ended. Please scan again.' });
    return null;
  }
  return job;
}
router.post('/scan-jobs/:id/pages',
  express.raw({ type: () => true, limit: '16mb' }),
  (req, res) => {
    const job = ownScanJob(req, res); if (!job) return;
    if (job.status !== 'receiving') {
      return res.status(409).json({ message: 'This scan has already started.' });
    }
    const buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!buffer.length) return res.status(422).json({ message: 'Page has no data.' });
    if (job.files.length >= 60) {
      return res.status(422).json({ message: 'Maximum 60 pages per scan.' });
    }
    if (job.totalBytes + buffer.length > 200 * 1024 * 1024) {
      return res.status(422).json({ message: 'Pages are too large together (200MB limit).' });
    }
    job.files.push({
      name: String(req.query.name || `page-${job.files.length + 1}.jpg`),
      mime: String(req.query.mime || ''), buffer,
    });
    job.totalBytes += buffer.length;
    job.expiresAt = Date.now() + 30 * 60 * 1000;
    return res.json({ pages_received: job.files.length });
  });
router.post('/scan-jobs/:id/start', (req, res) => {
  const job = ownScanJob(req, res); if (!job) return;
  if (job.status === 'ocr' || job.status === 'done') return res.json({ ok: true });
  if (!job.files.length) return res.status(422).json({ message: 'Send at least one page first.' });
  job.status = 'ocr';
  job.progress = { stage: 'Reading invoice', page: 0, pages: job.files.length };
  const files = job.files; job.files = [];
  scanFiles(files, job.supplierId, (progress) => { job.progress = progress; })
    .then((out) => {
      job.status = 'done'; job.result = serialize(out);
      job.expiresAt = Date.now() + 30 * 60 * 1000;
    })
    .catch((e) => {
      job.status = 'error';
      job.error = (e && e.message) || 'Scan failed. Please try clearer photos.';
      job.expiresAt = Date.now() + 30 * 60 * 1000;
    });
  return res.json({ ok: true, pages: files.length });
});
router.get('/scan-jobs/:id', (req, res) => {
  const job = ownScanJob(req, res); if (!job) return;
  return res.json({
    status: job.status, progress: job.progress,
    pages_received: job.files.length, error: job.error,
    result: job.status === 'done' ? job.result : null,
  });
});
router.delete('/scan-jobs/:id', (req, res) => {
  scanJobs.delete(req.params.id);
  return res.json({ ok: true });
});

// POST /api/purchase-ocr/alias {supplier_id, invoice_name, product_id}
router.post('/alias', async (req, res, next) => {
  try {
    const supplierId = Number(req.body && req.body.supplier_id);
    const productId = Number(req.body && req.body.product_id);
    const invoiceName = String((req.body && req.body.invoice_name) || '').trim();
    if (!supplierId || !productId || !invoiceName) {
      return res.status(422).json({ message: 'supplier_id, invoice_name and product_id are required.' });
    }
    const saved = await review.saveAlias(supplierId, invoiceName, productId);
    return res.json(serialize({ saved: true, alias: saved }));
  } catch (e) {
    if (e && e.status === 422) return res.status(422).json({ message: e.message });
    return next(e);
  }
});

// POST /api/purchase-ocr/learn {supplier_id, supplier_name_printed,
// format, invoice, rows:[{status, preselected, remember, scanned,
// corrected}]} — human confirmed the review (Apply). Saves supplier
// layout template + field corrections + confirmed product aliases.
// Never posts an invoice, never creates a product.
router.post('/learn', async (req, res, next) => {
  try {
    const supplierId = Number(req.body && req.body.supplier_id);
    if (!supplierId) return res.status(422).json({ message: 'supplier_id is required.' });
    const learned = await review.learnFromReview({
      supplier_id: supplierId,
      supplier_name_printed: (req.body && req.body.supplier_name_printed) || null,
      format: (req.body && req.body.format) || 'unknown',
      invoice: (req.body && req.body.invoice) || {},
      rows: Array.isArray(req.body && req.body.rows) ? req.body.rows : [],
    });
    return res.json(serialize({ learned: true, ...learned }));
  } catch (e) {
    if (e && e.status === 422) return res.status(422).json({ message: e.message });
    return next(e);
  }
});

// POST /api/purchase-ocr/prefill {supplier_id, invoice, rows}
router.post('/prefill', async (req, res, next) => {
  try {
    const supplierId = Number(req.body && req.body.supplier_id);
    const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
    if (!supplierId) return res.status(422).json({ message: 'supplier_id is required.' });
    if (!rows.length) return res.status(422).json({ message: 'No rows to prefill.' });
    const initialData = await review.buildPrefill({
      supplier_id: supplierId,
      invoice: (req.body && req.body.invoice) || {},
      rows,
      purchase_order_id: req.body && req.body.purchase_order_id
        ? Number(req.body.purchase_order_id) : null,
    });
    return res.json(serialize(initialData));
  } catch (e) {
    if (e && e.status === 422) return res.status(422).json({ message: e.message });
    return next(e);
  }
});

// The HTTPS capture listener serves ONLY the phone routes below —
// never the whole app, never the desktop OCR endpoints. Everything
// else 404s before it can reach a handler.
const capturePhoneApp = express();
capturePhoneApp.use((req, res, next) => {
  if (/^\/api\/purchase-ocr\/(capture\/|capture-setup$|capture-ca\.(crt|mobileconfig)$)/
    .test(req.path)
    || /^\/api\/document-capture\//.test(req.path)
    || /^\/api\/phone-upload\//.test(req.path)) {
    return next();
  }
  return res.status(404).json({ message: 'Not found.' });
});
// JSON bodies: the phone page posts JSON (pair code, upload start/
// finish). This listener is a separate Express app from the main
// server, so it needs its own parser — without it req.body is
// undefined on 3444 and pairing always failed 410 "connection has
// ended" with no pending request on the desktop (Malik's iPhone,
// 2026-12-29). Raw photo routes keep their own express.raw parsers;
// express.json skips non-JSON content types.
capturePhoneApp.use(express.json({ limit: '1mb' }));
capturePhoneApp.use((err, req, res, next) => {
  if (err && (err.type === 'entity.parse.failed' || err.status === 400)) {
    return res.status(400).json({ message: 'The computer could not read that. Please try again.' });
  }
  return next(err);
});
capturePhoneApp.use('/api/purchase-ocr', router);
// Customer licence/NTN document phone capture (Distribution Module
// 1): token-gated phone routes only pass the whitelist above; its
// desktop session routes stay unreachable on this listener. It is
// NOT gated by purchase_ocr_enabled — that gate lives in this
// router only, so document capture works with OCR off.
capturePhoneApp.use('/api', require('./documentCapture'));
// Phone Upload hub phone page + upload-only device-token routes.
// Desktop hub routes also pass this whitelist path prefix, but they
// carry login + Admin/Manager checks, so the listener still never
// serves the app to an unauthenticated phone.
capturePhoneApp.use('/api/phone-upload', require('./phoneUpload'));

module.exports = router;
module.exports.capturePhoneApp = capturePhoneApp;
// Shared OCR core for the Phone Upload inbox approve step.
module.exports.scanFiles = scanFiles;
