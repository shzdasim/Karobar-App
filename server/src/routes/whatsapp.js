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
const { historySyncOrchestrator, pickAnchorFromDb, recordHistoryBatch } = require('../services/whatsappHistorySync');

const router = express.Router();

// Media MIME allow-list — mirrors scripts/whatsapp-agent-lib.mjs
// (ALLOWED_MEDIA_MIME). The CJS server cannot import the ESM lib on Node 20;
// keep the two lists in sync.
const ALLOWED_MEDIA_MIME = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'video/mp4', 'video/3gpp',
  'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr',
  'application/pdf', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain', 'text/csv', 'application/zip',
]);
// Document mimes are served as downloads (Content-Disposition: attachment);
// everything else renders inline in the thread.
const DOCUMENT_MIME = new Set([
  'application/pdf', 'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain', 'text/csv', 'application/zip',
]);
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;
// Extensions the sidecar can legitimately write (mime->ext map in
// scripts/whatsapp-agent-lib.mjs, plus jpeg). A media_path ending in
// anything else — .exe above all — is stripped at ingestion and never
// served, even if paired with an allow-listed mime (spoofed metadata
// must not smuggle an executable path into the stored row).
const ALLOWED_MEDIA_EXT = new Set([
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'mp4', '3gp', 'ogg', 'mp3', 'm4a',
  'aac', 'amr', 'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt',
  'csv', 'zip',
]);
const MEDIA_PATH_RE = /^media\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9._-]+\.([A-Za-z0-9]+)$/;
function isAllowedMediaPath(p) {
  const m = MEDIA_PATH_RE.exec(String(p || ''));
  return Boolean(m && ALLOWED_MEDIA_EXT.has(m[1].toLowerCase()));
}
const MESSAGE_TYPES = new Set([
  'text', 'image', 'video', 'gif', 'audio', 'document', 'sticker', 'contact',
  'location', 'liveLocation', 'reaction', 'pollCreation', 'pollUpdate', 'other',
]);
// History-sync caps (2026-12-09) — the sidecar enforces these before
// sending (see scripts/whatsapp-agent-lib.mjs); the server re-applies the
// same bounds as defence in depth, so a misbehaving or future sidecar can
// never land an unbounded batch in one transaction.
// Raised 2026-12-11 (Lane B): mirror of the sidecar lib caps.
const HISTORY_SYNC_CAPS = {
  chats: 500,
  messagesPerChat: 200,
  messagesTotal: 10000,
  contacts: 2000,
};
// Hard payload limits: anything above these is a bad sender, not a sync.
const HISTORY_SYNC_MAX_RAW = { chats: 1000, contacts: 4000, messages: 20000 };

// Contacts merge rule (2026-12-09): upsert by (shop_id, phone), filling
// display_name ONLY when the stored name is empty — never overwrite a
// stored name, never touch profile_photo_path (only the photo pipeline
// writes it). The CASE WHEN form has no commas inside one assignment:
// the SQLite shim splits ON DUPLICATE KEY UPDATE assignments on ','.
const CONTACT_UPSERT_SQL =
  'INSERT INTO whatsapp_contacts (shop_id, phone, display_name) VALUES (1, ?, ?) ' +
  "ON DUPLICATE KEY UPDATE display_name = CASE WHEN display_name IS NULL OR display_name = '' THEN VALUES(display_name) ELSE display_name END, updated_at = CURRENT_TIMESTAMP";

// LID merge (shared by /events and /history-sync): when a LID-addressed
// remote (`<lid>@lid`) resolved to a real phone, re-key any rows stored
// under the bare LID digits to the true phone and drop the LID contact —
// so the thread unifies under the real number instead of living as a
// phantom "+28..." conversation. Nothing to merge when the phone IS the
// LID digits (no alt was available) or the phone is empty.
async function mergeLidContact(conn, phone, remoteJid) {
  if (!phone || !String(remoteJid || '').endsWith('@lid')) return;
  const lidDigits = String(remoteJid).split('@')[0].replace(/\D/g, '');
  if (!lidDigits || lidDigits === phone) return;
  // Carry the read watermark across the merge (2026-12-12, resurrects-
  // again audit): if the chat was read while it lived under the LID
  // digits, deleting that contact row deleted the watermark with it —
  // the unified phone row had last_read_at NULL and the next stale
  // sync replay re-badged it. Propagate the newer watermark (and zero
  // unread when the phone row had never been read: same conversation).
  try {
    const [lidRows] = await conn.query(
      'SELECT last_read_at, last_read_message_id FROM whatsapp_contacts WHERE phone = ?', [lidDigits]);
    const lidWm = Number(lidRows?.[0]?.last_read_at) || 0;
    if (lidWm > 0) {
      await conn.query(CONTACT_UPSERT_SQL, [phone, null]).catch(() => {});
      const [phoneRows] = await conn.query(
        'SELECT unread_count, last_read_at FROM whatsapp_contacts WHERE phone = ?', [phone]);
      const phoneWm = Number(phoneRows?.[0]?.last_read_at) || 0;
      if (lidWm > phoneWm) {
        await conn.query(
          'UPDATE whatsapp_contacts SET last_read_at = ?, last_read_message_id = ?, unread_count = ? WHERE phone = ?',
          [lidWm, lidRows[0].last_read_message_id ?? null,
           phoneWm === 0 ? 0 : Number(phoneRows?.[0]?.unread_count) || 0, phone]);
      }
    }
  } catch { /* watermark columns may not exist on an unmigrated DB */ }
  await conn.query('UPDATE whatsapp_messages SET phone = ? WHERE phone = ?', [phone, lidDigits]).catch(() => {});
  await conn.query('DELETE FROM whatsapp_contacts WHERE phone = ?', [lidDigits]).catch(() => {});
}
// Read watermark columns (2026-12-12, unread badge fix):
// whatsapp_contacts.last_read_at (unix seconds) + last_read_message_id.
// The migration at install is primary (2026-12-12-whatsapp-unread-read-
// watermark.sql, both dialects, + both schemas); this runtime ensure is
// the same belt-and-braces pattern as services/terminals.js
// (ensureServerModeColumn) for a DB restored from an older backup that
// never re-ran migrate — without it every watermark query below would
// 500 on the missing column. Cached promise, never throws: on a truly
// unmigrated DB (no whatsapp_contacts at all) the ALTERs fail silently
// and the callers' own queries fail exactly as they did before.
let readWatermarkColsReady = null;
function ensureReadWatermarkColumns() {
  if (!readWatermarkColsReady) {
    readWatermarkColsReady = (async () => {
      try {
        await pool.query('SELECT last_read_at, last_read_message_id FROM whatsapp_contacts LIMIT 1');
        return true;
      } catch { /* missing column(s) or table — try to add them */ }
      for (const col of ['last_read_at', 'last_read_message_id']) {
        // BIGINT is translated to INTEGER by the SQLite shim's ALTER
        // handling (db-sqlite.js), same as the MySQL migration file.
        try { await pool.query(`ALTER TABLE whatsapp_contacts ADD COLUMN ${col} BIGINT NULL`); } catch { /* already exists / no table */ }
      }
      // Verify, don't assume (2026-12-12, Malik still-New on 3.0.64):
      // the old version cached this promise even when the ALTERs had
      // silently failed (DB locked / table not yet created at first
      // call), so every watermark query 500'd for the life of the
      // process — /read never stamped, the UI cleared optimistically,
      // and New came back on reload. Only cache success; a failed
      // ensure retries on the next call.
      try {
        await pool.query('SELECT last_read_at, last_read_message_id FROM whatsapp_contacts LIMIT 1');
        return true;
      } catch {
        readWatermarkColsReady = null;
        return false;
      }
    })().catch(() => { readWatermarkColsReady = null; return false; });
  }
  return readWatermarkColsReady;
}

