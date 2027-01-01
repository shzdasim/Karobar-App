// WhatsApp CRM Phase 1 routes — minimal store + read path + minimal inbox
// (conversations list + thread read + reply via /send). The Phase 1 AI
// reply assistant (Malik, 2026-12-25) lives in services/whatsappBot.js:
// default OFF, draft-approve, Business-only; see /bot/* routes below.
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
const whatsappBot = require('../services/whatsappBot');
const whatsappBotModel = require('../services/whatsappBotModel');
const whatsappBotVoice = require('../services/whatsappBotVoice');
const {
  ensureLastMessageColumns, refreshContactLastMessage,
  refreshContactsLastMessage, refreshContactByProviderId,
} = require('../services/whatsappLastMessage');

// Denormalized last-message refresh (Perf Batch 4, audit M10): recompute
// the affected contact's last_*/counts after a message mutation. Best-
// effort on the live ingest/action paths — a refresh failure must never
// dead-letter a customer message or fail a send that already happened;
// the boot-time heal in ensureLastMessageColumns() repairs any drift.
async function refreshLastMessageBestEffort(phone) {
  try { await refreshContactLastMessage(pool, phone); }
  catch (e) { console.error(`[whatsapp] last-message refresh failed for ${phone}: ${e?.message || e}`); }
}
async function refreshLastMessageByProviderBestEffort(providerMessageId) {
  try { await refreshContactByProviderId(pool, providerMessageId); }
  catch (e) { console.error(`[whatsapp] last-message refresh failed for ${providerMessageId}: ${e?.message || e}`); }
}
const { historySyncOrchestrator, pickAnchorFromDb, recordHistoryBatch } = require('../services/whatsappHistorySync');
// Product-inquiry automation (fail-safe OFF by default): queue +
// pending-selection wiring. The engine re-checks the settings flag
// fresh per job and again before sending, so wiring these routes
// can never send while whatsapp_automation_enabled is 0.
const automationQueue = require('../services/whatsappAutomationQueue');
const pendingSelection = require('../services/whatsappPendingSelection');

