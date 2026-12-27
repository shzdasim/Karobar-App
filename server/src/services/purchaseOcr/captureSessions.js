'use strict';
// QR phone capture sessions (purchase-invoice OCR + customer
// document upload, Distribution Module 1). One session store, two
// targets: the default invoice target (multi-page, OCR finish) and
// a customer-document target {type:'customer-document', customerId,
// slot} (single file, document limits, stored on finish — see
// routes/documentCapture.js). Security is identical for both.
// Desktop (logged in) creates a short-lived session -> QR encodes
// https://<LAN-IP>:<capture-port>/api/purchase-ocr/capture/<token>
// (document target: /api/document-capture/<token>)
// (HTTPS because iPhone Safari HTTPS-Only refuses plain HTTP LAN
// URLs; see services/purchaseOcr/captureHttps.js) -> phone browser
// (no app, no login) opens it, desktop approves the phone (6-digit
// code match), phone uploads invoice photos taken with the native
// camera (<input capture="environment">), desktop polls and
// receives the OCR review result. Sessions live in memory only: token is
// 128-bit random, stored hashed, expires in 5 minutes, one approved
// phone, upload-only, dies on finish/cancel/expiry. Nothing is
// saved or posted; OCR output still goes through human review.
const crypto = require('crypto');
const os = require('os');

const SESSION_TTL_MS = 5 * 60 * 1000; // join/upload window, extended by activity
const RESULT_RETENTION_MS = 30 * 60 * 1000; // done/error kept for desktop+phone poll
const MAX_PAGES = 60; // 30-50 page supplier invoices must fit (2026-12-24)
const MAX_PAGE_BYTES = 15 * 1024 * 1024;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024;

const sessions = new Map(); // id -> session
const byTokenHash = new Map(); // sha256(token) -> id

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

function lanAddresses(interfaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(interfaces || {})) {
    for (const addr of list || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const ip = addr.address;
      let rank = null;
      if (/^192\.168\./.test(ip)) rank = 0;
      else if (/^10\./.test(ip)) rank = 1;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) rank = 2;
      else if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) rank = 3; // CGNAT/Tailscale
      if (rank === null) continue; // private LAN only, never public IP in QR
      out.push({ name, ip, rank });
    }
  }
  return out.sort((a, b) => a.rank - b.rank || a.ip.localeCompare(b.ip));
}

function pickLanIp(interfaces) {
  const override = process.env.KAROBAR_CAPTURE_HOST;
  if (override) return override;
  const list = lanAddresses(interfaces);
  return list.length ? list[0].ip : null;
}

function createSession({
  userId = null, supplierId = null, port = 3444, scheme = 'https', now = Date.now(),
  target = null, capturePath = '/api/purchase-ocr/capture',
  maxPages = MAX_PAGES, maxPageBytes = MAX_PAGE_BYTES, allowedMimes = null,
} = {}) {
  sweep(now);
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(16).toString('hex'); // 128-bit
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const session = {
    id,
    tokenHash: hashToken(token),
    code,
    userId,
    supplierId,
    target, // null = invoice OCR; {type:'customer-document',customerId,slot}
    maxPages,
    maxPageBytes,
    allowedMimes, // null = any sniffed type (invoice); document = jpg/png/pdf
    status: 'waiting', // waiting|phone_connected|approved|receiving|ocr|saving|done|error|cancelled|expired
    pages: [], // {name,mime,buffer,sha256}
    totalBytes: 0,
    phoneKey: null, // cookie value of the one approved/pending phone
    result: null,
    error: null,
    progress: null, // {stage,page,pages} while OCR runs
    ocrStartedAt: null,
    finishedAt: null,
    pagesTotal: 0,
    createdAt: now,
    expiresAt: now + SESSION_TTL_MS,
  };
  sessions.set(id, session);
  byTokenHash.set(session.tokenHash, id);
  const host = pickLanIp();
  const url = host ? `${scheme}://${host}:${port}${capturePath}/${token}` : null;
  return { session, token, url, host, addresses: lanAddresses() };
}

