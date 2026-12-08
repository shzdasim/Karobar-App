// WhatsApp CRM Phase 1 routes — minimal store + read path + minimal inbox
// (conversations list + thread read + reply via /send). No AI, no
// assignment, no labels — those are Phase 2 and not approved.
//
// Mounted at /api/whatsapp BEFORE the /api-wide auth routers in index.js
// (same pattern as /api/booker): the sidecar events endpoint below carries
// its OWN authentication (the per-boot sidecar key, constant-time compare)
// and must never reach the web authMiddleware, which would 401 it — the
// sidecar holds no user bearer token. The web routes in this file DO use
// authMiddleware + whatsapp.view / whatsapp.manage, applied after the
// events route.
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../db');
const { authMiddleware, requirePerm } = require('../auth');
const { paginate, pageParams, validationError, serialize } = require('../helpers');
const whatsappAgent = require('../services/whatsappAgent');

const router = express.Router();

// Media MIME allow-list — mirrors scripts/whatsapp-agent-lib.mjs
// (ALLOWED_MEDIA_MIME). The CJS server cannot import the ESM lib on Node 20;
// keep the two lists in sync.
const ALLOWED_MEDIA_MIME = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'video/mp4',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'application/pdf',
]);
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
const MESSAGE_TYPES = new Set([
  'text', 'image', 'video', 'audio', 'document', 'sticker', 'contact',
  'location', 'liveLocation', 'reaction', 'pollCreation', 'pollUpdate', 'other',
]);
// ---------------------------------------------------------------------------
// Sidecar events — sidecar-key auth ONLY (no web authMiddleware here).
// ---------------------------------------------------------------------------
function isSidecarKey(req) {
  const key = whatsappAgent.getAgentApiKey();
  if (!key) return false;
  const candidate = String(req.headers['x-api-key'] || '').trim();
  if (!candidate) return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(key);
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function validateEvent(body) {
  const errors = {};
  if (!body || typeof body !== 'object') return { errors: { body: ['Event payload must be a JSON object.'] } };
  const str = (v) => (typeof v === 'string' ? v : '');
  const eventType = str(body.event_type);
  if (!['message', 'receipt'].includes(eventType)) errors.event_type = ['event_type must be "message" or "receipt".'];
  const providerMessageId = str(body.provider_message_id);
  if (!providerMessageId || providerMessageId.length > 128) errors.provider_message_id = ['provider_message_id is required (max 128 chars).'];
  const remoteJid = str(body.remote_jid);
  if (!remoteJid || remoteJid.length > 128) errors.remote_jid = ['remote_jid is required (max 128 chars).'];
  const phone = str(body.phone);
  if (phone && !/^\d{1,32}$/.test(phone)) errors.phone = ['phone must be digits only (max 32).'];
  const accountPhone = str(body.account_phone);
  if (accountPhone && !/^\d{1,32}$/.test(accountPhone)) errors.account_phone = ['account_phone must be digits only (max 32).'];
  const ts = Number(body.message_timestamp);
  if (body.message_timestamp !== undefined && body.message_timestamp !== null && (!Number.isFinite(ts) || ts < 0)) {
    errors.message_timestamp = ['message_timestamp must be a unix timestamp.'];
  }
  if (eventType === 'message') {
    const messageType = str(body.message_type) || 'text';
    if (!MESSAGE_TYPES.has(messageType)) errors.message_type = ['Unknown message_type.'];
    if (body.body !== undefined && body.body !== null && typeof body.body !== 'string') errors.body = ['body must be a string.'];
    if (body.media_path !== undefined && body.media_path !== null) {
      // Relative path only, inside the sidecar media dir — never absolute,
      // never `..`. The file itself is served only via /media/:id below.
      if (!/^media\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9._-]+\.[A-Za-z0-9]+$/.test(str(body.media_path))) {
        errors.media_path = ['media_path must be a media/<yyyy-mm-dd>/<file> relative path.'];
      }
    }
    if (body.media_mime !== undefined && body.media_mime !== null && !ALLOWED_MEDIA_MIME.has(str(body.media_mime))) {
      errors.media_mime = ['media_mime is not in the allow-list.'];
    }
    if (body.media_size !== undefined && body.media_size !== null) {
      const size = Number(body.media_size);
      if (!Number.isInteger(size) || size < 0 || size > MAX_MEDIA_BYTES) errors.media_size = ['media_size is out of range.'];
    }
  }
  if (eventType === 'receipt') {
    // 'failed' is a real receipt state: the sidecar forwards it when the
    // server rejects a send (WAMessageStatus.ERROR) — without it, a message
    // sent to a bad JID would sit at a false ✓ sent forever.
    if (!['sent', 'delivered', 'read', 'failed'].includes(str(body.status))) errors.status = ['Receipt status must be sent, delivered, read or failed.'];
    if (body.error !== undefined && body.error !== null && (typeof body.error !== 'string' || body.error.length > 500)) errors.error = ['error must be a string (max 500 chars).'];
  }
  if (Object.keys(errors).length) return { errors };
  return {
    data: {
      eventType,
      providerMessageId,
      remoteJid,
      phone,
      accountPhone: accountPhone || null,
      messageTimestamp: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : Math.floor(Date.now() / 1000),
      direction: 'inbound',
      messageType: str(body.message_type) || 'text',
      body: typeof body.body === 'string' ? body.body.slice(0, 65535) : null,
      pushName: typeof body.push_name === 'string' ? body.push_name.slice(0, 255) : null,
      mediaPath: typeof body.media_path === 'string' ? body.media_path : null,
      mediaMime: typeof body.media_mime === 'string' ? body.media_mime : null,
      mediaSize: body.media_size === undefined || body.media_size === null ? null : Number(body.media_size),
      status: str(body.status) || 'received',
      error: typeof body.error === 'string' ? body.error.slice(0, 500) : null,
    },
  };
}