// Staff takeover / explicit pause: mark the contact paused and
// cancel its queued jobs. Selection clearing is done at each call
// site (manual send, pause endpoint, LID merge) so no stale
// numbered choice can act after a human takes over. Best-effort on
// a pre-automation DB: a missing column/table must never fail a
// staff send that already happened.
async function pauseAutomationForPhone(phone) {
  if (!phone) return;
  try {
    await pool.query(
      'UPDATE whatsapp_contacts SET automation_paused = 1, automation_paused_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
      [phone]);
  } catch { /* pre-automation DB */ }
  try { await automationQueue.cancelPendingForPhone(pool, phone); }
  catch { /* pre-automation DB */ }
}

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
// Legacy bot card rows (before cards were copied into media history):
// generated elegant cards under wa-bot-cards/ in public storage.
const BOT_CARD_PATH_RE = /^wa-bot-cards\/full-[A-Za-z0-9._-]+\.png$/;
function isAllowedMediaPath(p) {
  const str = String(p || '');
  if (BOT_CARD_PATH_RE.test(str)) return true;
  const m = MEDIA_PATH_RE.exec(str);
  return Boolean(m && ALLOWED_MEDIA_EXT.has(m[1].toLowerCase()));
}
function resolveStoredMediaPath(mediaPath) {
  const str = String(mediaPath || '');
  if (BOT_CARD_PATH_RE.test(str)) {
    const root = process.env.KAROBAR_STORAGE_DIR
      || path.join(__dirname, '..', '..', '..', 'public', 'storage');
    const resolved = path.resolve(root, str);
    return resolved.startsWith(path.resolve(root, 'wa-bot-cards') + path.sep)
      ? resolved : null;
  }
  const storageDir = whatsappAgent.getAgentStorageDir();
  const resolved = path.resolve(storageDir, str);
  return resolved.startsWith(path.resolve(storageDir, 'media') + path.sep)
    ? resolved : null;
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
  // A pending numbered selection keyed to either identity must not
  // survive the merge and act on the unified thread.
  try { await pendingSelection.clearSelection(conn, lidDigits); } catch { /* ignore */ }
  try { await pendingSelection.clearSelection(conn, phone); } catch { /* ignore */ }
  // The unified thread's denormalized last-message/counts now include
  // the re-keyed rows (Perf Batch 4). Same never-fail discipline as the
  // merge itself; drift heals at next boot.
  await refreshContactLastMessage(conn, phone).catch(() => {});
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

// Full-features columns (2026-12-18): starred/quoted/forwarded/view_once
// on messages; blocked/disappearing/remote_jid/is_group/is_status on
// contacts. Primary path is the migration
// (2026-12-18-whatsapp-full-features.sql, both dialects, + both schemas);
// this runtime ensure is the same belt-and-braces as the read-watermark
// one above for a DB restored from an older backup — without it the
// conversations/messages SELECTs below would 500 on the missing columns.
// Cached promise, only success is cached, never throws. INTEGER /
// VARCHAR / TEXT spellings are accepted by both MySQL and SQLite.
const FULL_FEATURE_COLUMNS = [
  ['whatsapp_messages', 'starred', 'INTEGER NOT NULL DEFAULT 0'],
  ['whatsapp_messages', 'quoted_provider_id', 'VARCHAR(128) NULL'],
  ['whatsapp_messages', 'quoted_body', 'TEXT NULL'],
  ['whatsapp_messages', 'forwarded', 'INTEGER NOT NULL DEFAULT 0'],
  ['whatsapp_messages', 'view_once', 'INTEGER NOT NULL DEFAULT 0'],
  // Status/group author (2026-12-18 tabs): status rows all share
  // phone='status', so the author must ride on the row itself or the
  // Status tab cannot group updates by person.
  ['whatsapp_messages', 'participant_phone', 'VARCHAR(32) NULL'],
  ['whatsapp_messages', 'participant_jid', 'VARCHAR(128) NULL'],
  ['whatsapp_messages', 'sender_name', 'VARCHAR(255) NULL'],
  ['whatsapp_contacts', 'blocked', 'INTEGER NOT NULL DEFAULT 0'],
  ['whatsapp_contacts', 'disappearing_seconds', 'INTEGER NULL'],
  ['whatsapp_contacts', 'remote_jid', 'VARCHAR(128) NULL'],
  ['whatsapp_contacts', 'is_group', 'INTEGER NOT NULL DEFAULT 0'],
  ['whatsapp_contacts', 'is_status', 'INTEGER NOT NULL DEFAULT 0'],
];
let fullFeatureColsReady = null;
function ensureFullFeatureColumns() {
  if (!fullFeatureColsReady) {
    fullFeatureColsReady = (async () => {
      const probe = async () => {
        await pool.query('SELECT starred, quoted_provider_id, quoted_body, forwarded, view_once, participant_phone, participant_jid, sender_name FROM whatsapp_messages LIMIT 1');
        await pool.query('SELECT blocked, disappearing_seconds, remote_jid, is_group, is_status FROM whatsapp_contacts LIMIT 1');
      };
      try { await probe(); return true; } catch { /* missing column(s) or table — try to add them */ }
      for (const [table, col, type] of FULL_FEATURE_COLUMNS) {
        try { await pool.query(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`); } catch { /* already exists / no table */ }
      }
      try {
        await probe();
        return true;
      } catch {
        fullFeatureColsReady = null;
        return false;
      }
    })().catch(() => { fullFeatureColsReady = null; return false; });
  }
  return fullFeatureColsReady;
}

// Call history (2026-12-18, Calls tab): Baileys emits `call` events
// (offer/ringing/accept/reject/timeout/terminate) but has NO call-media
// API, so Karobar can record history and reject a ringing call — never
// answer or place one. One row per call id, status updated in place.
let callsTableReady = null;
function ensureCallsTable() {
  if (!callsTableReady) {
    const sqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
    const ddl = sqlite
      ? `CREATE TABLE IF NOT EXISTS whatsapp_calls (
           id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
           shop_id INTEGER NOT NULL DEFAULT 1,
           call_id VARCHAR(128) NOT NULL,
           from_jid VARCHAR(128) NULL, phone VARCHAR(32) NULL,
           direction VARCHAR(16) NOT NULL DEFAULT 'incoming',
           is_video INTEGER NOT NULL DEFAULT 0, is_group INTEGER NOT NULL DEFAULT 0,
           status VARCHAR(32) NOT NULL DEFAULT 'offer',
           started_at INTEGER NOT NULL DEFAULT 0, ended_at INTEGER NULL,
           created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
           updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP)`
      : `CREATE TABLE IF NOT EXISTS whatsapp_calls (
           id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
           shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
           call_id VARCHAR(128) NOT NULL,
           from_jid VARCHAR(128) NULL, phone VARCHAR(32) NULL,
           direction VARCHAR(16) NOT NULL DEFAULT 'incoming',
           is_video TINYINT(1) NOT NULL DEFAULT 0, is_group TINYINT(1) NOT NULL DEFAULT 0,
           status VARCHAR(32) NOT NULL DEFAULT 'offer',
           started_at BIGINT NOT NULL DEFAULT 0, ended_at BIGINT NULL,
           created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
           updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
           UNIQUE KEY whatsapp_calls_call_id_unique (call_id),
           KEY whatsapp_calls_started_idx (started_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
    callsTableReady = (async () => {
      await pool.query(ddl);
      if (sqlite) await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_calls_call_id_unique ON whatsapp_calls (call_id)');
      return true;
    })().catch(() => { callsTableReady = null; return false; });
  }
  return callsTableReady;
}
const CALL_STATUSES = new Set(['offer', 'ringing', 'preaccept', 'accept', 'reject', 'timeout', 'terminate']);

// JID helpers (2026-12-18, groups/status): a group chat is stored under
// phone = the group JID's user-part digits, the status feed under
// phone = 'status' (status@broadcast has no digits), both with the full
// remote_jid + is_group/is_status on the contact row — so the existing
// phone-keyed conversations/messages machinery carries them unchanged.
function jidKind(jid) {
  const j = String(jid || '');
  if (j.endsWith('@g.us')) return 'group';
  if (j === 'status@broadcast') return 'status';
  if (j.endsWith('@broadcast')) return 'broadcast';
  if (j.endsWith('@newsletter')) return 'newsletter';
  return 'chat';
}
function phoneFromJid(jid) {
  const user = String(jid || '').split('@')[0].split(':')[0];
  if (user === 'status') return 'status';
  return user.replace(/\D/g, '').slice(0, 32);
}
// Escape a user search term for LIKE ... ESCAPE '!' (both dialects).
function likePattern(q) {
  return `%${String(q).replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_')}%`;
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
  if (!['message', 'receipt', 'edit', 'revoke', 'reaction', 'call'].includes(eventType)) errors.event_type = ['event_type must be "message", "receipt", "edit", "revoke", "reaction" or "call".'];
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
      selectionId: typeof body.selection_id === 'string'
        ? body.selection_id.slice(0, 200) : null,
      pushName: typeof body.push_name === 'string' ? body.push_name.slice(0, 255) : null,
      mediaPath: typeof body.media_path === 'string' ? body.media_path : null,
      mediaMime: typeof body.media_mime === 'string' ? body.media_mime : null,
      mediaSize: body.media_size === undefined || body.media_size === null ? null : Number(body.media_size),
      mediaName: typeof body.media_name === 'string' ? body.media_name.slice(0, 255) : null,
      profilePhotoPath: typeof body.profile_photo_path === 'string' ? body.profile_photo_path : null,
      status: str(body.status) || 'received',
      error: typeof body.error === 'string' ? body.error.slice(0, 500) : null,
      // Full-features inbound extras (2026-12-18): quoted reply context,
      // forwarded / view-once flags, star state, and the group/status
      // chat name (push_name in a group is the SENDER, not the chat).
      quotedProviderId: typeof body.quoted_provider_id === 'string' ? body.quoted_provider_id.slice(0, 128) : null,
      quotedBody: typeof body.quoted_body === 'string' ? body.quoted_body.slice(0, 65535) : null,
      forwarded: body.forwarded === true || body.forwarded === 1 ? 1 : 0,
      viewOnce: body.view_once === true || body.view_once === 1 ? 1 : 0,
      starred: body.starred === true || body.starred === 1 ? 1 : 0,
      chatName: typeof (body.chat_name || body.group_name) === 'string'
        ? String(body.chat_name || body.group_name).slice(0, 255) : null,
      participantPhone: str(body.participant_phone).replace(/\D+/g, '').slice(0, 32) || null,
      participantJid: typeof body.participant_jid === 'string' && body.participant_jid.length <= 128 ? body.participant_jid : null,
      // Call event extras (Calls tab).
      callId: typeof body.call_id === 'string' ? body.call_id.slice(0, 128) : null,
      callFromJid: typeof body.from_jid === 'string' && body.from_jid.length <= 128 ? body.from_jid : null,
      callStatus: CALL_STATUSES.has(str(body.call_status)) ? str(body.call_status) : 'offer',
      callIsVideo: body.is_video === true || body.is_video === 1 ? 1 : 0,
      callIsGroup: body.is_group === true || body.is_group === 1 ? 1 : 0,
      callDirection: str(body.direction) === 'outgoing' ? 'outgoing' : 'incoming',
    },
  };
}

router.post('/agent/events', async (req, res, next) => {
  try {
    if (!isSidecarKey(req)) {
      return res.status(401).json({ ok: false, message: 'Unauthorized: invalid sidecar key.' });
    }
    await ensureReadWatermarkColumns();
    await ensureLastMessageColumns();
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
      // Edit/revoke changes the preview body; reaction rows are excluded
      // from last_* but the recompute is the same cheap indexed refresh.
      if (upd?.affectedRows) await refreshLastMessageByProviderBestEffort(data.providerMessageId);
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
      if (upd?.affectedRows) await refreshLastMessageByProviderBestEffort(data.providerMessageId);
      return res.json({ ok: true, stored: true, updated: upd?.affectedRows || 0 });
    }

    if (data.eventType === 'call') {
      // Call signalling only — no media exists to answer with. Upsert by
      // call id; terminal states stamp ended_at. A missed call is an
      // incoming offer/ringing that ends in timeout/terminate unaccepted.
      if (!data.callId) return validationError(res, { call_id: ['call_id is required.'] });
      await ensureCallsTable();
      const phone = data.callFromJid ? phoneFromJid(data.callFromJid) : (data.phone || null);
      const terminal = ['reject', 'timeout', 'terminate'].includes(data.callStatus);
      const [existing] = await pool.query('SELECT id, status FROM whatsapp_calls WHERE call_id = ? LIMIT 1', [data.callId]).catch(() => [[]]);
      if (existing?.[0]) {
        await pool.query(
          'UPDATE whatsapp_calls SET status = ?, ended_at = CASE WHEN ? = 1 AND ended_at IS NULL THEN ? ELSE ended_at END, updated_at = CURRENT_TIMESTAMP WHERE call_id = ?',
          [data.callStatus, terminal ? 1 : 0, data.messageTimestamp, data.callId]);
      } else {
        await pool.query(
          'INSERT IGNORE INTO whatsapp_calls (shop_id, call_id, from_jid, phone, direction, is_video, is_group, status, started_at, ended_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [data.callId, data.callFromJid, phone || null, data.callDirection, data.callIsVideo, data.callIsGroup,
           data.callStatus, data.messageTimestamp, terminal ? data.messageTimestamp : null]);
      }
      return res.json({ ok: true, stored: true });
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
    await ensureFullFeatureColumns();
    // Groups / status / newsletters (2026-12-18): stored like any chat,
    // keyed by phone = the JID user part (group digits, or 'status'),
    // with remote_jid + is_group/is_status on the contact. push_name in
    // a group is the sender's name, never the group's — the chat name
    // comes from chat_name/group_name when the sidecar sends it.
    const kind = jidKind(data.remoteJid);
    const isGroupChat = kind === 'group';
    const isStatusChat = kind === 'status' || kind === 'broadcast' || kind === 'newsletter';
    if (isGroupChat || isStatusChat) {
      data.phone = phoneFromJid(data.remoteJid) || data.phone;
    } else if (!data.phone && data.remoteJid.endsWith('@s.whatsapp.net')) {
      data.phone = phoneFromJid(data.remoteJid);
    }
    const contactName = (isGroupChat || isStatusChat)
      ? (data.chatName || (kind === 'status' ? 'Status' : null))
      : data.pushName;
    if (data.phone && !isGroupChat && !isStatusChat) await mergeLidContact(pool, data.phone, data.remoteJid);
    if (data.phone) {
      // Contacts merge rule (2026-12-09): fill display_name only when the
      // stored name is empty — never overwrite a stored name.
      await pool.query(CONTACT_UPSERT_SQL, [data.phone, contactName]).catch(() => {});
      // Remember the authoritative remote_jid (+ group/status flags) so
      // POST /action can resolve a phone back to its JID — this is what
      // keeps LID chats and groups addressable.
      await pool.query(
        'UPDATE whatsapp_contacts SET remote_jid = ?, is_group = ?, is_status = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
        [data.remoteJid || null, isGroupChat ? 1 : 0, isStatusChat ? 1 : 0, data.phone],
      ).catch(() => {});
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
        'INSERT INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, media_name, message_timestamp, status, source, starred, quoted_provider_id, quoted_body, forwarded, view_once, participant_phone, participant_jid, sender_name) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          data.providerMessageId, data.remoteJid, data.phone, data.direction,
          data.messageType, data.body, data.mediaPath, data.mediaMime,
          data.mediaSize, data.mediaName, data.messageTimestamp,
          data.direction === 'outbound' ? 'sent' : 'received', data.source,
          data.starred, data.quotedProviderId, data.quotedBody,
          data.forwarded, data.viewOnce,
          data.participantPhone, data.participantJid, data.pushName,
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
      // Status/newsletter rows never badge; group rows do, like 1:1.
      if (data.direction === 'inbound' && data.phone && data.source !== 'history' && !isStatusChat) {
        await logUnreadRaise(pool, data.phone, `event-${data.source}`,
          `message_timestamp=${data.messageTimestamp}`, () => pool.query(
          'UPDATE whatsapp_contacts SET unread_count = unread_count + 1, updated_at = CURRENT_TIMESTAMP WHERE phone = ? AND (last_read_at IS NULL OR ? > last_read_at)',
          [data.phone, data.messageTimestamp],
        )).catch(() => {});
      }
      await refreshLastMessageBestEffort(data.phone);
      // Product-inquiry automation: enqueue live 1:1 inbound text
      // only (never group/status/broadcast/newsletter/history/media).
      // Duplicate deliveries never reach here (1062 below) and the
      // queue's UNIQUE provider key dedupes anyway. Best-effort: a
      // pre-automation DB without the queue table must not fail
      // ingest. The worker/engine stay fail-safe OFF until the
      // owner turns whatsapp_automation_enabled on.
      if (data.direction === 'inbound' && data.source !== 'history'
        && !isGroupChat && !isStatusChat && data.phone
        && data.messageType === 'text'
        && String(data.body || '').trim()) {
        try {
          await automationQueue.enqueue(pool, {
            providerMessageId: data.providerMessageId,
            phone: data.phone,
            messageId: result?.insertId || null,
          });
        } catch (e) {
          console.error(`[whatsapp-automation] enqueue failed: ${e?.message || e}`);
        }
      }
      // AI reply assistant: live 1:1 inbound text only (never groups,
      // status, history or media). Fire-and-forget so ingest latency
      // and the counter never wait on classification/model work; the
      // bot itself is default OFF and fails soft to a draft/handoff.
      if (data.direction === 'inbound' && data.source !== 'history'
        && !isGroupChat && !isStatusChat && data.phone
        && ['image', 'document'].includes(data.messageType)
        && data.mediaPath
        && ['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
          .includes(String(data.mediaMime || ''))) {
        // Prescription photo/document: bot reads it only when the
        // prescription toggle is ON (default OFF, checked inside);
        // fire-and-forget so OCR never blocks ingest/the counter.
        const incomingId = result?.insertId || null;
        setImmediate(async () => {
          try {
            const st = await whatsappAgent.getStatus().catch(() => null);
            await whatsappBot.processPrescriptionMessage({
              phone: data.phone,
              caption: data.body || '',
              providerMessageId: data.providerMessageId || null,
              incomingMessageId: incomingId,
              mediaPath: data.mediaPath,
              mediaMime: data.mediaMime || null,
              accountType: st?.account_type || 'unknown',
              remoteJid: data.remoteJid || null,
            });
          } catch (e) {
            console.error(`[whatsapp-bot] prescription process failed: ${e?.message || e}`);
          }
        });
      }
      if (data.direction === 'inbound' && data.source !== 'history'
        && !isGroupChat && !isStatusChat && data.phone
        && data.messageType === 'audio'
        && data.mediaPath
        && ['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr']
          .includes(String(data.mediaMime || ''))) {
        // Voice note: bot listens only when the voice toggle is ON
        // (default OFF, checked inside); fire-and-forget so
        // transcription never blocks ingest/the counter.
        const incomingId = result?.insertId || null;
        setImmediate(async () => {
          try {
            const st = await whatsappAgent.getStatus().catch(() => null);
            await whatsappBot.processVoiceMessage({
              phone: data.phone,
              providerMessageId: data.providerMessageId || null,
              incomingMessageId: incomingId,
              mediaPath: data.mediaPath,
              mediaMime: data.mediaMime || null,
              accountType: st?.account_type || 'unknown',
              remoteJid: data.remoteJid || null,
            });
          } catch (e) {
            console.error(`[whatsapp-bot] voice process failed: ${e?.message || e}`);
          }
        });
      }
      if (data.direction === 'inbound' && data.source !== 'history'
        && !isGroupChat && !isStatusChat && data.phone
        && (data.messageType === 'text' || data.selectionId)
        && (String(data.body || '').trim() || data.selectionId)) {
        const incomingId = result?.insertId || null;
        setImmediate(async () => {
          try {
            const st = await whatsappAgent.getStatus().catch(() => null);
            await whatsappBot.processMessage({
              phone: data.phone,
              text: data.body,
              selectionId: data.selectionId || null,
              providerMessageId: data.providerMessageId || null,
              incomingMessageId: incomingId,
              accountType: st?.account_type || 'unknown',
              businessProfile: st?.business_profile || null,
              remoteJid: data.remoteJid || null,
            });
          } catch (e) {
            console.error(`[whatsapp-bot] process failed: ${e?.message || e}`);
          }
        });
      }
      return res.json({ ok: true, stored: true, duplicate: false, id: result?.insertId || null });
    } catch (err) {
      if (err?.errno === 1062) {
        // UNIQUE provider_message_id — duplicate delivery, not an error.
        // But the redelivery may carry downloaded media the stored row
        // lacks (our outbound echo, phone-sent status): backfill it so
        // the image shows instead of a text placeholder.
        if (data.mediaPath) {
          await pool.query(
            'UPDATE whatsapp_messages SET media_path = ?, media_mime = ?, media_size = ?, media_name = ?, message_type = CASE WHEN message_type = ? OR message_type = ? THEN ? ELSE message_type END, updated_at = CURRENT_TIMESTAMP WHERE provider_message_id = ? AND media_path IS NULL',
            [data.mediaPath, data.mediaMime, data.mediaSize, data.mediaName,
             'text', 'other', data.messageType, data.providerMessageId],
          ).catch(() => {});
          await refreshLastMessageByProviderBestEffort(data.providerMessageId);
        }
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
    await ensureLastMessageColumns();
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
      // Denormalized last-message/counts for every chat this batch
      // touched (inserts + media backfills), inside the same
      // transaction — the batch and its previews land atomically or
      // not at all (Perf Batch 4, audit M10).
      await refreshContactsLastMessage(conn, messages.map((m) => m.phone));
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
    await ensureLastMessageColumns();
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
    // Business-only state, surfaced top-level as well as inside `agent`
    // (the sidecar status payload carries account_type/business_profile;
    // getStatus spreads it through). 'personal_blocked' is the agent
    // status when a personal account was unlinked.
    res.json({
      ok: true,
      agent,
      counts,
      account_type: agent?.account_type || 'unknown',
      business_profile: agent?.business_profile || null,
      personal_blocked: Boolean(agent?.personal_blocked) || agent?.status === 'personal_blocked',
    });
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
    let inboundTotal = 0;
    try {
      // Perf Batch 2: inbound_total rides along so the Topbar poll is
      // ONE request per cycle (it used to probe /messages?per_page=1
      // in parallel just for this total). Same count the messages
      // list reports as `total` for direction=inbound.
      const [rows] = await pool.query(
        'SELECT COALESCE(SUM(CASE WHEN unread_count > 0 THEN unread_count ELSE 0 END), 0) AS unread_total, ' +
        'COALESCE(SUM(CASE WHEN unread_count > 0 THEN 1 ELSE 0 END), 0) AS unread_chats, ' +
        "(SELECT COUNT(*) FROM whatsapp_messages WHERE direction = 'inbound') AS inbound_total " +
        'FROM whatsapp_contacts',
      );
      unreadTotal = Number(rows?.[0]?.unread_total || 0);
      unreadChats = Number(rows?.[0]?.unread_chats || 0);
      inboundTotal = Number(rows?.[0]?.inbound_total || 0);
      if (!rows?.length) {
        // No contacts yet: the aggregate above returns one row on
        // SQLite/MySQL, but never let an empty result hide inbound.
        const [m] = await pool.query(
          "SELECT COUNT(*) AS c FROM whatsapp_messages WHERE direction = 'inbound'");
        inboundTotal = Number(m?.[0]?.c || 0);
      }
    } catch {
      // Unmigrated DB: no contacts table yet — badge is honestly zero.
      try {
        const [m] = await pool.query(
          "SELECT COUNT(*) AS c FROM whatsapp_messages WHERE direction = 'inbound'");
        inboundTotal = Number(m?.[0]?.c || 0);
      } catch { /* messages table missing too — total stays zero */ }
    }
    res.json({
      ok: true, unread_total: unreadTotal, unread_chats: unreadChats,
      inbound_total: inboundTotal,
    });
  } catch (e) {
    next(e);
  }
});

// Minimal inbox: one row per contact that has messages, with the latest
// message + counts. The inbox page groups by phone from this list and reads
// each thread via GET /messages?phone=... — no AI, no assignment, no labels.
router.get('/conversations', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    await ensureFullFeatureColumns();
    await ensureLastMessageColumns();
    // Perf Batch 4 (audit M10): last_*/counts are denormalized on the
    // contact row (services/whatsappLastMessage.js recomputes the one
    // affected contact after every message mutation). Output shape and
    // order are identical to the old 8-correlated-subquery version;
    // has_messages carries the old EXISTS listing rule.
    const convCols = 'c.phone, c.display_name, c.profile_photo_path, c.unread_count, c.archived, c.pinned_at, c.mute_end_time, c.blocked, c.is_group, c.is_status, c.remote_jid, c.disappearing_seconds, '
      + 'c.last_body, c.last_message_type, c.last_direction, c.last_status, c.last_message_timestamp, c.last_message_id, c.message_count, c.inbound_count ';
    const convTail = 'FROM whatsapp_contacts c '
      // Group/status contacts are listed even before their first stored
      // message (e.g. a just-created group); 1:1 contacts still need a
      // message, as before.
      + 'WHERE (c.has_messages = 1 OR c.is_group = 1 OR c.is_status = 1) '
      // WhatsApp Web order: pinned first, archived last, then recency.
      + 'ORDER BY (c.pinned_at IS NOT NULL) DESC, c.pinned_at DESC, c.archived ASC, c.last_message_timestamp DESC, c.phone ASC LIMIT 500';
    let rows;
    try {
      // Automation flags: paused state + whether the latest message
      // is an automation send whose delivery is uncertain.
      [rows] = await pool.query(
        `SELECT ${convCols}, c.automation_paused, `
        + 'EXISTS (SELECT 1 FROM whatsapp_messages m '
        + 'JOIN whatsapp_automation_log l ON l.outgoing_message_id = m.id AND l.decision = \'uncertain\' '
        + 'WHERE m.id = c.last_message_id) AS last_automation_uncertain '
        + convTail);
    } catch {
      // Pre-automation DB (no column/log table): flags read as 0.
      [rows] = await pool.query(`SELECT ${convCols} ${convTail}`);
      rows = rows.map((c) => ({ ...c, automation_paused: 0, last_automation_uncertain: 0 }));
    }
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

// Product-inquiry automation state: read fresh from settings every
// time (no cache), fail-safe OFF when the column/table is absent.
router.get('/automation/state', requirePerm('whatsapp.view'), async (req, res) => {
  let enabled = false;
  try {
    const [rows] = await pool.query(
      'SELECT whatsapp_automation_enabled FROM settings WHERE id = 1 LIMIT 1');
    enabled = Number(rows?.[0]?.whatsapp_automation_enabled) === 1;
  } catch { enabled = false; }
  res.json({ ok: true, enabled });
});

// Per-conversation automation pause/resume. Pause cancels queued
// jobs and clears any pending numbered selection; resume is always
// explicit (staff send / pause never auto-resume).
router.post('/conversations/:phone/automation-pause',
  requirePerm('whatsapp.manage'), async (req, res, next) => {
    try {
      const phone = String(req.params.phone || '').replace(/\D/g, '').slice(0, 32);
      if (!phone) return validationError(res, { phone: ['phone is required.'] });
      const paused = req.body?.paused === true || req.body?.paused === 1
        || req.body?.paused === '1' || req.body?.paused === 'true';
      await pool.query(CONTACT_UPSERT_SQL, [phone, null]).catch(() => {});
      if (paused) {
        await pauseAutomationForPhone(phone);
        try { await pendingSelection.clearSelection(pool, phone); } catch { /* ignore */ }
      } else {
        try {
          await pool.query(
            'UPDATE whatsapp_contacts SET automation_paused = 0, automation_paused_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
            [phone]);
        } catch { /* pre-automation DB */ }
      }
      return res.json({ ok: true, phone, automation_paused: paused });
    } catch (e) { return next(e); }
  });

// Calls tab history (2026-12-18). Honest scope: signalling history +
// reject only; `can_call:false` tells the UI never to draw call buttons
// that cannot work through the linked-device protocol.
router.get('/calls', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    await ensureCallsTable();
    let rows = [];
    try {
      [rows] = await pool.query(
        'SELECT c.id, c.call_id, c.from_jid, c.phone, c.direction, c.is_video, c.is_group, c.status, c.started_at, c.ended_at, ' +
        'ct.display_name, ct.profile_photo_path FROM whatsapp_calls c ' +
        'LEFT JOIN whatsapp_contacts ct ON ct.phone = c.phone ' +
        'ORDER BY c.started_at DESC, c.id DESC LIMIT 200');
    } catch { rows = []; }
    const data = serialize(rows).map((c) => ({
      ...c,
      missed: c.direction === 'incoming' && ['timeout', 'terminate'].includes(c.status),
      ringing: ['offer', 'ringing', 'preaccept'].includes(c.status),
      photo_url: c.profile_photo_path && c.phone
        ? `/api/whatsapp/contacts/${encodeURIComponent(String(c.phone))}/photo` : null,
    }));
    res.json({ ok: true, can_call: false, data });
  } catch (e) { next(e); }
});

// Status tab feed (2026-12-18): last-24h status@broadcast rows grouped
// by author. Own posts (direction outbound) are "My Status". Older rows
// are expired on WhatsApp and never shown.
router.get('/status-feed', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    await ensureFullFeatureColumns();
    const since = Math.floor(Date.now() / 1000) - 24 * 3600;
    let rows = [];
    try {
      [rows] = await pool.query(
        'SELECT m.id, m.provider_message_id, m.direction, m.message_type, m.body, m.media_path, m.media_mime, ' +
        'm.message_timestamp, m.participant_phone, m.participant_jid, m.sender_name, m.reaction, ' +
        'ct.display_name, ct.profile_photo_path FROM whatsapp_messages m ' +
        'LEFT JOIN whatsapp_contacts ct ON ct.phone = m.participant_phone ' +
        "WHERE m.remote_jid = 'status@broadcast' AND m.message_timestamp >= ? AND m.deleted_at IS NULL " +
        'ORDER BY m.message_timestamp ASC, m.id ASC LIMIT 500', [since]);
    } catch { rows = []; }
    const groups = new Map();
    for (const r of serialize(rows)) {
      const mine = r.direction === 'outbound';
      const key = mine ? 'me' : (r.participant_phone || r.participant_jid || 'unknown');
      if (!groups.has(key)) {
        groups.set(key, {
          key, mine,
          phone: mine ? null : (r.participant_phone || null),
          name: mine ? 'My Status' : (r.display_name || r.sender_name || (r.participant_phone ? `+${r.participant_phone}` : 'Status')),
          photo_url: !mine && r.profile_photo_path && r.participant_phone
            ? `/api/whatsapp/contacts/${encodeURIComponent(String(r.participant_phone))}/photo` : null,
          updates: [],
        });
      }
      groups.get(key).updates.push({
        id: r.id, provider_message_id: r.provider_message_id, message_type: r.message_type,
        body: r.body, media_mime: r.media_mime, message_timestamp: r.message_timestamp,
        reaction: r.reaction || null,
        media_url: r.media_path ? `/api/whatsapp/media/${r.id}` : null,
      });
    }
    const data = [...groups.values()].sort((a, b) =>
      (b.mine - a.mine) ||
      ((b.updates[b.updates.length - 1]?.message_timestamp || 0) -
       (a.updates[a.updates.length - 1]?.message_timestamp || 0)));
    res.json({ ok: true, data });
  } catch (e) { next(e); }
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
    if (result.ok) {
      // Staff takeover safeguard: a human reply pauses automation
      // for this chat, cancels queued jobs and clears any pending
      // selection — automation must never talk over staff.
      const phone = String(b.phone || '').replace(/\D/g, '').slice(0, 32);
      await pauseAutomationForPhone(phone);
      try { await pendingSelection.clearSelection(pool, phone); } catch { /* ignore */ }
    }
    res.json({ ok: result.ok, ...result });
  } catch (e) {
    if (e.status === 422) return res.status(422).json({ ok: false, message: e.message });
    next(e);
  }
});

// ---------------------------------------------------------------------------
// Full-features actions (2026-12-18): ONE endpoint for everything the
// sidecar's POST /action can do — react/edit/star/forward, chat state
// (archive/mute/pin/clear/delete), block, disappearing, media/poll/
// location/contact sends, groups, broadcast, status, profile, privacy,
// presence, call reject, newsletters, communities. The server owns the
// allowlist, phone->JID resolution and the local DB effects; the agent
// owns the WhatsApp socket. whatsapp.manage: every action here talks to
// WhatsApp as the shop.
// ---------------------------------------------------------------------------
const WHATSAPP_ACTION_ALLOWLIST = [
  'send-text', 'react', 'edit', 'delete-everyone', 'delete-for-me',
  'forward', 'star', 'pin-message', 'chat-archive', 'chat-mute', 'chat-pin',
  'chat-clear', 'chat-delete', 'block', 'unblock', 'blocklist',
  'disappearing', 'send-media', 'send-poll', 'send-location',
  'send-contact', 'group-create', 'group-participants', 'group-subject',
  'group-description', 'group-leave', 'group-invite-code', 'group-join',
  'group-setting', 'group-metadata', 'broadcast-send', 'status-post',
  'profile-name', 'profile-status', 'profile-photo',
  'profile-photo-remove', 'privacy-get', 'privacy-set', 'presence',
  'reject-call', 'newsletter-create', 'newsletter-follow',
  'newsletter-unfollow', 'newsletter-mute', 'newsletter-unmute',
  'newsletter-react', 'community-create', 'community-leave',
  // WhatsApp Business (2026-12-18): profile/catalog/quick-replies/labels.
  // Karobar connects Business accounts only (sidecar enforces on link).
  'business-profile-get', 'business-profile-update',
  'business-cover-photo', 'business-cover-remove',
  'catalog-get', 'product-create', 'product-update', 'product-delete',
  'quick-reply-save', 'quick-reply-remove',
  'label-save', 'label-chat-add', 'label-chat-remove',
  'label-message-add', 'label-message-remove',
];
const WHATSAPP_ACTIONS = new Set(WHATSAPP_ACTION_ALLOWLIST);
// Greeting/away auto-replies are deliberately NOT implemented (standing
// no-auto-reply rule — Karobar never messages a customer on its own).
// Answered with an honest 422 here, never forwarded as a fake success.
const WHATSAPP_UNSUPPORTED_ACTIONS = {
  'greeting-message': 'Greeting auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.',
  'greeting-auto-reply': 'Greeting auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.',
  'business-greeting': 'Greeting auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.',
  'away-message': 'Away auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.',
  'away-auto-reply': 'Away auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.',
  'business-away': 'Away auto-replies are not supported in Karobar: messages are only ever sent by a person, never automatically. Use quick-reply-save for a saved reply you send yourself.',
};
// Actions that act on one stored message (need a message reference).
const MESSAGE_TARGET_ACTIONS = new Set([
  'react', 'edit', 'delete-everyone', 'delete-for-me', 'star', 'forward', 'pin-message',
  'label-message-add', 'label-message-remove',
]);

function actionBool(v, fallback) {
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'string') return !['0', 'false', 'no', ''].includes(v.toLowerCase());
  return Boolean(v);
}
function firstString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v;
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return null;
}
// A message reference may arrive as provider_message_id / message_key /
// key.id (Baileys shape), a non-numeric message_id (provider id), or a
// numeric message_id / local_message_id (our row id).
function messageRefOf(b, { allowBareId = false } = {}) {
  const provider = firstString(
    b.provider_message_id, b.target_message_id, b.target_id, b.message_key?.id, b.key?.id,
    typeof b.message_id === 'string' && !/^\d+$/.test(b.message_id) ? b.message_id : null,
  );
  let localId = null;
  for (const v of [b.local_message_id, b.message_local_id, b.message_id, allowBareId ? b.id : null]) {
    const n = Number(v);
    if (Number.isInteger(n) && n > 0 && String(v).trim() !== '') { localId = n; break; }
  }
  return { provider: provider ? provider.slice(0, 128) : null, localId };
}
async function lookupMessageRow(ref) {
  if (!ref || (!ref.provider && !ref.localId)) return null;
  try {
    const [rows] = ref.provider
      ? await pool.query(
        'SELECT id, provider_message_id, remote_jid, phone, body, message_type, media_path, media_mime, media_size, media_name FROM whatsapp_messages WHERE provider_message_id = ? LIMIT 1',
        [ref.provider])
      : await pool.query(
        'SELECT id, provider_message_id, remote_jid, phone, body, message_type, media_path, media_mime, media_size, media_name FROM whatsapp_messages WHERE id = ? LIMIT 1',
        [ref.localId]);
    return rows?.[0] || null;
  } catch { return null; }
}

// Resolve { jid, phone } for an action: explicit jid wins; a phone is
// resolved from the stored contact's remote_jid, else the latest
// message's remote_jid (the LID/group truth), else the plain PN JID.
// A target/quoted message row also supplies phone+jid when neither was
// given (react/edit/star from a thread row).
async function resolveActionTarget(b, targetMessage) {
  let jid = firstString(b.jid, b.remote_jid, b.chat_jid, b.group_jid, b.newsletter_jid, b.community_jid);
  if (jid && !jid.includes('@')) jid = null;
  if (jid) jid = jid.slice(0, 128);
  let phone = null;
  const rawPhone = firstString(b.phone, b.to, b.recipient);
  if (rawPhone && rawPhone.includes('@')) {
    if (!jid) jid = rawPhone.slice(0, 128);
  } else if (rawPhone) {
    phone = rawPhone === 'status' ? 'status' : rawPhone.replace(/\D/g, '').slice(0, 32) || null;
  }
  if (!phone && targetMessage?.phone) phone = String(targetMessage.phone);
  if (!jid && targetMessage?.remote_jid) jid = String(targetMessage.remote_jid);
  if (phone && !jid) {
    try {
      const [cRows] = await pool.query(
        'SELECT remote_jid FROM whatsapp_contacts WHERE phone = ? LIMIT 1', [phone]);
      if (cRows?.[0]?.remote_jid) jid = String(cRows[0].remote_jid);
    } catch { /* unmigrated — fall through to messages */ }
  }
  if (phone && !jid) {
    try {
      const [mRows] = await pool.query(
        'SELECT remote_jid FROM whatsapp_messages WHERE phone = ? ORDER BY message_timestamp DESC, id DESC LIMIT 1',
        [phone]);
      if (mRows?.[0]?.remote_jid) jid = String(mRows[0].remote_jid);
    } catch { /* no messages table yet */ }
  }
  if (phone && !jid) jid = phone === 'status' ? 'status@broadcast' : `${phone}@s.whatsapp.net`;
  if (jid && !phone) phone = phoneFromJid(jid) || null;
  return { jid, phone };
}

async function upsertActionContact(phone, { displayName = null, jid = null } = {}) {
  if (!phone) return null;
  await pool.query(CONTACT_UPSERT_SQL, [phone, displayName]).catch(() => {});
  if (jid) {
    const kind = jidKind(jid);
    await pool.query(
      'UPDATE whatsapp_contacts SET remote_jid = ?, is_group = CASE WHEN ? = 1 THEN 1 ELSE is_group END, is_status = CASE WHEN ? = 1 THEN 1 ELSE is_status END, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
      [jid, kind === 'group' ? 1 : 0,
       ['status', 'broadcast', 'newsletter'].includes(kind) ? 1 : 0, phone],
    ).catch(() => {});
  }
  try {
    const [rows] = await pool.query('SELECT id FROM whatsapp_contacts WHERE phone = ? LIMIT 1', [phone]);
    return rows?.[0]?.id ? Number(rows[0].id) : null;
  } catch { return null; }
}

// Persist media the UI sent as base64 (send-media / status-post /
// broadcast / forward) into the agent storage dir, in the exact layout
// the sidecar uses for inbound media (media/YYYY-MM-DD/<id>.<ext>), so
// the outbound row carries a real media_path and the thread / status
// viewer can render it. Without this the row stored message_type text
// (the UI sends kind+mime, not media_mime) with no file at all — Malik
// 2026-12-18: an image status showed only "Status update", no image.
// Returns null when there is no usable base64/mime (caller keeps the
// text row; the WhatsApp-side send already succeeded).
const MEDIA_MIME_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
  'audio/aac': 'aac', 'audio/amr': 'amr',
  'application/pdf': 'pdf', 'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'text/plain': 'txt', 'text/csv': 'csv', 'application/zip': 'zip',
};
function normalizeActionMime(raw) {
  // UI sends file.type verbatim: may carry parameters
  // ("audio/webm;codecs=opus") or be empty. Strip params, lowercase.
  return String(raw || '').split(';')[0].trim().toLowerCase();
}
function saveOutboundActionMedia(b, providerMessageId) {
  const base64 = typeof b.media_base64 === 'string' && b.media_base64
    ? b.media_base64
    : (typeof b.base64 === 'string' && b.base64 ? b.base64 : null);
  if (!base64) return null;
  let mime = normalizeActionMime(firstString(b.media_mime, b.mime_type, b.mimetype, b.mime));
  // Voice notes arrive as audio/webm (MediaRecorder) which is not in the
  // servable allow-list; the bytes are Opus-in-WebM and browsers play
  // them as audio/ogg fine. Store under ogg so the thread can play it.
  if (mime === 'audio/webm') mime = 'audio/ogg';
  if (!ALLOWED_MEDIA_MIME.has(mime)) return null;
  let buffer;
  try { buffer = Buffer.from(base64, 'base64'); } catch { return null; }
  if (!buffer.length || buffer.length > MAX_MEDIA_BYTES) return null;
  const day = new Date().toISOString().slice(0, 10);
  const safeId = String(providerMessageId || `out-${Date.now()}`)
    .replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80) || `out-${Date.now()}`;
  const fileName = `${safeId}.${MEDIA_MIME_EXT[mime]}`;
  const storageDir = whatsappAgent.getAgentStorageDir();
  const dir = path.join(storageDir, 'media', day);
  fs.mkdirSync(dir, { recursive: true });
  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, buffer, { mode: 0o600 });
  try { fs.chmodSync(fullPath, 0o600); } catch { /* best-effort */ }
  return {
    media_path: `media/${day}/${fileName}`,
    media_mime: mime,
    media_size: buffer.length,
    media_name: firstString(b.media_name, b.filename, b.file_name),
  };
}