// Newest inbound timestamp, ms-normalized (2026-12-12, resurrects-again
// audit): rows stored BEFORE ingestion normalization can carry
// millisecond message_timestamp values; a raw MAX() of those is ~1000x
// the watermark (seconds) and defeats every chat-state/history guard
// forever. Normalize inside the comparison, both dialects.
const MAX_INBOUND_TS_SQL =
  "(SELECT MAX(CASE WHEN m.message_timestamp > 1000000000000 THEN m.message_timestamp / 1000 ELSE m.message_timestamp END) " +
  "FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.direction = 'inbound')";

// Resurrection diagnostics (2026-12-12): every unread RAISE is logged
// with source + watermark + comparison timestamps, so the next
// still-New report is diagnosable from the server log alone instead of
// guesswork. Read-only selects; never throws.
async function logUnreadRaise(queryable, phone, source, detail, run) {
  let before = null;
  try {
    const [rows] = await queryable.query(
      'SELECT unread_count, last_read_at FROM whatsapp_contacts WHERE phone = ?', [phone]);
    before = rows?.[0] || null;
  } catch { /* unmigrated */ }
  await run();
  try {
    const [rows] = await queryable.query(
      'SELECT unread_count, last_read_at FROM whatsapp_contacts WHERE phone = ?', [phone]);
    const after = rows?.[0] || null;
    const oldN = Number(before?.unread_count) || 0;
    const newN = Number(after?.unread_count) || 0;
    if (newN > oldN) {
      console.log(`[whatsapp] unread raised phone=${phone} ${oldN}->${newN} source=${source} last_read_at=${after?.last_read_at ?? 'null'} ${detail || ''}`.trim());
    }
  } catch { /* diagnostics only */ }
}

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
  if (!['message', 'receipt', 'edit', 'revoke', 'reaction'].includes(eventType)) errors.event_type = ['event_type must be "message", "receipt", "edit", "revoke" or "reaction".'];
  const providerMessageId = str(body.provider_message_id);
  if (!providerMessageId || providerMessageId.length > 128) errors.provider_message_id = ['provider_message_id is required (max 128 chars).'];
  const remoteJid = str(body.remote_jid);
  // remote_jid is only load-bearing for a message row. Receipt/edit/
  // revoke/reaction updates key on provider_message_id alone, and
  // Baileys sometimes emits them with no remoteJid — requiring it 422'd
  // those events into the sidecar dead-letter (the 1 dead receipt,
  // 2026-12-12) for zero benefit.
  if (eventType === 'message' && (!remoteJid || remoteJid.length > 128)) errors.remote_jid = ['remote_jid is required (max 128 chars).'];
  if (remoteJid.length > 128) errors.remote_jid = ['remote_jid max 128 chars.'];
  // Phones: strip formatting instead of rejecting the whole event —
  // a '+' or spaces must never dead-letter a customer message.
  const phone = str(body.phone).replace(/\D+/g, '').slice(0, 32);
  const accountPhone = str(body.account_phone).replace(/\D+/g, '').slice(0, 32);
  const ts = Number(body.message_timestamp);
  if (body.message_timestamp !== undefined && body.message_timestamp !== null && (!Number.isFinite(ts) || ts < 0)) {
    errors.message_timestamp = ['message_timestamp must be a unix timestamp.'];
  }
  if (eventType === 'message') {
    // Unknown type from a newer sidecar/Baileys: store as 'other',
    // never 422 the customer's message over a label.
    if (!MESSAGE_TYPES.has(str(body.message_type))) body.message_type = 'other';
    if (body.body !== undefined && body.body !== null && typeof body.body !== 'string') body.body = null;
    if (body.media_path !== undefined && body.media_path !== null) {
      // Relative path only, inside the sidecar media dir — never absolute,
      // never `..`. The file itself is served only via /media/:id below.
      if (!isAllowedMediaPath(str(body.media_path))) {
        // Strip the whole media bundle, never lose the message over media
        // metadata (2026-12-12). Companion fields go too: a traversal /
        // executable path paired with a spoofed allow-listed mime must
        // leave no media fields on the stored row. (A failed download
        // sends media_path:null with a mime label — that path is absent,
        // not invalid, so its mime survives below.)
        body.media_path = null;
        body.media_mime = null;
        body.media_size = null;
        body.media_name = null;
      }
    }
    // Profile photo: same discipline as media_path — a relative path the
    // sidecar downloaded into media/profiles/<phone>.<ext>, never a
    // WhatsApp CDN URL (those expire/rotate and would leak a token).
    // Anything else is stripped to null (strip-and-store, 2026-12-12);
    // a missing photo is simply null, never an error.
    if (body.profile_photo_path !== undefined && body.profile_photo_path !== null) {
      if (!/^media\/profiles\/\d{1,32}\.(jpg|jpeg|png|webp)$/.test(str(body.profile_photo_path))) {
        body.profile_photo_path = null;
      }
    }
    if (body.media_mime !== undefined && body.media_mime !== null && !ALLOWED_MEDIA_MIME.has(str(body.media_mime))) {
      // e.g. audio/ogg; codecs=opus or image/heic on a failed download:
      // strip mime+path, keep the message. A 422 here dead-lettered
      // inbound messages in the sidecar outbox — chats looked frozen.
      body.media_mime = null;
      body.media_path = null;
    }
    if (body.media_size !== undefined && body.media_size !== null) {
      const size = Number(body.media_size);
      if (!Number.isInteger(size) || size < 0 || size > MAX_MEDIA_BYTES) body.media_size = null;
    }
    if (body.media_name !== undefined && body.media_name !== null) {
      // The sender's original document filename: a bare name only — never
      // a path, never control characters (those would break the download
      // header and the thread card). The sidecar sanitizes first; this is
      // defence in depth against a misbehaving sender.
      const name = str(body.media_name);
      if (!name || name.length > 255 || /[/\\]/.test(name) || /[\u0000-\u001f\u007f]/.test(name)) {
        body.media_name = null;
      }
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
      messageTimestamp: Number.isFinite(ts) && ts > 0 ? Math.floor(ts > 1e12 ? ts / 1000 : ts) : Math.floor(Date.now() / 1000),
      // fromMe phone-sent messages arrive as outbound/sent (2026-12-11);
      // anything else is inbound. Source: live (toast-eligible) vs
      // offline catch-up / history (never toast).
      direction: str(body.direction) === 'outbound' ? 'outbound' : 'inbound',
      source: ['live', 'offline', 'history'].includes(str(body.source)) ? str(body.source) : 'live',
      reaction: typeof body.reaction === 'string' ? body.reaction.slice(0, 64) : null,
      messageType: str(body.message_type) || 'text',
      body: typeof body.body === 'string' ? body.body.slice(0, 65535) : null,
      pushName: typeof body.push_name === 'string' ? body.push_name.slice(0, 255) : null,
      mediaPath: typeof body.media_path === 'string' ? body.media_path : null,
      mediaMime: typeof body.media_mime === 'string' ? body.media_mime : null,
      mediaSize: body.media_size === undefined || body.media_size === null ? null : Number(body.media_size),
      mediaName: typeof body.media_name === 'string' ? body.media_name.slice(0, 255) : null,
      profilePhotoPath: typeof body.profile_photo_path === 'string' ? body.profile_photo_path : null,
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
    await ensureReadWatermarkColumns();
    const { errors, data } = validateEvent(req.body);
    if (errors) return validationError(res, errors);

    if (data.eventType === 'edit' || data.eventType === 'revoke' || data.eventType === 'reaction') {
      // Thread-state updates from the phone (2026-12-11). Unknown
      // provider ids update 0 rows — never an error, never a new row.
      let upd;
      if (data.eventType === 'edit') {
        [upd] = await pool.query(
          'UPDATE whatsapp_messages SET body = ?, edited_at = ?, updated_at = CURRENT_TIMESTAMP WHERE provider_message_id = ? AND deleted_at IS NULL',
          [data.body, data.messageTimestamp, data.providerMessageId],
        );
      } else if (data.eventType === 'revoke') {
        [upd] = await pool.query(
          'UPDATE whatsapp_messages SET deleted_at = ?, updated_at = CURRENT_TIMESTAMP WHERE provider_message_id = ?',
          [data.messageTimestamp, data.providerMessageId],
        );
      } else {
        [upd] = await pool.query(
          'UPDATE whatsapp_messages SET reaction = ?, updated_at = CURRENT_TIMESTAMP WHERE provider_message_id = ?',
          [data.reaction, data.providerMessageId],
        );
      }
      return res.json({ ok: true, stored: true, updated: upd?.affectedRows || 0 });
    }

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
    if (data.phone) await mergeLidContact(pool, data.phone, data.remoteJid);
    if (data.phone) {
      // Contacts merge rule (2026-12-09): fill display_name only when the
      // stored name is empty — never overwrite a stored name.
      await pool.query(CONTACT_UPSERT_SQL, [data.phone, data.pushName]).catch(() => {});
      // Profile photo: stored on the contact row whenever the sidecar
      // attached one. This runs BEFORE the message insert, so even a
      // duplicate delivery (which returns early below) still refreshes
      // the photo. A null path leaves the stored photo untouched.
      if (data.profilePhotoPath) {
        await pool.query(
          'UPDATE whatsapp_contacts SET profile_photo_path = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
          [data.profilePhotoPath, data.phone],
        ).catch(() => {});
      }
    }
    try {
      const [result] = await pool.query(
        'INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, media_name, message_timestamp, status, source) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          data.providerMessageId, data.remoteJid, data.phone, data.direction,
          data.messageType, data.body, data.mediaPath, data.mediaMime,
          data.mediaSize, data.mediaName, data.messageTimestamp,
          data.direction === 'outbound' ? 'sent' : 'received', data.source,
        ],
      );
      // Per-chat unread (2026-12-09; watermark guard 2026-12-12): an
      // inbound row raises the contact's unread_count by 1 ONLY when it
      // is genuinely newer than the last time the user read the thread
      // (message_timestamp > last_read_at, or never read) and it is not
      // a history row (history unread comes from the chat payload, see
      // /history-sync — counting it here too would double it). A
      // late-delivered offline/live row older than the watermark was
      // already seen in the thread; incrementing for it resurrects a
      // cleared badge. Only on a real insert — a duplicate delivery
      // (1062 below) must not double-count. Outbound rows never raise
      // unread; opening the thread zeroes it (see /read below).
      if (data.direction === 'inbound' && data.phone && data.source !== 'history') {
        await logUnreadRaise(pool, data.phone, `event-${data.source}`,
          `message_timestamp=${data.messageTimestamp}`, () => pool.query(
          'UPDATE whatsapp_contacts SET unread_count = unread_count + 1, updated_at = CURRENT_TIMESTAMP WHERE phone = ? AND (last_read_at IS NULL OR ? > last_read_at)',
          [data.phone, data.messageTimestamp],
        )).catch(() => {});
      }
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
// History sync — sidecar-key auth ONLY (same as /events above).
//
// On first link the sidecar forwards Baileys' `messaging-history.set`
// payloads as ONE batched POST per chunk: { account_phone, chats[],
// contacts[], messages[], sync_type, progress, is_latest }. Chats carry
// the resolved phone + unreadCount; messages are already in the /events
// shape with direction (inbound, or outbound for the shop's own fromMe
// history) and source='history'. Groups were skipped sidecar-side; the
// server re-checks every row (defence in depth) and counts skips.
//
// The whole batch lands in ONE transaction with INSERT IGNORE (dedupe via
// UNIQUE provider_message_id): an overlap with live upserts — or a retried
// batch — returns duplicate counts, never double-stores. History rows are
// source='history', so the fresh-message fetches (source=live) can never
// toast or desktop-notify for them, while the badge (SUM of per-chat
// unread_count, GET /unread) still reflects synced unread. Contacts
// merge with the fill-empty rule; chat unread counts are set from the
// sync payload unless the chat was already read here after the chat's
// conversation timestamp (read-watermark anti-resurrection, 2026-12-12);
// historical media arrives in paced
// follow-up batches and backfills rows stored without it.
// ---------------------------------------------------------------------------
function validateHistorySync(body) {
  const errors = {};
  if (!body || typeof body !== 'object') return { errors: { body: ['History sync payload must be a JSON object.'] } };
  const str = (v) => (typeof v === 'string' ? v : '');
  const accountPhone = str(body.account_phone).replace(/\D+/g, '').slice(0, 32);
  const chats = Array.isArray(body.chats) ? body.chats : null;
  const contacts = Array.isArray(body.contacts) ? body.contacts : null;
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!chats) errors.chats = ['chats must be an array.'];
  if (!contacts) errors.contacts = ['contacts must be an array.'];
  if (!messages) errors.messages = ['messages must be an array.'];
  if (chats && chats.length > HISTORY_SYNC_MAX_RAW.chats) errors.chats = [`chats exceeds ${HISTORY_SYNC_MAX_RAW.chats} rows.`];
  if (contacts && contacts.length > HISTORY_SYNC_MAX_RAW.contacts) errors.contacts = [`contacts exceeds ${HISTORY_SYNC_MAX_RAW.contacts} rows.`];
  if (messages && messages.length > HISTORY_SYNC_MAX_RAW.messages) errors.messages = [`messages exceeds ${HISTORY_SYNC_MAX_RAW.messages} rows.`];
  if (Object.keys(errors).length) return { errors };

  const cleanChats = [];
  (chats || []).forEach((c, i) => {
    if (!c || typeof c !== 'object') return; // skip bad row, never fail the batch
    const phone = str(c.phone).replace(/\D+/g, '').slice(0, 32);
    if (!phone) return;
    cleanChats.push({
      phone,
      name: typeof c.name === 'string' ? c.name.slice(0, 255) : null,
      unreadCount: Math.max(0, Math.floor(Number(c.unread_count) || 0)),
      conversationTimestamp: (() => { const v = Math.max(0, Math.floor(Number(c.conversation_timestamp) || 0)); return v > 1e12 ? Math.floor(v / 1000) : v; })(),
      archived: typeof c.archived === 'boolean' ? c.archived : undefined,
      pinnedAt: c.pinned_at === undefined ? undefined : (Number(c.pinned_at) > 0 ? Math.floor(Number(c.pinned_at)) : null),
      muteEndTime: c.mute_end_time === undefined ? undefined : (Number(c.mute_end_time) > 0 ? Math.floor(Number(c.mute_end_time)) : null),
    });
  });
  const cleanContacts = [];
  (contacts || []).forEach((c, i) => {
    if (!c || typeof c !== 'object') return;
    const phone = str(c.phone).replace(/\D+/g, '').slice(0, 32);
    if (!phone) return;
    let photo = typeof c.profile_photo_path === 'string' ? c.profile_photo_path : null;
    if (photo && !/^media\/profiles\/\d{1,32}\.(jpg|jpeg|png|webp)$/.test(photo)) photo = null; // strip, keep contact
    cleanContacts.push({
      phone,
      displayName: typeof c.display_name === 'string' ? c.display_name.slice(0, 255) : null,
      profilePhotoPath: photo,
    });
  });
  const cleanMessages = [];
  const skipped = { group: 0, broadcast: 0, no_key: 0, no_content: 0 };
  (messages || []).forEach((m, i) => {
    if (!m || typeof m !== 'object') { skipped.no_key += 1; return; }
    const providerMessageId = str(m.provider_message_id);
    const remoteJid = str(m.remote_jid);
    if (!providerMessageId || providerMessageId.length > 128) { skipped.no_key += 1; return; }
    if (!remoteJid || remoteJid.length > 128) { skipped.no_key += 1; return; }
    if (remoteJid.endsWith('@g.us')) { skipped.group += 1; return; }
    if (remoteJid.endsWith('@broadcast') || remoteJid.endsWith('@status')) { skipped.broadcast += 1; return; }
    const phone = str(m.phone).replace(/\D+/g, '').slice(0, 32);
    if (!phone) { skipped.no_key += 1; return; }
    const direction = str(m.direction) === 'outbound' ? 'outbound' : 'inbound';
    const messageType = MESSAGE_TYPES.has(str(m.message_type)) ? str(m.message_type) : 'other';
    // History media (2026-12-11): the sidecar downloads it paced and
    // backfills it in a follow-up batch — same validation as live media.
    // Strip bad media metadata instead of failing the WHOLE batch.
    let mediaPath = typeof m.media_path === 'string' ? m.media_path : null;
    let mediaMime = typeof m.media_mime === 'string' ? m.media_mime : null;
    let mediaSize = m.media_size === undefined || m.media_size === null ? null : Number(m.media_size);
    let mediaName = typeof m.media_name === 'string' ? m.media_name.slice(0, 255) : null;
    if (mediaPath && !isAllowedMediaPath(mediaPath)) {
      // Traversal/executable path: strip the whole media bundle (same
      // discipline as live events), keep the message row.
      mediaPath = null; mediaMime = null; mediaSize = null; mediaName = null;
    }
    if (mediaMime && !ALLOWED_MEDIA_MIME.has(mediaMime)) { mediaMime = null; mediaPath = null; }
    if (mediaSize !== null && (!Number.isInteger(mediaSize) || mediaSize < 0 || mediaSize > MAX_MEDIA_BYTES)) mediaSize = null;
    if (mediaName && (/[/\\]/.test(mediaName) || /[\u0000-\u001f\u007f]/.test(mediaName))) mediaName = null;
    const body = typeof m.body === 'string' ? m.body.slice(0, 65535) : null;
    const hasText = typeof body === 'string' && body.length > 0;
    const hasTypeLabel = messageType !== 'text' && messageType !== 'other';
    if (!hasText && !hasTypeLabel) { skipped.no_content += 1; return; }
    const ts = Number(m.message_timestamp);
    cleanMessages.push({
      providerMessageId,
      remoteJid,
      phone,
      direction,
      messageType,
      body,
      mediaPath,
      mediaMime,
      mediaSize,
      mediaName,
      messageTimestamp: Number.isFinite(ts) && ts > 0 ? Math.floor(ts > 1e12 ? ts / 1000 : ts) : Math.floor(Date.now() / 1000),
      status: direction === 'outbound' ? 'sent' : 'received',
    });
  });
  if (Object.keys(errors).length) return { errors };
  return {
    data: {
      accountPhone: accountPhone || null,
      chats: cleanChats,
      contacts: cleanContacts,
      messages: cleanMessages,
      skipped,
      syncType: body.sync_type === undefined || body.sync_type === null ? null : Number(body.sync_type),
      progress: body.progress === undefined || body.progress === null ? null : Number(body.progress),
      isLatest: body.is_latest === true,
    },
  };
}

router.post('/agent/history-sync', async (req, res, next) => {
  let conn = null;
  try {
    if (!isSidecarKey(req)) {
      return res.status(401).json({ ok: false, message: 'Unauthorized: invalid sidecar key.' });
    }
    await ensureReadWatermarkColumns();
    const { errors, data } = validateHistorySync(req.body);
    if (errors) return validationError(res, errors);

    // Server-side caps (same bounds as the sidecar): most recent chats by
    // conversationTimestamp, most recent messages per chat then overall,
    // first 500 contacts. Anything beyond is dropped, never stored.
    const chats = [...data.chats]
      .sort((a, b) => b.conversationTimestamp - a.conversationTimestamp)
      .slice(0, HISTORY_SYNC_CAPS.chats);
    const contacts = data.contacts.slice(0, HISTORY_SYNC_CAPS.contacts);
    const perChat = new Map();
    for (const m of data.messages) {
      if (!perChat.has(m.phone)) perChat.set(m.phone, []);
      perChat.get(m.phone).push(m);
    }
    let messages = [];
    for (const list of perChat.values()) {
      list.sort((a, b) => b.messageTimestamp - a.messageTimestamp);
      messages.push(...list.slice(0, HISTORY_SYNC_CAPS.messagesPerChat));
    }
    messages.sort((a, b) => b.messageTimestamp - a.messageTimestamp);
    const droppedMessages = Math.max(0, messages.length - HISTORY_SYNC_CAPS.messagesTotal);
    messages = messages.slice(0, HISTORY_SYNC_CAPS.messagesTotal);

    conn = await pool.getConnection();
    await conn.beginTransaction();
    try {
      if (data.accountPhone) {
        await conn.query(
          'INSERT IGNORE INTO whatsapp_accounts (shop_id, phone, display_name, status, connected_at) VALUES (1, ?, ?, ?, CURRENT_TIMESTAMP)',
          [data.accountPhone, null, 'connected'],
        ).catch(() => {});
      }
      // Contacts first (fill-empty merge), then chat rows (same merge +
      // unread from the sync payload), then the messages themselves.
      const touchedContacts = new Set();
      for (const c of contacts) {
        if (!touchedContacts.has(c.phone)) {
          touchedContacts.add(c.phone);
          await conn.query(CONTACT_UPSERT_SQL, [c.phone, c.displayName]);
        }
        if (c.profilePhotoPath) {
          await conn.query(
            'UPDATE whatsapp_contacts SET profile_photo_path = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
            [c.profilePhotoPath, c.phone],
          );
        }
      }
      let chatsStored = 0;
      const pendingUnread = [];
      for (const c of chats) {
        touchedContacts.add(c.phone);
        await conn.query(CONTACT_UPSERT_SQL, [c.phone, c.name]);
        // Unread deferred until after this batch's messages are stored
        // (see below): the guard must judge by stored inbound activity,
        // never by the payload conversationTimestamp alone — app-state
        // replays can carry a fresh/sync-time conversationTimestamp for
        // a chat whose newest message is days old, and trusting it
        // resurrected read chats (2026-12-12 resurrects-again audit).
        pendingUnread.push(c);
        if (c.archived !== undefined || c.pinnedAt !== undefined || c.muteEndTime !== undefined) {
          const sets = [];
          const vals = [];
          if (c.archived !== undefined) { sets.push('archived = ?'); vals.push(c.archived ? 1 : 0); }
          if (c.pinnedAt !== undefined) { sets.push('pinned_at = ?'); vals.push(c.pinnedAt); }
          if (c.muteEndTime !== undefined) { sets.push('mute_end_time = ?'); vals.push(c.muteEndTime); }
          await conn.query(
            `UPDATE whatsapp_contacts SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE phone = ?`,
            [...vals, c.phone],
          );
        }
        chatsStored += 1;
      }
      let storedMessages = 0;
      for (let i = 0; i < messages.length; i += 200) {
        const chunk = messages.slice(i, i + 200);
        const placeholders = chunk.map(() => "(1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'history')").join(', ');
        const params = [];
        for (const m of chunk) {
          params.push(m.providerMessageId, m.remoteJid, m.phone, m.direction, m.messageType, m.body, m.mediaPath, m.mediaMime, m.mediaSize, m.mediaName, m.messageTimestamp, m.status);
        }
        const [result] = await conn.query(
          'INSERT IGNORE INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, media_name, message_timestamp, status, source) VALUES ' + placeholders,
          params,
        );
        storedMessages += Number(result?.affectedRows || 0);
        // Media backfill: rows stored earlier without media (first
        // history pass, or an on-demand re-fetch) gain their file now.
        // Only fills NULL media — never overwrites an existing file.
        for (const m of chunk) {
          if (!m.mediaPath) continue;
          await conn.query(
            'UPDATE whatsapp_messages SET media_path = ?, media_mime = ?, media_size = ?, media_name = ?, updated_at = CURRENT_TIMESTAMP WHERE provider_message_id = ? AND media_path IS NULL',
            [m.mediaPath, m.mediaMime, m.mediaSize, m.mediaName, m.providerMessageId],
          );
        }
      }
      // LID merges, once per distinct @lid remote in the batch.
      const lidRemotes = new Map();
      for (const m of messages) {
        if (m.remoteJid.endsWith('@lid')) lidRemotes.set(m.remoteJid, m.phone);
      }
      for (const [remoteJid, phone] of lidRemotes) {
        await mergeLidContact(conn, phone, remoteJid);
      }
      // Anti-resurrection (2026-12-12): the phone's unread count applies
      // only when the chat was never read here OR its newest stored
      // inbound (ms-normalized, including this batch) is newer than the
      // read watermark. A re-sync carrying the phone's stale count —
      // whatever conversationTimestamp it claims — cannot re-badge a
      // chat already read in the app. 0 (read on phone) is guarded the
      // same way here; chat-state 0 always applies.
      for (const c of pendingUnread) {
        await logUnreadRaise(conn, c.phone, 'history-sync',
          `payload_unread=${c.unreadCount} conversation_timestamp=${c.conversationTimestamp}`, () => conn.query(
          `UPDATE whatsapp_contacts SET unread_count = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ? AND (last_read_at IS NULL OR ${MAX_INBOUND_TS_SQL} > last_read_at)`,
          [c.unreadCount, c.phone],
        ));
      }
      await conn.commit();
      recordHistoryBatch({
        syncType: data.syncType,
        progress: data.progress,
        chats: chats.length,
        messagesReceived: messages.length,
        messagesStored: storedMessages,
      });
      return res.json({
        ok: true,
        stored: {
          messages: storedMessages,
          duplicates: messages.length - storedMessages,
          contacts: touchedContacts.size,
          chats: chatsStored,
        },
        skipped: { ...data.skipped, messages_dropped_by_cap: droppedMessages },
        sync_type: data.syncType,
        progress: data.progress,
        is_latest: data.isLatest,
      });
    } catch (e) {
      try { await conn.rollback(); } catch { /* ignore */ }
      throw e;
    }
  } catch (e) {
    next(e);
  } finally {
    try { conn?.release?.(); } catch { /* ignore */ }
  }
});

// ---------------------------------------------------------------------------
// App-state chat sync — sidecar-key auth ONLY (same as /events above).
// Read/archive/pin/mute actions from the phone (Baileys chats.update).
// Only fields present are applied; unread_count -1 means "marked unread"
// on the phone (stored as at least 1, watermark-guarded — see below),
// 0 means read. Idempotent.
// ---------------------------------------------------------------------------
router.post('/agent/chat-state', async (req, res, next) => {
  try {
    if (!isSidecarKey(req)) {
      return res.status(401).json({ ok: false, message: 'Unauthorized: invalid sidecar key.' });
    }
    await ensureReadWatermarkColumns();
    const chats = Array.isArray(req.body?.chats) ? req.body.chats : null;
    if (!chats || chats.length > 1000) {
      return validationError(res, { chats: ['chats must be an array (max 1000).'] });
    }
    let applied = 0;
    for (const c of chats) {
      const phone = String(c?.phone || '');
      if (!/^\d{1,32}$/.test(phone)) continue;
      await pool.query(CONTACT_UPSERT_SQL, [phone, typeof c.name === 'string' ? c.name.slice(0, 255) : null]).catch(() => {});
      if (c.remote_jid && String(c.remote_jid).endsWith('@lid')) {
        await mergeLidContact(pool, phone, String(c.remote_jid));
      }
      const sets = [];
      const vals = [];
      if (typeof c.archived === 'boolean') { sets.push('archived = ?'); vals.push(c.archived ? 1 : 0); }
      if (c.pinned_at !== undefined) { sets.push('pinned_at = ?'); vals.push(Number(c.pinned_at) > 0 ? Math.floor(Number(c.pinned_at)) : null); }
      if (c.mute_end_time !== undefined) { sets.push('mute_end_time = ?'); vals.push(Number(c.mute_end_time) > 0 ? Math.floor(Number(c.mute_end_time)) : null); }
      let touched = false;
      if (sets.length) {
        await pool.query(
          `UPDATE whatsapp_contacts SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE phone = ?`,
          [...vals, phone],
        );
        touched = true;
      }
      // Unread is its OWN update (2026-12-12 anti-resurrection): a
      // positive count from the phone applies only when the newest
      // stored inbound is newer than the user's read watermark (or the
      // chat was never read here) — otherwise it is the phone's stale
      // count for a chat already read in the app and must not bring
      // the badge back. Split from the flags update above so a blocked
      // unread never blocks archive/pin/mute. 0 (read on phone) always
      // applies. -1 (marked unread) is watermark-guarded like a positive
      // count (2026-12-12, Malik still-New on 3.0.63): Baileys replays
      // markChatAsReadAction read=false as unreadCount -1 on every
      // app-state initial sync / resync, so an unconditional -1
      // resurrects a chat the user just read in the app — forever, for
      // chats whose read receipt cannot clear the phone state (LID,
      // +0 system chat). A -1 for a chat with inbound newer than the
      // watermark (or never read here) still applies; the trade-off is
      // that marking an already-read-in-app chat unread ON THE PHONE
      // does not re-badge it here until a new message arrives — the
      // replay and the fresh mark are indistinguishable on the wire,
      // and the replay is the one that happens constantly.
      if (c.unread_count !== undefined && c.unread_count !== null) {
        const n = Math.floor(Number(c.unread_count));
        if (Number.isFinite(n)) {
          if (n === 0) {
            await pool.query(
              'UPDATE whatsapp_contacts SET unread_count = 0, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
              [phone],
            );
          } else if (n > 0) {
            await logUnreadRaise(pool, phone, 'chat-state', `payload_unread=${n}`, () => pool.query(
              `UPDATE whatsapp_contacts SET unread_count = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ? AND (last_read_at IS NULL OR ${MAX_INBOUND_TS_SQL} > last_read_at)`,
              [n, phone],
            ));
          } else {
            await logUnreadRaise(pool, phone, 'chat-state-marked-unread', 'payload_unread=-1', () => pool.query(
              `UPDATE whatsapp_contacts SET unread_count = CASE WHEN unread_count < 1 THEN 1 ELSE unread_count END, updated_at = CURRENT_TIMESTAMP WHERE phone = ? AND (last_read_at IS NULL OR ${MAX_INBOUND_TS_SQL} > last_read_at)`,
              [phone],
            ));
          }
          touched = true;
        }
      }
      if (touched) applied += 1;
    }
    return res.json({ ok: true, applied });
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

// Server-truth unread badge (2026-12-12): the Topbar badge is the SUM
// of the per-chat unread_count the inbox pills show — ONE total, from
// the same rows. The old badge subtracted a localStorage seen-total
// (summed over the LIMIT-500 conversations list) from the all-inbound
// message total; any inbound row not represented in that list (orphan
// phone with no contact, >500 conversations, null phone) made the two
// totals permanently disagree and the badge stuck at 99+. Orphan rows
// have no contact row, so they can never inflate this sum.
router.get('/unread', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    let unreadTotal = 0;
    let unreadChats = 0;
    try {
      const [rows] = await pool.query(
        'SELECT COALESCE(SUM(CASE WHEN unread_count > 0 THEN unread_count ELSE 0 END), 0) AS unread_total, ' +
        'COALESCE(SUM(CASE WHEN unread_count > 0 THEN 1 ELSE 0 END), 0) AS unread_chats ' +
        'FROM whatsapp_contacts',
      );
      unreadTotal = Number(rows?.[0]?.unread_total || 0);
      unreadChats = Number(rows?.[0]?.unread_chats || 0);
    } catch {
      // Unmigrated DB: no contacts table yet — badge is honestly zero.
    }
    res.json({ ok: true, unread_total: unreadTotal, unread_chats: unreadChats });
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
      'SELECT c.phone, c.display_name, c.profile_photo_path, c.unread_count, c.archived, c.pinned_at, c.mute_end_time, ' +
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
      // WhatsApp Web order: pinned first, archived last, then recency.
      'ORDER BY (c.pinned_at IS NOT NULL) DESC, c.pinned_at DESC, c.archived ASC, last_message_timestamp DESC, c.phone ASC LIMIT 500');
    // photo_url is the app's OWN authenticated route — never a WhatsApp
    // CDN URL (those expire/rotate). Null when no photo is stored yet.
    const data = serialize(rows).map((c) => ({
      ...c,
      photo_url: c.profile_photo_path
        ? `/api/whatsapp/contacts/${encodeURIComponent(String(c.phone))}/photo`
        : null,
    }));
    res.json({ ok: true, data });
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
    const { perPage, page, offset } = pageParams(req, 25, 500) // thread pagination up to 500;
    const where = [];
    const params = [];
    if (req.query.phone) {
      where.push('m.phone = ?');
      params.push(String(req.query.phone).replace(/\D/g, '').slice(0, 32));
    }
    if (req.query.direction && ['inbound', 'outbound'].includes(req.query.direction)) {
      where.push('m.direction = ?');
      params.push(req.query.direction);
    }
    // Source filter (2026-12-09): the fresh-message fetches (inbox +
    // Topbar hook) pass source=live on their after_id growth fetch, so
    // history-sync rows can never toast or desktop-notify. Lenient, like
    // the other filters — an unknown value is ignored, never a 400.
    if (req.query.source && ['live', 'history', 'offline'].includes(String(req.query.source))) {
      where.push('m.source = ?');
      params.push(String(req.query.source));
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
        where.push('m.id > ?');
        params.push(afterId);
      }
    }
    if (req.query.status) {
      where.push('m.status = ?');
      params.push(String(req.query.status).slice(0, 32));
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [countRows] = await pool.query(`SELECT COUNT(*) AS n FROM whatsapp_messages ${whereSql.replace(/m\./g, '')}`, params);
    const total = Number(countRows?.[0]?.n || 0);
    const [rows] = await pool.query(
      'SELECT id, shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, media_name, message_timestamp, status, error, source, reaction, edited_at, deleted_at, created_at, updated_at FROM whatsapp_messages ' +
      `${whereSql.replace(/m\./g, '')} ORDER BY message_timestamp DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, offset],
    );
    res.json(paginate(req, total, serialize(rows), perPage, page));
  } catch (e) {
    next(e);
  }
});

// Mark a conversation read (2026-12-09; watermark + receipts
// 2026-12-12): opening a thread zeroes its per-chat unread_count,
// stamps the read watermark (last_read_at = now, last_read_message_id =
// newest inbound row), and best-effort asks the sidecar to send read
// receipts to the phone (sock.readMessages + chatModify markRead) so
// the phone clears its own unread instead of resurrecting ours on the
// next chat-state/history sync. The watermark guards the badge even
// when the receipt cannot be sent (sidecar down / not linked):
// receipt_sent reports which happened, the read itself never fails
// because of it. Called by the inbox when a thread is opened /
// selected; best-effort on the client, idempotent here. whatsapp.view
// is enough — this only clears the reader's own unread state.
router.post('/conversations/:phone/read', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '').slice(0, 32);
    if (!phone) return res.status(422).json({ ok: false, message: 'phone is required.' });
    await ensureReadWatermarkColumns();
    // Newest inbound keys (up to 50) for the receipt, newest first;
    // the first row is also the watermark's last_read_message_id.
    let keys = [];
    let lastReadMessageId = null;
    try {
      const [rows] = await pool.query(
        "SELECT id, remote_jid, provider_message_id, message_timestamp FROM whatsapp_messages WHERE phone = ? AND direction = 'inbound' ORDER BY message_timestamp DESC, id DESC LIMIT 50",
        [phone],
      );
      const list = Array.isArray(rows) ? rows : [];
      if (list.length) lastReadMessageId = Number(list[0].id) || null;
      keys = list
        .filter((r) => r.provider_message_id && r.remote_jid)
        .map((r) => ({
          remote_jid: String(r.remote_jid),
          provider_message_id: String(r.provider_message_id),
          message_timestamp: Number(r.message_timestamp) || 0,
        }));
    } catch { /* no messages table yet — nothing to receipt */ }
    const nowSec = Math.floor(Date.now() / 1000);
    // Verified stamp (2026-12-12, Malik still-New on 3.0.64): the old
    // code fired this UPDATE and reported ok:true unconditionally —
    // a 0-row match (contact row missing/recreated) or a swallowed
    // failure left last_read_at NULL, the UI cleared optimistically,
    // and the next sync replay resurrected New. Now: retry transient
    // DB-busy, upsert the contact if the UPDATE matched nothing, and
    // read the watermark back — ok:true only when it persisted.
    let persisted = false;
    for (let attempt = 0; attempt < 3 && !persisted; attempt += 1) {
      try {
        const [upd] = await pool.query(
          'UPDATE whatsapp_contacts SET unread_count = 0, last_read_at = ?, last_read_message_id = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
          [nowSec, lastReadMessageId, phone],
        );
        if (!upd?.affectedRows) {
          await pool.query(CONTACT_UPSERT_SQL, [phone, null]);
          await pool.query(
            'UPDATE whatsapp_contacts SET unread_count = 0, last_read_at = ?, last_read_message_id = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
            [nowSec, lastReadMessageId, phone],
          );
        }
        const [check] = await pool.query(
          'SELECT unread_count, last_read_at FROM whatsapp_contacts WHERE phone = ?',
          [phone],
        );
        persisted = Number(check?.[0]?.unread_count) === 0
          && Number(check?.[0]?.last_read_at) >= nowSec;
      } catch (e) {
        const busy = /busy|locked/i.test(String(e?.message || e));
        if (!busy || attempt === 2) throw e;
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    if (!persisted) {
      console.error(`[whatsapp] read watermark did not persist for ${phone}`);
      return res.status(500).json({ ok: false, phone, message: 'Could not mark this chat read — please try again.' });
    }
    let receiptSent = false;
    if (keys.length) {
      try {
        const result = await whatsappAgent.markChatRead({ phone, keys });
        receiptSent = result?.ok === true;
      } catch { /* best-effort: watermark already stamped */ }
    }
    return res.json({ ok: true, phone, unread_count: 0, last_read_at: nowSec, receipt_sent: receiptSent });
  } catch (e) {
    next(e);
  }
});

// Load older messages for one chat from the phone (2026-12-11): finds
// our oldest stored message in the thread and asks the sidecar to
// request the page before it (fetchMessageHistory). The phone answers
// asynchronously via history sync — the thread poll picks the rows up.
// whatsapp.manage: this makes the linked device talk to the phone.
router.post('/conversations/:phone/fetch-older', requirePerm('whatsapp.manage'), async (req, res, next) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '').slice(0, 32);
    if (!phone) return res.status(422).json({ ok: false, message: 'phone is required.' });
    // Same robust anchor as the sync sweep (inbound PN-jid preferred,
    // failed/local rows never anchor) — see whatsappHistorySync.js.
    const oldest = await pickAnchorFromDb(phone);
    if (!oldest) {
      return res.status(422).json({ ok: false, message: 'No stored message in this chat to page back from yet.' });
    }
    const result = await whatsappAgent.fetchOlderMessages({
      remoteJid: oldest.remoteJid,
      oldestMessageId: oldest.providerMessageId,
      oldestTimestamp: oldest.timestamp,
      oldestFromMe: oldest.fromMe,
      count: 50,
    });
    if (!result.ok) return res.status(result.status || 422).json({ ok: false, message: result.message || 'Could not request older messages.' });
    return res.json({ ok: true, phone, requested: result.requested || 50, message: result.message });
  } catch (e) {
    next(e);
  }
});

// Manual chat-state re-sync (Settings button): re-pull read/archive/
// pin/mute for all chats from WhatsApp via the sidecar.
router.post('/sync/chat-states', requirePerm('whatsapp.manage'), async (req, res, next) => {
  try {
    const result = await whatsappAgent.resyncChatStates();
    if (!result.ok) return res.status(result.status || 422).json({ ok: false, message: result.message || 'Could not re-sync chat states.' });
    return res.json({ ok: true, message: result.message });
  } catch (e) {
    next(e);
  }
});

// Revive dead-lettered sidecar events (Settings button, 2026-12-12):
// events the backend once rejected (e.g. media-mime validation) are
// re-queued in the sidecar outbox and redelivered.
router.post('/outbox/revive', requirePerm('whatsapp.manage'), async (req, res, next) => {
  try {
    const result = await whatsappAgent.reviveDeadOutbox();
    if (!result.ok) return res.status(result.status || 422).json({ ok: false, message: result.message });
    return res.json({ ok: true, revived: result.revived, message: `${result.revived} stuck event(s) re-queued for delivery.` });
  } catch (e) { next(e); }
});

// Old messages & chats sync (2026-12-12): history only arrives at link
// time, so an already-linked session never backfills on its own. This
// starts a paced server-side sweep that pages every known chat
// backwards through the existing fetch-older pipeline (see
// services/whatsappHistorySync.js for the full diagnosis + limits).
// whatsapp.manage: this makes the linked device talk to the phone.
router.post('/sync/history', requirePerm('whatsapp.manage'), async (req, res, next) => {
  try {
    const result = await historySyncOrchestrator.start(req.body || {});
    if (!result.ok) return res.status(result.status || 422).json({ ok: false, message: result.message, sync: result.sync });
    return res.json({ ok: true, message: result.message, sync: result.sync });
  } catch (e) {
    next(e);
  }
});

// Progress for the Settings tab poll. Read-only: whatsapp.view is enough.
router.get('/sync/history', requirePerm('whatsapp.view'), async (req, res) => {
  return res.json({ ok: true, sync: historySyncOrchestrator.snapshot() });
});

router.post('/sync/history/stop', requirePerm('whatsapp.manage'), async (req, res) => {
  const result = historySyncOrchestrator.stop();
  return res.json({ ok: true, message: result.message, sync: result.sync });
});

// Serve a stored media file — authed, content-type checked, never a direct
// static path (media lives under the storage dir, not public/).
router.get('/media/:id', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) return res.status(404).json({ message: 'Not found' });
    const [rows] = await pool.query(
      'SELECT media_path, media_mime, media_size, media_name FROM whatsapp_messages WHERE id = ? LIMIT 1',
      [id],
    );
    const row = rows?.[0];
    if (!row || !row.media_path) return res.status(404).json({ message: 'No media for this message' });
    if (!isAllowedMediaPath(row.media_path)) {
      // Legacy/spoofed row (traversal or executable extension): never served.
      return res.status(403).json({ message: 'Invalid media path' });
    }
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
    // Content-Length MUST come from the file on disk, never from the stored
    // media_size: a stored size larger than the file makes the client wait
    // for bytes that never arrive (the download hangs forever, even though
    // the server sent 200). The stored size is display-only.
    // (Found 2026-12-11: seeded rows with a wrong media_size hung the
    // inbox blob fetch for image/video/GIF/document.)
    res.set('Content-Length', String(fs.statSync(resolved).size));
    if (DOCUMENT_MIME.has(String(row.media_mime || ''))) {
      // Documents download with the sender's filename (ASCII-safe fallback:
      // the stored name is a bare filename, but a non-ASCII name still
      // needs RFC 5987 encoding or browsers mangle it).
      const rawName = String(row.media_name || '').trim() || `document.${(String(row.media_mime).split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin'}`;
      const asciiName = rawName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
      const encodedName = encodeURIComponent(rawName).replace(/'/g, '%27');
      res.set('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`);
    } else {
      res.set('Content-Disposition', 'inline');
    }
    fs.createReadStream(resolved).pipe(res);
  } catch (e) {
    next(e);
  }
});

// Serve a contact's stored profile photo — authed, same discipline as
// /media/:id: the stored path must match media/profiles/<phone>.<ext> and
// resolve inside the storage media dir (path-traversal guarded). 404 when
// the contact has no photo, 410 when the file is gone from disk. The
// browser only ever sees this route, never a WhatsApp CDN URL.
const PROFILE_PHOTO_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
router.get('/contacts/:phone/photo', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '').slice(0, 32);
    if (!phone) return res.status(404).json({ message: 'Not found' });
    const [rows] = await pool.query(
      'SELECT profile_photo_path FROM whatsapp_contacts WHERE phone = ? LIMIT 1',
      [phone],
    );
    const row = rows?.[0];
    if (!row || !row.profile_photo_path) return res.status(404).json({ message: 'No profile photo for this contact' });
    const rel = String(row.profile_photo_path);
    const m = /^media\/profiles\/\d{1,32}\.(jpg|jpeg|png|webp)$/.exec(rel);
    if (!m) return res.status(403).json({ message: 'Invalid profile photo path' });
    const storageDir = whatsappAgent.getAgentStorageDir();
    const mediaRoot = path.resolve(storageDir, 'media');
    const resolved = path.resolve(storageDir, rel);
    if (!resolved.startsWith(mediaRoot + path.sep)) {
      return res.status(403).json({ message: 'Invalid profile photo path' });
    }
    if (!fs.existsSync(resolved)) {
      return res.status(410).json({ message: 'Profile photo file no longer on disk' });
    }
    res.set('Content-Type', PROFILE_PHOTO_MIME[m[1]] || 'image/jpeg');
    res.set('Content-Length', String(fs.statSync(resolved).size));
    res.set('Content-Disposition', 'inline');
    // Profile photos change at most weekly; a short cache is safe because
    // a re-fetch writes a new file only when the picture actually changed.
    res.set('Cache-Control', 'private, max-age=3600');
    fs.createReadStream(resolved).pipe(res);
  } catch (e) {
    next(e);
  }
});

// On-demand profile-photo refresh for contacts that already existed before
// photos shipped (they get no photo from inbound messages until they
// message again). Asks the sidecar — the only place with the Baileys
// socket — to force re-fetch this contact's picture, then stores the
// returned path on the contact row. A hidden/missing photo is
// { ok:false, reason } (200), never an error: the frontend just keeps the
// initials avatar. An unknown contact gets the same { ok:false }
// contract (the frontend only checks data.ok and stays silent) — a 404
// here surfaced as a failed request for a chat that simply has no photo.
router.post('/contacts/:phone/refresh-photo', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '').slice(0, 32);
    if (!phone) return res.status(422).json({ ok: false, message: 'phone is required.' });
    const [rows] = await pool.query(
      'SELECT id FROM whatsapp_contacts WHERE phone = ? LIMIT 1',
      [phone],
    );
    if (!rows?.length) return res.json({ ok: false, phone, reason: 'no_profile_photo', message: 'Unknown contact.' });
    const result = await whatsappAgent.refreshProfilePhoto(phone);
    if (!result.ok) {
      return res.json({ ok: false, phone, reason: result.reason || result.message || 'refresh_failed' });
    }
    const rel = String(result.profile_photo_path || '');
    if (!/^media\/profiles\/\d{1,32}\.(jpg|jpeg|png|webp)$/.test(rel)) {
      return res.json({ ok: false, phone, reason: 'bad_photo_path_from_sidecar' });
    }
    await pool.query(
      'UPDATE whatsapp_contacts SET profile_photo_path = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
      [rel, phone],
    );
    return res.json({ ok: true, phone, profile_photo_path: rel, photo_url: `/api/whatsapp/contacts/${encodeURIComponent(phone)}/photo` });
  } catch (e) {
    next(e);
  }
});

module.exports = router;