router.post('/agent/events', async (req, res, next) => {
  try {
    if (!isSidecarKey(req)) {
      return res.status(401).json({ ok: false, message: 'Unauthorized: invalid sidecar key.' });
    }
    const { errors, data } = validateEvent(req.body);
    if (errors) return validationError(res, errors);

    if (data.eventType === 'receipt') {
      // Forward-only status progression; unknown provider ids update 0 rows.
      // A server rejection ('failed') can only overturn a message that was
      // relay-accepted ('sent') or still sitting at 'received'.
      const allowedPrev = data.status === 'read'
        ? ['received', 'sent', 'delivered']
        : data.status === 'delivered' ? ['received', 'sent']
        : data.status === 'failed' ? ['received', 'sent']
        : ['received'];
      const [upd] = await pool.query(
        `UPDATE whatsapp_messages SET status = ?, error = ?, updated_at = CURRENT_TIMESTAMP WHERE provider_message_id = ? AND status IN (${allowedPrev.map(() => '?').join(', ')})`,
        [data.status, data.status === 'failed' ? data.error : null, data.providerMessageId, ...allowedPrev],
      );
      return res.json({ ok: true, stored: true, updated: upd?.affectedRows || 0 });
    }

    // Message event: record the account + contact (idempotent), then the
    // message itself. A duplicate provider_message_id (at-least-once
    // redelivery, history sync) returns 200 with duplicate:true — exactly
    // one row is ever stored.
    if (data.accountPhone) {
      await pool.query(
        'INSERT IGNORE INTO whatsapp_accounts (shop_id, phone, display_name, status, connected_at) VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP)',
        [data.accountPhone, data.pushName, 'connected'],
      ).catch(() => {});
    }
    // LID merge: when the sender is LID-addressed (remote_jid `<lid>@lid`)
    // and the sidecar resolved the real phone (from remoteJidAlt), re-key
    // any earlier rows stored under the bare LID digits (the old sidecar
    // stored the LID as the phone) to the true phone, and drop the LID
    // contact — so the thread unifies under the real number instead of
    // living as a phantom "+28..." conversation. Nothing to merge when the
    // phone IS the LID digits (no alt was available) or the phone is empty.
    if (data.phone && data.remoteJid.endsWith('@lid')) {
      const lidDigits = data.remoteJid.split('@')[0].replace(/\D/g, '');
      if (lidDigits && lidDigits !== data.phone) {
        await pool.query('UPDATE whatsapp_messages SET phone = ? WHERE phone = ?', [data.phone, lidDigits]).catch(() => {});
        await pool.query('DELETE FROM whatsapp_contacts WHERE phone = ?', [lidDigits]).catch(() => {});
      }
    }
    if (data.phone) {
      await pool.query(
        'INSERT IGNORE INTO whatsapp_contacts (shop_id, phone, display_name) VALUES (1, ?, ?)',
        [data.phone, data.pushName],
      ).catch(() => {});
    }
    try {
      const [result] = await pool.query(
        'INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, message_timestamp, status) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          data.providerMessageId, data.remoteJid, data.phone, data.direction,
          data.messageType, data.body, data.mediaPath, data.mediaMime,
          data.mediaSize, data.messageTimestamp, 'received',
        ],
      );
      return res.json({ ok: true, stored: true, duplicate: false, id: result?.insertId || null });
    } catch (err) {
      if (err?.errno === 1062) {
        // UNIQUE provider_message_id — duplicate delivery, not an error.
        return res.json({ ok: true, stored: false, duplicate: true });
      }
      throw err;
    }
  } catch (e) {
    next(e);
  }
});