// Insert the outbound row for a successful send-* action. INSERT IGNORE
// on the UNIQUE provider id: if the sidecar's own outbound echo event
// already stored the row, we return that row's id instead of doubling.
async function insertOutboundActionRow({ phone, jid, body, messageType, providerMessageId, quoted, forwarded = 0, viewOnce = 0, media = {} }) {
  if (!phone || !jid) return null;
  await upsertActionContact(phone, { jid });
  const mediaPath = media.media_path && isAllowedMediaPath(media.media_path) ? media.media_path : null;
  const mediaMime = media.media_mime && ALLOWED_MEDIA_MIME.has(String(media.media_mime)) ? String(media.media_mime) : null;
  const [result] = await pool.query(
    'INSERT IGNORE INTO whatsapp_messages (shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, media_name, message_timestamp, status, source, quoted_provider_id, quoted_body, forwarded, view_once) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [
      providerMessageId || null, jid, phone, 'outbound', messageType,
      body ? String(body).slice(0, 65535) : null,
      mediaPath, mediaMime,
      Number.isInteger(Number(media.media_size)) && Number(media.media_size) >= 0 ? Number(media.media_size) : null,
      typeof media.media_name === 'string' ? media.media_name.slice(0, 255) : null,
      Math.floor(Date.now() / 1000), 'sent', 'live',
      quoted?.provider || null,
      quoted?.body ? String(quoted.body).slice(0, 65535) : null,
      forwarded ? 1 : 0, viewOnce ? 1 : 0,
    ],
  );
  await refreshLastMessageBestEffort(phone);
  if (providerMessageId) {
    const row = await lookupMessageRow({ provider: providerMessageId });
    if (row) return Number(row.id);
  }
  return result?.insertId ? Number(result.insertId) : null;
}