function sweep(now = Date.now()) {
  for (const s of sessions.values()) {
    // Once the phone presses Send, OCR owns the session: it must
    // NEVER expire mid-read (2026-12-24: 2 photos, ~5 min OCR,
    // desktop said "Phone capture ended" while phone said Done).
    // The 5-minute window only limits joining/uploading.
    if (s.status === 'ocr' || s.status === 'saving') continue;
    if (['done', 'error'].includes(s.status)) {
      if (now > (s.finishedAt || s.expiresAt) + RESULT_RETENTION_MS) {
        sessions.delete(s.id);
        byTokenHash.delete(s.tokenHash);
      }
      continue;
    }
    if (now > s.expiresAt && s.status !== 'cancelled') {
      s.status = 'expired';
      s.pages = [];
      byTokenHash.delete(s.tokenHash);
    }
    if (now > s.expiresAt + SESSION_TTL_MS) {
      sessions.delete(s.id);
      byTokenHash.delete(s.tokenHash);
    }
  }
}

// Any real activity (phone joins, approval, each uploaded page)
// restarts the join/upload window, so a slow photo session is not
// cut off at 5 minutes from QR creation.
function touch(session, now = Date.now()) {
  if (session && !['ocr', 'saving', 'done', 'error', 'expired', 'cancelled'].includes(session.status)) {
    session.expiresAt = Math.max(session.expiresAt, now + SESSION_TTL_MS);
  }
}

function beginOcr(session, now = Date.now()) {
  session.status = 'ocr';
  session.ocrStartedAt = now;
  session.pagesTotal = session.pages.length;
  session.progress = { stage: 'Reading invoice', page: 0, pages: session.pagesTotal };
  session.error = null;
}

function finishOcr(session, { result = null, error = null } = {}, now = Date.now()) {
  finishSession(session, { result, error }, now);
}

// Document target: storing the file owns the session like OCR does —
// it must never expire mid-save.
function beginSaving(session) {
  session.status = 'saving';
  session.error = null;
}

// Terminal state. killToken (document target) removes the token the
// moment the document is stored/failed: the QR is strictly one-time,
// a reused token gets 410. Desktop still polls by session id. The
// invoice target keeps its token for the phone result poll.
function finishSession(session, { result = null, error = null, killToken = false } = {}, now = Date.now()) {
  session.result = result;
  session.error = error;
  session.status = error ? 'error' : 'done';
  session.finishedAt = now;
  session.progress = null;
  session.pages = [];
  session.totalBytes = 0;
  if (killToken) byTokenHash.delete(session.tokenHash);
}

// Document retake before Send: drop the held file so the new photo
// replaces it (still one file, still the approved phone only).
function clearPages(session) {
  session.pages = [];
  session.totalBytes = 0;
  if (session.status === 'receiving') session.status = 'approved';
}

function getById(id, now = Date.now()) {
  sweep(now);
  return sessions.get(id) || null;
}

function getByToken(token, now = Date.now()) {
  sweep(now);
  const id = byTokenHash.get(hashToken(token || ''));
  return id ? sessions.get(id) || null : null;
}

function publicStatus(session) {
  if (!session) return null;
  return {
    id: session.id,
    code: session.code,
    status: session.status,
    pages_received: session.pages.length,
    pages_total: session.pagesTotal || session.pages.length,
    progress: session.progress,
    target: session.target || null,
    ocr_started_at: session.ocrStartedAt ? new Date(session.ocrStartedAt).toISOString() : null,
    expires_at: new Date(session.expiresAt).toISOString(),
    error: session.error,
    result: session.status === 'done' ? session.result : null,
  };
}

// Phone opened the QR page. First phone wins the pending slot; a
// second phone with the same QR is refused until expiry/cancel.
function phoneConnect(session, phoneKey) {
  if (!session || session.status === 'expired' || session.status === 'cancelled') {
    return { ok: false, status: 410, message: 'This QR code has expired. Ask the computer to show a new one.' };
  }
  if (session.phoneKey && session.phoneKey !== phoneKey) {
    return { ok: false, status: 409, message: 'Another phone is already connected to this QR code.' };
  }
  session.phoneKey = phoneKey;
  if (session.status === 'waiting') session.status = 'phone_connected';
  touch(session);
  return { ok: true, approved: ['approved', 'receiving'].includes(session.status), code: session.code };
}