// ---------------------------------------------------------------------------
// Web routes — normal bearer auth + whatsapp.* permissions.
// ---------------------------------------------------------------------------
router.use(authMiddleware);

router.get('/status', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const agent = await whatsappAgent.getStatus();
    let counts = { messages: 0, inbound: 0, outbound: 0, contacts: 0, accounts: 0, last_inbound_at: null };
    try {
      const [rows] = await pool.query(
        "SELECT (SELECT COUNT(*) FROM whatsapp_messages) AS messages, " +
        "(SELECT COUNT(*) FROM whatsapp_messages WHERE direction = 'inbound') AS inbound, " +
        "(SELECT COUNT(*) FROM whatsapp_messages WHERE direction = 'outbound') AS outbound, " +
        "(SELECT COUNT(*) FROM whatsapp_contacts) AS contacts, " +
        "(SELECT COUNT(*) FROM whatsapp_accounts) AS accounts, " +
        "(SELECT MAX(created_at) FROM whatsapp_messages WHERE direction = 'inbound') AS last_inbound_at",
      );
      if (rows?.[0]) counts = { ...counts, ...rows[0] };
    } catch {
      // Unmigrated DB: counts stay zero, agent status still answers.
    }
    res.json({ ok: true, agent, counts });
  } catch (e) {
    next(e);
  }
});

// Minimal inbox: one row per contact that has messages, with the latest
// message + counts. The inbox page groups by phone from this list and reads
// each thread via GET /messages?phone=... — no AI, no assignment, no labels.
router.get('/conversations', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      'SELECT c.phone, c.display_name, ' +
      '(SELECT m.body FROM whatsapp_messages m WHERE m.phone = c.phone ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_body, ' +
      '(SELECT m.message_type FROM whatsapp_messages m WHERE m.phone = c.phone ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_message_type, ' +
      '(SELECT m.direction FROM whatsapp_messages m WHERE m.phone = c.phone ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_direction, ' +
      '(SELECT m.status FROM whatsapp_messages m WHERE m.phone = c.phone ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_status, ' +
      '(SELECT m.message_timestamp FROM whatsapp_messages m WHERE m.phone = c.phone ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_message_timestamp, ' +
      '(SELECT m.id FROM whatsapp_messages m WHERE m.phone = c.phone ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1) AS last_message_id, ' +
      '(SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = c.phone) AS message_count, ' +
      "(SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = c.phone AND m.direction = 'inbound') AS inbound_count " +
      'FROM whatsapp_contacts c ' +
      'WHERE EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.phone = c.phone) ' +
      'ORDER BY last_message_timestamp DESC, c.phone ASC LIMIT 100',
    );
    res.json({ ok: true, data: serialize(rows) });
  } catch (e) {
    next(e);
  }
});