function createdJidOf(agentResult) {
  const bags = [agentResult?.data, agentResult?.raw, agentResult?.raw?.data];
  for (const bag of bags) {
    if (!bag || typeof bag !== 'object') continue;
    const jid = firstString(bag.jid, bag.group_jid, bag.newsletter_jid, bag.community_jid, bag.chat_jid,
      typeof bag.id === 'string' && bag.id.includes('@') ? bag.id : null);
    if (jid) return jid.slice(0, 128);
  }
  return null;
}

// Local DB effects of a successful action. Best-effort by design: the
// WhatsApp-side action already happened, so a local failure is reported
// (local_error) but never turns the response into a failure. Returns
// the local row id (message or contact) when one was created/updated.
async function applyActionLocalEffects({ action, b, jid, phone, providerMessageId, targetMessage, quoted, agentResult }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const targetWhere = providerMessageId
    ? ['provider_message_id = ?', [providerMessageId]]
    : targetMessage?.id ? ['id = ?', [targetMessage.id]] : null;
  const updateTarget = async (setSql, vals) => {
    if (!targetWhere) return null;
    await pool.query(
      `UPDATE whatsapp_messages SET ${setSql}, updated_at = CURRENT_TIMESTAMP WHERE ${targetWhere[0]}`,
      [...vals, ...targetWhere[1]]);
    return targetMessage?.id ? Number(targetMessage.id) : null;
  };
  const updateContact = async (setSql, vals, { upsert = true } = {}) => {
    if (!phone) return null;
    const contactId = upsert ? await upsertActionContact(phone, { jid }) : null;
    await pool.query(
      `UPDATE whatsapp_contacts SET ${setSql}, updated_at = CURRENT_TIMESTAMP WHERE phone = ?`,
      [...vals, phone]);
    return contactId;
  };

  switch (action) {
    case 'react': {
      const emoji = firstString(b.reaction, b.emoji, b.text);
      return updateTarget('reaction = ?', [emoji ? emoji.slice(0, 64) : null]);
    }
    case 'edit': {
      const text = firstString(b.text, b.body, b.message, b.caption);
      return updateTarget('body = ?, edited_at = ?', [text ? text.slice(0, 65535) : null, nowSec]);
    }
    case 'delete-everyone':
    case 'delete-for-me':
      return updateTarget('deleted_at = ?', [nowSec]);
    case 'star':
      return updateTarget('starred = ?', [actionBool(b.starred ?? b.star, true) ? 1 : 0]);
    case 'chat-archive':
      return updateContact('archived = ?', [actionBool(b.archived ?? b.archive, true) ? 1 : 0]);
    case 'chat-pin':
      return updateContact('pinned_at = ?', [
        actionBool(b.pinned ?? b.pin, true)
          ? (Number(b.pinned_at) > 0 ? Math.floor(Number(b.pinned_at)) : nowSec)
          : null,
      ]);
    case 'chat-mute': {
      let muteEnd = null;
      if (actionBool(b.muted ?? b.mute, true)) {
        const explicit = Number(b.mute_end_time ?? b.mute_until);
        const durationSec = Number(b.duration_seconds ?? b.mute_seconds);
        const durationMs = Number(b.duration_ms);
        const duration = Number(b.duration);
        if (Number.isFinite(explicit) && explicit > 0) {
          muteEnd = Math.floor(explicit > 1e12 ? explicit / 1000 : explicit);
        } else if (Number.isFinite(durationSec) && durationSec > 0) {
          muteEnd = nowSec + Math.floor(durationSec);
        } else if (Number.isFinite(durationMs) && durationMs > 0) {
          muteEnd = nowSec + Math.floor(durationMs / 1000);
        } else if (Number.isFinite(duration) && duration !== 0) {
          // Baileys mute duration is ms; -1 means "always". A small
          // positive value is read as seconds (frontend convenience).
          muteEnd = duration < 0 ? 4102444800
            : nowSec + Math.floor(duration > 31536000 ? duration / 1000 : duration);
        } else {
          muteEnd = nowSec + 8 * 3600; // WhatsApp's shortest mute option
        }
      }
      return updateContact('mute_end_time = ?', [muteEnd]);
    }
    case 'chat-clear': {
      if (phone) await pool.query('DELETE FROM whatsapp_messages WHERE phone = ?', [phone]);
      else if (jid) await pool.query('DELETE FROM whatsapp_messages WHERE remote_jid = ?', [jid]);
      return updateContact('unread_count = 0', []);
    }
    case 'chat-delete': {
      if (phone) {
        await pool.query('DELETE FROM whatsapp_messages WHERE phone = ?', [phone]);
        await pool.query('DELETE FROM whatsapp_contacts WHERE phone = ?', [phone]);
      } else if (jid) {
        await pool.query('DELETE FROM whatsapp_messages WHERE remote_jid = ?', [jid]);
      }
      return null;
    }
    case 'block':
      return updateContact('blocked = 1', []);
    case 'unblock':
      return updateContact('blocked = 0', []);
    case 'disappearing': {
      const secs = Number(b.seconds ?? b.disappearing_seconds ?? b.duration_seconds ?? b.timer);
      return updateContact('disappearing_seconds = ?', [
        Number.isFinite(secs) && secs >= 0 ? Math.floor(secs) : null,
      ]);
    }
    case 'group-subject': {
      const subject = firstString(b.subject, b.name, b.text);
      if (!phone || !subject) return null;
      const contactId = await upsertActionContact(phone, { jid });
      await pool.query(
        'UPDATE whatsapp_contacts SET display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
        [subject.slice(0, 255), phone]);
      return contactId;
    }
    case 'group-leave':
    case 'community-leave':
    case 'newsletter-unfollow':
      // Keep the local history; the chat leaves the active list.
      return updateContact('archived = 1', []);
    case 'group-create':
    case 'community-create':
    case 'newsletter-create':
    case 'group-join': {
      const createdJid = createdJidOf(agentResult) || jid;
      if (!createdJid) return null;
      const createdPhone = phoneFromJid(createdJid);
      if (!createdPhone) return null;
      const subject = firstString(b.subject, b.name, agentResult?.data?.subject, agentResult?.raw?.subject);
      const contactId = await upsertActionContact(createdPhone, { displayName: subject, jid: createdJid });
      if (subject) {
        await pool.query(
          'UPDATE whatsapp_contacts SET display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE phone = ?',
          [subject.slice(0, 255), createdPhone]).catch(() => {});
      }
      return contactId;
    }
    case 'send-text':
    case 'send-media':
    case 'send-poll':
    case 'send-location':
    case 'send-contact':
    case 'forward':
    case 'broadcast-send':
    case 'status-post': {
      const viewOnce = actionBool(b.view_once ?? b.viewOnce, false) ? 1 : 0;
      let messageType = 'text';
      let body = firstString(b.text, b.message, b.body, b.caption);
      const hasActionMedia = Boolean(b.media_base64 || b.base64 || b.media_path);
      if (action === 'send-media' || ((action === 'status-post' || action === 'broadcast-send') && hasActionMedia)) {
        const mime = normalizeActionMime(firstString(b.media_mime, b.mime_type, b.mimetype, b.mime));
        const kind = firstString(b.media_type, b.kind, b.media_kind, b.type);
        messageType = kind === 'ptt' ? 'audio'
          : MESSAGE_TYPES.has(kind) && kind !== 'text' ? kind
          : mime.startsWith('image/') ? (mime === 'image/gif' ? 'gif' : 'image')
          : mime.startsWith('video/') ? 'video'
          : mime.startsWith('audio/') ? 'audio'
          : 'document';
      } else if (action === 'send-poll') {
        messageType = 'pollCreation';
        body = firstString(b.name, b.question, b.poll?.name, b.poll?.question, body);
      } else if (action === 'send-location') {
        messageType = 'location';
        const lat = b.latitude ?? b.lat ?? b.location?.latitude;
        const lng = b.longitude ?? b.lng ?? b.location?.longitude;
        body = firstString(b.label, b.name, b.address, b.location?.name, b.location?.address, body)
          || (lat !== undefined && lng !== undefined ? `${lat}, ${lng}` : null);
      } else if (action === 'send-contact') {
        messageType = 'contact';
        body = firstString(b.display_name, b.name, b.contact?.display_name, b.contact?.name, body);
      } else if (action === 'forward') {
        messageType = targetMessage?.message_type || 'text';
        body = body || targetMessage?.body || null;
      }
      // Save the actual bytes (status image / sent photo / voice note)
      // so our own row renders the media, not a text placeholder.
      // Forward of stored media reuses the original file instead.
      let media = null;
      try { media = saveOutboundActionMedia(b, agentResult?.message_id); } catch { media = null; }
      if (!media && action === 'forward' && targetMessage?.media_path) {
        media = {
          media_path: targetMessage.media_path,
          media_mime: targetMessage.media_mime,
          media_size: targetMessage.media_size,
          media_name: targetMessage.media_name,
        };
      }
      if (!media) {
        media = {
          media_path: b.media_path || null,
          media_mime: normalizeActionMime(firstString(b.media_mime, b.mime_type, b.mimetype, b.mime)) || null,
          media_size: b.media_size,
          media_name: firstString(b.media_name, b.filename, b.file_name),
        };
      }
      const insertOne = (toPhone, toJid) => insertOutboundActionRow({
        phone: toPhone, jid: toJid, body, messageType,
        providerMessageId: agentResult?.message_id || null,
        quoted, forwarded: action === 'forward' ? 1 : 0, viewOnce, media,
      });
      if (action === 'status-post') {
        await upsertActionContact('status', { displayName: 'Status', jid: 'status@broadcast' });
        return insertOne('status', 'status@broadcast');
      }
      if (action === 'broadcast-send') {
        const recipients = Array.isArray(b.recipients) ? b.recipients
          : Array.isArray(b.phones) ? b.phones
          : Array.isArray(b.jids) ? b.jids : null;
        if (recipients && recipients.length) {
          let firstId = null;
          for (const r of recipients.slice(0, 500)) {
            const rJid = typeof r === 'string' && r.includes('@') ? r
              : firstString(r?.jid, r?.remote_jid);
            const rPhone = rJid ? phoneFromJid(rJid)
              : String(typeof r === 'object' ? (r?.phone || '') : r).replace(/\D/g, '').slice(0, 32);
            if (!rPhone) continue;
            const id = await insertOne(rPhone, rJid || `${rPhone}@s.whatsapp.net`);
            if (firstId === null) firstId = id;
          }
          return firstId;
        }
      }
      return insertOne(phone, jid);
    }
    default:
      // blocklist, group-participants/description/invite-code/setting/
      // metadata, profile-*, privacy-*, presence, reject-call,
      // newsletter-follow/mute/unmute/react: no local row to update —
      // the agent result is the answer.
      return null;
  }
}