function approve(session) {
  if (!session) return { ok: false, status: 404, message: 'Capture session not found.' };
  if (session.status !== 'phone_connected') {
    return { ok: false, status: 409, message: 'No phone is waiting for approval.' };
  }
  session.status = 'approved';
  touch(session);
  return { ok: true };
}

function cancel(session) {
  if (!session) return { ok: false, status: 404, message: 'Capture session not found.' };
  session.status = 'cancelled';
  session.pages = [];
  byTokenHash.delete(session.tokenHash);
  return { ok: true };
}

function sniffType(buffer) {
  if (!buffer || buffer.length < 4) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
      buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

function addPage(session, phoneKey, { name = 'invoice-photo.jpg', buffer } = {}) {
  if (!session || ['expired', 'cancelled', 'done', 'error', 'ocr', 'saving'].includes(session.status)) {
    return { ok: false, status: 410, message: 'This QR code is no longer accepting photos.' };
  }
  if (session.phoneKey !== phoneKey) {
    return { ok: false, status: 403, message: 'This phone is not the connected phone.' };
  }
  if (!['approved', 'receiving'].includes(session.status)) {
    return { ok: false, status: 403, message: 'Waiting for approval on the computer.' };
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    return { ok: false, status: 422, message: 'Photo is empty. Please take it again.' };
  }
  const maxPageBytes = session.maxPageBytes || MAX_PAGE_BYTES;
  if (buffer.length > maxPageBytes) {
    return { ok: false, status: 422,
      message: `Photo is larger than ${Math.round(maxPageBytes / (1024 * 1024))}MB.` };
  }
  const maxPages = session.maxPages || MAX_PAGES;
  if (session.pages.length >= maxPages) {
    return { ok: false, status: 422,
      message: maxPages === 1 ? 'Only one document photo is accepted.'
        : `Maximum ${maxPages} pages per invoice.` };
  }
  if (session.totalBytes + buffer.length > MAX_TOTAL_BYTES) {
    return { ok: false, status: 422, message: 'Photos are too large together. Send fewer pages.' };
  }
  const mime = sniffType(buffer);
  if (!mime) {
    const brand = buffer.length >= 12 ? buffer.subarray(8, 12).toString('latin1') : '';
    if (buffer.subarray(4, 8).toString('latin1') === 'ftyp' &&
        /^(heic|heix|hevc|mif1|mif2|msf1|heim|heis|hevm|hevs)$/.test(brand)) {
      return { ok: false, status: 422, message: 'This is an iPhone HEIC photo and could not be converted. Please choose the photo again, or set iPhone Camera format to Most Compatible.' };
    }
    return { ok: false, status: 422, message: 'Only JPG/PNG photos or PDF are accepted.' };
  }
  if (session.allowedMimes && !session.allowedMimes.includes(mime)) {
    return { ok: false, status: 422, message: 'Only JPG/PNG photos or PDF are accepted.' };
  }
  const safeName = String(name).replace(/[^\w.\- ]+/g, '_').slice(0, 80) || 'invoice-photo.jpg';
  session.pages.push({
    name: safeName,
    mime,
    buffer,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  });
  session.totalBytes += buffer.length;
  session.status = 'receiving';
  touch(session);
  return { ok: true, pages_received: session.pages.length };
}

module.exports = {
  SESSION_TTL_MS, MAX_PAGES, MAX_PAGE_BYTES,
  lanAddresses, pickLanIp, createSession, getById, getByToken,
  publicStatus, phoneConnect, approve, cancel, addPage, sniffType,
  touch, beginOcr, finishOcr, beginSaving, finishSession, clearPages, RESULT_RETENTION_MS,
  _sessions: sessions,
};

// Retrigger release build (runner infra).