router.post('/send', requirePerm('whatsapp.manage'), async (req, res, next) => {
  try {
    const b = req.body || {};
    const errors = {};
    if (!String(b.phone || '').replace(/\D/g, '')) errors.phone = ['phone is required.'];
    if (!String(b.message || '').trim()) errors.message = ['message is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const result = await whatsappAgent.sendWhatsAppMessage({
      phone: b.phone,
      message: b.message,
      filename: b.filename || null,
      documentBase64: b.document_base64 || b.documentBase64 || null,
    });
    res.json({ ok: result.ok, ...result });
  } catch (e) {
    if (e.status === 422) return res.status(422).json({ ok: false, message: e.message });
    next(e);
  }
});

// Paginated read path — the inbox thread view reads through here
// (GET /messages?phone=<digits>), newest first.
router.get('/messages', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const { perPage, page, offset } = pageParams(req, 25, 100);
    const where = [];
    const params = [];
    if (req.query.phone) {
      where.push('phone = ?');
      params.push(String(req.query.phone).replace(/\D/g, '').slice(0, 32));
    }
    if (req.query.direction && ['inbound', 'outbound'].includes(req.query.direction)) {
      where.push('direction = ?');
      params.push(req.query.direction);
    }
    // Id cursor for reliable fresh-message detection: the notification layer
    // fetches rows with id > the highest id it has already processed. The
    // default ordering is (message_timestamp, id) — a late-arriving message
    // with an old timestamp could fall outside a newest-K window, but an id
    // cursor is exact regardless of timestamps. Invalid values are ignored
    // (lenient, like the other filters) — never a 400.
    if (req.query.after_id !== undefined && req.query.after_id !== null && req.query.after_id !== '') {
      const afterId = Number(req.query.after_id);
      if (Number.isInteger(afterId) && afterId > 0) {
        where.push('id > ?');
        params.push(afterId);
      }
    }
    if (req.query.status) {
      where.push('status = ?');
      params.push(String(req.query.status).slice(0, 32));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [countRows] = await pool.query(`SELECT COUNT(*) AS n FROM whatsapp_messages ${whereSql}`, params);
    const total = Number(countRows?.[0]?.n || 0);
    const [rows] = await pool.query(
      `SELECT id, shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, message_timestamp, status, error, created_at, updated_at FROM whatsapp_messages ${whereSql} ORDER BY message_timestamp DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset],
    );
    res.json(paginate(req, total, serialize(rows), perPage, page));
  } catch (e) {
    next(e);
  }
});

// Serve a stored media file — authed, content-type checked, never a direct
// static path (media lives under the storage dir, not public/).
router.get('/media/:id', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(404).json({ message: 'Not found' });
    const [rows] = await pool.query(
      'SELECT media_path, media_mime, media_size FROM whatsapp_messages WHERE id = ? LIMIT 1',
      [id],
    );
    const row = rows?.[0];
    if (!row || !row.media_path) return res.status(404).json({ message: 'No media for this message' });
    if (!ALLOWED_MEDIA_MIME.has(String(row.media_mime || ''))) {
      return res.status(403).json({ message: 'Stored media type is not servable' });
    }
    const storageDir = whatsappAgent.getAgentStorageDir();
    const mediaRoot = path.resolve(storageDir, 'media');
    const resolved = path.resolve(storageDir, row.media_path);
    if (!resolved.startsWith(mediaRoot + path.sep)) {
      return res.status(403).json({ message: 'Invalid media path' });
    }
    if (!fs.existsSync(resolved)) {
      // The file was retention-swept (or the shop PC was restored without it).
      return res.status(410).json({ message: 'Media file no longer on disk (retention expired or not synced)' });
    }
    res.set('Content-Type', row.media_mime);
    res.set('Content-Length', String(row.media_size || fs.statSync(resolved).size));
    res.set('Content-Disposition', 'inline');
    fs.createReadStream(resolved).pipe(res);
  } catch (e) {
    next(e);
  }
});

module.exports = router;