router.post('/action', requirePerm('whatsapp.manage'), async (req, res, next) => {
  try {
    const b = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    if (!b) return validationError(res, { body: ['Action payload must be a JSON object.'] });
    const action = typeof b.action === 'string' ? b.action.trim() : '';
    if (WHATSAPP_UNSUPPORTED_ACTIONS[action]) {
      return res.status(422).json({ ok: false, action, message: WHATSAPP_UNSUPPORTED_ACTIONS[action] });
    }
    if (!WHATSAPP_ACTIONS.has(action)) {
      return validationError(res, { action: [`action must be one of: ${WHATSAPP_ACTION_ALLOWLIST.join(', ')}.`] });
    }
    const targetRef = messageRefOf(b, { allowBareId: MESSAGE_TARGET_ACTIONS.has(action) });
    if (MESSAGE_TARGET_ACTIONS.has(action) && !targetRef.provider && !targetRef.localId) {
      return validationError(res, { message_id: [`message_id (or provider_message_id) is required for ${action}.`] });
    }
    if (action === 'send-text' && !firstString(b.text, b.message, b.body, b.caption)) {
      return validationError(res, { text: ['text is required for send-text.'] });
    }
    if (action === 'group-create' && !firstString(b.subject, b.name)) {
      return validationError(res, { subject: ['subject is required for group-create.'] });
    }
    await ensureFullFeatureColumns();
    const targetMessage = await lookupMessageRow(targetRef);
    const providerMessageId = targetRef.provider || targetMessage?.provider_message_id || null;
    // Quoted reply context (reply_to may be a local id, a provider id,
    // or an object carrying either).
    let quoted = null;
    const replyRaw = b.reply_to ?? b.reply_to_id ?? b.quoted_id ?? null;
    if (replyRaw !== null && replyRaw !== undefined && replyRaw !== '') {
      const replyRef = typeof replyRaw === 'object'
        ? messageRefOf({ ...replyRaw, message_id: replyRaw.message_id ?? replyRaw.id })
        : messageRefOf({ message_id: replyRaw });
      const quotedRow = await lookupMessageRow(replyRef);
      quoted = {
        provider: replyRef.provider || quotedRow?.provider_message_id || null,
        body: firstString(b.quoted_body, quotedRow?.body),
      };
    } else if (b.quoted_provider_id || b.quoted_body) {
      quoted = {
        provider: firstString(b.quoted_provider_id),
        body: firstString(b.quoted_body),
      };
    }
    const { jid, phone } = await resolveActionTarget(b, targetMessage);
    // Forward the caller's payload untouched apart from the resolved
    // addressing fields — the agent contract owns the rest.
    const payload = { ...b, action };
    if (jid) { payload.jid = jid; payload.remote_jid = jid; }
    if (phone) payload.phone = phone;
    if (providerMessageId) payload.provider_message_id = providerMessageId;
    if (quoted?.provider) payload.quoted_provider_id = quoted.provider;
    if (quoted?.body) payload.quoted_body = quoted.body;

    // Forward of stored media: UI sends media_id (our row id); resolve to
    // base64 from the agent storage dir so the sidecar can re-send it.
    if (action === 'forward' && b.media_id && !payload.media_base64) {
      try {
        const [mRows] = await pool.query('SELECT media_path, media_mime, media_name, message_type, body FROM whatsapp_messages WHERE id = ? LIMIT 1', [Number(b.media_id)]);
        const m = mRows?.[0];
        if (m?.media_path && isAllowedMediaPath(m.media_path)) {
          const resolved = resolveStoredMediaPath(m.media_path);
          if (resolved && fs.existsSync(resolved)) {
            payload.media_base64 = fs.readFileSync(resolved).toString('base64');
            payload.media_kind = ['image','video','audio','document','sticker','gif'].includes(m.message_type) ? m.message_type : 'document';
            payload.mime = m.media_mime || payload.mime;
            payload.filename = m.media_name || payload.filename;
            if (!payload.caption && m.body) payload.caption = m.body;
          }
        }
      } catch { /* fall through: agent 422s honestly if nothing to forward */ }
    }
    const result = await whatsappAgent.agentAction(payload);
    if (!result.ok) {
      const status = Number(result.status) >= 400 && Number(result.status) <= 599
        ? Number(result.status) : 422;
      return res.status(status).json({
        ok: false, action, message: result.message || 'WhatsApp action failed.',
        data: result.data ?? null,
      });
    }
    let localId = null;
    let localError = null;
    try {
      localId = await applyActionLocalEffects({
        action, b, jid, phone, providerMessageId, targetMessage, quoted,
        agentResult: result,
      });
      // Edit/delete-everyone/delete-for-me/chat-clear change the
      // denormalized preview/counts; send-* already refreshed inside
      // insertOutboundActionRow (this second refresh is one indexed
      // recompute, kept for uniformity across actions).
      await ensureLastMessageColumns();
      for (const p of new Set([phone, targetMessage?.phone].filter(Boolean))) {
        await refreshLastMessageBestEffort(String(p));
      }
    } catch (e) {
      localError = String(e?.message || e);
      console.error(`[whatsapp] action ${action} succeeded on WhatsApp but local effect failed: ${localError}`);
    }
    if (action === 'send-text' && phone) {
      // Same staff-takeover safeguard as /send.
      await pauseAutomationForPhone(phone);
      try { await pendingSelection.clearSelection(pool, phone); } catch { /* ignore */ }
    }
    return res.json({
      ...(result.raw && typeof result.raw === 'object' ? result.raw : {}),
      ok: true,
      action,
      message_id: result.message_id || null,
      data: result.data ?? null,
      local_id: localId,
      local: localId ? { id: localId } : null,
      ...(localError ? { local_error: localError } : {}),
    });
  } catch (e) {
    next(e);
  }
});

// Cross-chat search (2026-12-18): messages whose body matches, or whose
// contact's name matches, newest first, with the contact name attached.
router.get('/search', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    await ensureFullFeatureColumns();
    const { perPage, page, offset } = pageParams(req, 25, 500);
    const q = String(req.query.q || '').trim().slice(0, 200);
    if (!q) {
      return res.json({ ok: true, ...paginate(req, 0, [], perPage, page) });
    }
    const pattern = likePattern(q);
    const whereSql = "WHERE m.message_type <> \'reaction\' AND (m.body LIKE ? ESCAPE '!' OR c.display_name LIKE ? ESCAPE '!')";
    const [countRows] = await pool.query(
      `SELECT COUNT(*) AS n FROM whatsapp_messages m LEFT JOIN whatsapp_contacts c ON c.phone = m.phone ${whereSql}`,
      [pattern, pattern]);
    const total = Number(countRows?.[0]?.n || 0);
    const [rows] = await pool.query(
      'SELECT m.id, m.shop_id, m.provider_message_id, m.remote_jid, m.phone, m.direction, m.message_type, m.body, m.media_path, m.media_mime, m.media_size, m.media_name, m.message_timestamp, m.status, m.error, m.source, m.reaction, m.edited_at, m.deleted_at, m.starred, m.quoted_provider_id, m.quoted_body, m.forwarded, m.view_once, m.created_at, m.updated_at, c.display_name AS contact_name, c.display_name, c.is_group, c.is_status, c.blocked ' +
      `FROM whatsapp_messages m LEFT JOIN whatsapp_contacts c ON c.phone = m.phone ${whereSql} ` +
      'ORDER BY m.message_timestamp DESC, m.id DESC LIMIT ? OFFSET ?',
      [pattern, pattern, perPage, offset]);
    return res.json({ ok: true, ...paginate(req, total, serialize(rows), perPage, page) });
  } catch (e) {
    next(e);
  }
});

// Paginated read path — the inbox thread view reads through here
// (GET /messages?phone=<digits>), newest first.
router.get('/messages', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    await ensureFullFeatureColumns();
    const { perPage, page, offset } = pageParams(req, 25, 500) // thread pagination up to 500;
    const where = ["m.message_type <> \'reaction\'"];
    const params = [];
    if (req.query.phone) {
      // phone may be digits (1:1/group), 'status', or a full JID.
      const rawPhone = String(req.query.phone).trim();
      where.push('m.phone = ?');
      params.push(rawPhone.includes('@')
        ? phoneFromJid(rawPhone)
        : rawPhone.replace(/[^A-Za-z0-9]/g, '').slice(0, 32));
    }
    // Full-text-ish thread search (2026-12-18): q matches the body.
    if (req.query.q) {
      where.push("m.body LIKE ? ESCAPE '!'");
      params.push(likePattern(String(req.query.q).slice(0, 200)));
    }
    if (req.query.starred !== undefined && req.query.starred !== '') {
      where.push('m.starred = ?');
      params.push(['1', 'true', 'yes'].includes(String(req.query.starred).toLowerCase()) ? 1 : 0);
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
    const msgCols = 'id, shop_id, provider_message_id, remote_jid, phone, direction, message_type, body, media_path, media_mime, media_size, media_name, message_timestamp, status, error, source, reaction, edited_at, deleted_at, starred, quoted_provider_id, quoted_body, forwarded, view_once, participant_phone, participant_jid, sender_name, created_at, updated_at';
    let rows;
    try {
      // automated/automation_uncertain from the automation audit log:
      // a claimed send is automated; decision 'uncertain' also flags
      // delivery-uncertain. Staff rows claim nothing -> both 0.
      [rows] = await pool.query(
        `SELECT ${msgCols.split(', ').map((c) => `m.${c}`).join(', ')}, `
        + 'EXISTS (SELECT 1 FROM whatsapp_automation_log l WHERE l.outgoing_message_id = m.id) AS automated, '
        + "EXISTS (SELECT 1 FROM whatsapp_automation_log l WHERE l.outgoing_message_id = m.id AND l.decision = 'uncertain') AS automation_uncertain "
        + `FROM whatsapp_messages m ${whereSql} ORDER BY m.message_timestamp DESC, m.id DESC LIMIT ? OFFSET ?`,
        [...params, perPage, offset],
      );
    } catch {
      // Pre-automation DB: no log table, flags read as 0.
      [rows] = await pool.query(
        `SELECT ${msgCols} FROM whatsapp_messages `
        + `${whereSql.replace(/m\./g, '')} ORDER BY message_timestamp DESC, id DESC LIMIT ? OFFSET ?`,
        [...params, perPage, offset],
      );
      rows = rows.map((m) => ({ ...m, automated: 0, automation_uncertain: 0 }));
    }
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
    const resolved = resolveStoredMediaPath(row.media_path);
    if (!resolved) {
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

// ---------------------------------------------------------------------------
// AI reply assistant Phase 1 (2026-12-25). Draft-approve by default;
// auto-send only for ticked safe intents in auto mode. Simulate uses a
// capturing sender — it can NEVER send a real WhatsApp message.
// ---------------------------------------------------------------------------
async function botAccount() {
  const st = await whatsappAgent.getStatus().catch(() => null);
  return {
    accountType: st?.account_type || 'unknown',
    businessProfile: st?.business_profile || null,
  };
}
function botError(res, e) {
  return res.status(e.status || 500).json({ ok: false, message: e.message });
}

router.get('/bot/status', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const { accountType } = await botAccount();
    res.json({ ok: true, ...(await whatsappBot.botStatus(accountType)) });
  } catch (e) { next(e); }
});

router.get('/bot/drafts', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    const drafts = await whatsappBot.listDrafts({
      status: req.query.status || null,
      phone: req.query.phone || null,
      limit: req.query.limit || 100,
    });
    res.json({ ok: true, drafts });
  } catch (e) { next(e); }
});

router.get('/bot/audit', requirePerm('whatsapp.view'), async (req, res, next) => {
  try {
    await whatsappBot.ensureBotSchema();
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    const [rows] = await pool.query(
      `SELECT * FROM whatsapp_bot_audit ORDER BY id DESC LIMIT ${limit}`);
    res.json({ ok: true, audit: rows || [] });
  } catch (e) { next(e); }
});

// Test a message safely: same engine, capturing sender, no real send.
router.post('/bot/simulate', requirePerm('whatsapp.manage'), async (req, res) => {
  try {
    const b = req.body || {};
    const phone = String(b.phone || '').replace(/\D/g, '');
    const text = String(b.text || '').trim();
    const selectionId = typeof b.selection_id === 'string'
      ? b.selection_id.slice(0, 200) : null;
    const rxOcrLines = Array.isArray(b.prescription_ocr_lines)
      ? b.prescription_ocr_lines.slice(0, 200).map((l) => ({
        text: String(l?.text || '').slice(0, 300),
        conf: Math.max(0, Math.min(1, Number(l?.conf ?? 0.95))),
      })).filter((l) => l.text)
      : null;
    const voiceTranscript = typeof b.voice_transcript === 'string'
      ? b.voice_transcript.slice(0, 2000) : null;
    if (!phone || (!text && !selectionId && !rxOcrLines?.length
      && !voiceTranscript)) {
      return res.status(422).json({ ok: false, message: 'phone and text are required.' });
    }
    const { accountType, businessProfile } = await botAccount();
    const sent = [];
    const capturingSender = async ({ phone: p, message, cards, image, remoteJid }) => {
      if (image && b.image_fail) {
        return { ok: false, code: 'card_image_failed',
          message: 'Simulated: card image failed.' };
      }
      if (cards && b.interactive_fail) {
        return { ok: false, code: 'interactive_unsupported',
          message: 'Simulated: interactive cards unsupported.' };
      }
      sent.push({ phone: p, message, cards: cards || null,
        image: image || null, remote_jid: remoteJid || null,
        channel: image ? 'image' : cards ? 'interactive' : 'text' });
      return { ok: true, status: 'simulated',
        channel: image ? 'image' : cards ? 'interactive' : 'text',
        provider_message_id: `SIM-${sent.length}`,
        recorded_message_id: null };
    };
    if (voiceTranscript) {
      const out = await whatsappBot.processVoiceMessage({
        phone,
        transcriptOverride: {
          text: voiceTranscript,
          confidence: Math.max(0, Math.min(1,
            Number(b.voice_confidence ?? 0.9))),
          language: b.voice_language || null,
          seconds: Number(b.voice_seconds) || null,
          model: 'simulated',
        },
        providerMessageId: b.provider_message_id
          || `sim-voice-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        accountType, simulated: true,
        actorUserId: req.user?.id || null,
        sender: capturingSender,
      });
      return res.json({ ok: true, ...out, simulated_sent: sent });
    }
    if (rxOcrLines?.length) {
      const out = await whatsappBot.processPrescriptionMessage({
        phone, caption: text, ocrLines: rxOcrLines,
        providerMessageId: b.provider_message_id
          || `sim-rx-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
        accountType, simulated: true,
        actorUserId: req.user?.id || null,
        sender: capturingSender,
      });
      return res.json({ ok: true, ...out, simulated_sent: sent });
    }
    const out = await whatsappBot.processMessage({
      phone, text, selectionId,
      providerMessageId: b.provider_message_id
        || `sim-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      accountType, businessProfile, simulated: true,
      actorUserId: req.user?.id || null,
      sender: async ({ phone: p, message, cards, image, remoteJid }) => {
        if (image && b.image_fail) {
          return { ok: false, code: 'card_image_failed',
            message: 'Simulated: card image failed.' };
        }
        if (cards && b.interactive_fail) {
          return { ok: false, code: 'interactive_unsupported',
            message: 'Simulated: interactive cards unsupported.' };
        }
        sent.push({ phone: p, message, cards: cards || null,
          image: image || null, remote_jid: remoteJid || null,
          channel: image ? 'image' : cards ? 'interactive' : 'text' });
        return { ok: true, status: 'simulated',
          channel: image ? 'image' : cards ? 'interactive' : 'text',
          provider_message_id: `SIM-${sent.length}`,
          recorded_message_id: null };
      },
    });
    res.json({ ok: true, ...out, simulated_sent: sent });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/drafts/:id/approve', requirePerm('whatsapp.manage'), async (req, res) => {
  try {
    const { accountType } = await botAccount();
    const draft = await whatsappBot.approveDraft(Number(req.params.id), {
      text: req.body?.text || null, accountType,
      actorUserId: req.user?.id || null,
    });
    res.json({ ok: true, draft });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/drafts/:id/prescription-lines', requirePerm('whatsapp.manage'), async (req, res) => {
  try {
    const draft = await whatsappBot.updatePrescriptionDraft(Number(req.params.id), {
      lines: Array.isArray(req.body?.lines) ? req.body.lines.slice(0, 50) : [],
      addProductIds: Array.isArray(req.body?.add_product_ids)
        ? req.body.add_product_ids.slice(0, 20) : [],
      actorUserId: req.user?.id || null,
    });
    res.json({ ok: true, draft });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/drafts/:id/reject', requirePerm('whatsapp.manage'), async (req, res) => {
  try {
    const draft = await whatsappBot.rejectDraft(Number(req.params.id), {
      actorUserId: req.user?.id || null,
    });
    res.json({ ok: true, draft });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/drafts/:id/takeover', requirePerm('whatsapp.manage'), async (req, res) => {
  try {
    const draft = await whatsappBot.takeoverDraft(Number(req.params.id), {
      actorUserId: req.user?.id || null,
    });
    res.json({ ok: true, draft });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/conversations/:phone/takeover', requirePerm('whatsapp.manage'), async (req, res) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '');
    await whatsappBot.setTakeover(phone, true, req.user?.id || null);
    res.json({ ok: true, phone, human_takeover: true });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/conversations/:phone/resume', requirePerm('whatsapp.manage'), async (req, res) => {
  try {
    const phone = String(req.params.phone || '').replace(/\D/g, '');
    await whatsappBot.setTakeover(phone, false, req.user?.id || null);
    res.json({ ok: true, phone, human_takeover: false });
  } catch (e) { return botError(res, e); }
});

// Kill switch: immediate. Stops the model sidecar in the same request.
router.post('/bot/kill-switch', requirePerm('setting.update'), async (req, res) => {
  try {
    const on = req.body?.on === true || req.body?.on === 1 || req.body?.on === '1';
    await whatsappBot.ensureBotSchema();
    await pool.query('UPDATE settings SET wa_bot_kill_switch = ? WHERE id = 1',
      [on ? 1 : 0]);
    if (on) whatsappBotModel.stopServer();
    await whatsappBot.audit({
      event: on ? 'kill_switch_on' : 'kill_switch_off',
      actorUserId: req.user?.id || null,
    });
    const { accountType } = await botAccount();
    res.json({ ok: true, ...(await whatsappBot.botStatus(accountType)) });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/model/download', requirePerm('setting.update'), async (req, res) => {
  try {
    whatsappBotModel.startDownload();
    const settings = await whatsappBot.loadSettings();
    res.json({ ok: true, model: whatsappBotModel.status(settings.wa_bot_model_enabled) });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/model/remove', requirePerm('setting.update'), async (req, res) => {
  try {
    const out = whatsappBotModel.removeModel();
    await whatsappBot.audit({ event: 'model_removed', actorUserId: req.user?.id || null });
    const settings = await whatsappBot.loadSettings();
    res.json({ ok: true, ...out, model: whatsappBotModel.status(settings.wa_bot_model_enabled) });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/voice-model/download', requirePerm('setting.update'), async (req, res) => {
  try {
    whatsappBotVoice.startDownload();
    const settings = await whatsappBot.loadSettings();
    res.json({ ok: true, voice: whatsappBotVoice.status(settings.wa_bot_voice_enabled) });
  } catch (e) { return botError(res, e); }
});

router.post('/bot/voice-model/remove', requirePerm('setting.update'), async (req, res) => {
  try {
    const out = whatsappBotVoice.removeModel();
    await whatsappBot.audit({ event: 'voice_model_removed', actorUserId: req.user?.id || null });
    const settings = await whatsappBot.loadSettings();
    res.json({ ok: true, ...out, voice: whatsappBotVoice.status(settings.wa_bot_voice_enabled) });
  } catch (e) { return botError(res, e); }
});

router.WHATSAPP_ACTION_ALLOWLIST = WHATSAPP_ACTION_ALLOWLIST;
router.WHATSAPP_UNSUPPORTED_ACTIONS = WHATSAPP_UNSUPPORTED_ACTIONS;
module.exports = router;
