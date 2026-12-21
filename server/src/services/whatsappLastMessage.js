// Denormalized last-message fields on whatsapp_contacts (Perf Batch 4,
// audit M10). GET /conversations used to run 8 correlated subqueries
// (last body/type/direction/status/timestamp/id + 2 counts) plus an
// EXISTS for EVERY contact before LIMIT 500 — 58-84 ms at 2k contacts /
// 30k messages, scaling with total contacts on every inbox poll.
//
// The same values now live on the contact row and are recomputed for
// the ONE affected contact after every message mutation (ingest,
// history sync, edit/revoke/receipt, media backfill, outbound record,
// chat clear/delete, LID merge). Recompute-from-source (not incremental
// +/-) is deliberate: edits, revokes, status changes and out-of-order
// history rows can never drift the denormalized copy away from what
// the old query would have returned — the refresh IS the old query,
// scoped to one phone and served by whatsapp_messages_phone_ts_idx.
//
// Semantics copied exactly from the old conversations query:
// - "last" = newest message with message_type <> 'reaction', ordered
//   by message_timestamp DESC, id DESC (deleted_at rows still count —
//   the old query never filtered them, so neither does this).
// - message_count counts non-reaction rows; inbound_count counts ALL
//   inbound rows (reactions included — again, as the old query did).
// - has_messages = any row at all (the old EXISTS listing rule: a
//   reaction-only chat still lists, with null last_* fields).
//
// Primary path is the migration (2026-12-21-whatsapp-last-message-
// denorm.sql, both dialects, + both fresh schemas, backfill included).
// ensureLastMessageColumns() is the same belt-and-braces runtime ensure
// as the read-watermark / full-feature columns in routes/whatsapp.js,
// for a DB restored from an older backup that never re-ran migrate:
// add the columns, backfill, and heal any contact whose stored copy is
// behind its newest message. Cached promise, only success is cached,
// never throws.
const { pool } = require('../db');

// [column, type] — spellings accepted by both MySQL and SQLite (the
// SQLite shim translates BIGINT to INTEGER in ALTER, as elsewhere).
const LAST_MESSAGE_COLUMNS = [
  ['last_body', 'TEXT NULL'],
  ['last_message_type', 'VARCHAR(32) NULL'],
  ['last_direction', 'VARCHAR(16) NULL'],
  ['last_status', 'VARCHAR(32) NULL'],
  ['last_message_timestamp', 'BIGINT NULL'],
  ['last_message_id', 'BIGINT NULL'],
  ['message_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['inbound_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['has_messages', 'INTEGER NOT NULL DEFAULT 0'],
];

// One-contact recompute. Two indexed lookups + one UPDATE; the counts
// aggregate rides the same (phone, message_timestamp) index range.
async function refreshContactLastMessage(queryable, phone) {
  if (!phone) return;
  const [latestRows] = await queryable.query(
    "SELECT id, body, message_type, direction, status, message_timestamp FROM whatsapp_messages WHERE phone = ? AND message_type <> 'reaction' ORDER BY message_timestamp DESC, id DESC LIMIT 1",
    [phone],
  );
  const [countRows] = await queryable.query(
    "SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN message_type <> 'reaction' THEN 1 ELSE 0 END), 0) AS message_count, COALESCE(SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END), 0) AS inbound_count FROM whatsapp_messages WHERE phone = ?",
    [phone],
  );
  const latest = latestRows?.[0] || null;
  const counts = countRows?.[0] || {};
  await queryable.query(
    'UPDATE whatsapp_contacts SET last_body = ?, last_message_type = ?, last_direction = ?, last_status = ?, last_message_timestamp = ?, last_message_id = ?, message_count = ?, inbound_count = ?, has_messages = ? WHERE phone = ?',
    [
      latest ? (latest.body ?? null) : null,
      latest ? (latest.message_type ?? null) : null,
      latest ? (latest.direction ?? null) : null,
      latest ? (latest.status ?? null) : null,
      latest ? Number(latest.message_timestamp) : null,
      latest ? Number(latest.id) : null,
      Number(counts.message_count) || 0,
      Number(counts.inbound_count) || 0,
      Number(counts.total) > 0 ? 1 : 0,
      phone,
    ],
  );
}

// Refresh every distinct phone in a batch (history sync touches up to
// 500 chats) with ONE bulk recompute statement per chunk — the backfill
// UPDATE scoped by WHERE phone IN (...), so the correlated subqueries
// run only for the touched contacts, once per batch instead of on
// every inbox poll. Sequential chunks on purpose: the caller may hold
// a transaction connection (SQLite single writer).
async function refreshContactsLastMessage(queryable, phones) {
  const distinct = [...new Set((phones || []).filter(Boolean))];
  for (let i = 0; i < distinct.length; i += 200) {
    const chunk = distinct.slice(i, i + 200);
    await queryable.query(
      `${BACKFILL_SQL} WHERE phone IN (${chunk.map(() => '?').join(', ')})`,
      chunk,
    );
  }
}

// Edit/revoke/receipt/reaction/media-backfill events key on
// provider_message_id alone; resolve the owning phone(s) AFTER the
// mutation and recompute. (Phone never changes in those updates, so
// resolving after is equivalent.) Unknown id = no rows = no-op, same
// as the mutation itself.
async function refreshContactByProviderId(queryable, providerMessageId) {
  if (!providerMessageId) return;
  const [rows] = await queryable.query(
    'SELECT DISTINCT phone FROM whatsapp_messages WHERE provider_message_id = ?',
    [providerMessageId],
  );
  await refreshContactsLastMessage(queryable, (rows || []).map((r) => r.phone));
}

// Full backfill — the old conversations subqueries, run once. Used by
// the runtime ensure when the columns were just added; the migration
// files carry the identical statement for the install path.
const BACKFILL_SQL =
  'UPDATE whatsapp_contacts SET ' +
  "last_body = (SELECT m.body FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1), " +
  "last_message_type = (SELECT m.message_type FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1), " +
  "last_direction = (SELECT m.direction FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1), " +
  "last_status = (SELECT m.status FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1), " +
  "last_message_timestamp = (SELECT m.message_timestamp FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1), " +
  "last_message_id = (SELECT m.id FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1), " +
  "message_count = (SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction'), " +
  "inbound_count = (SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.direction = 'inbound'), " +
  'has_messages = CASE WHEN EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone) THEN 1 ELSE 0 END';

// Drift heal, once per process: a contact whose newest non-reaction
// message is not the stored last_message_id (or that has messages but
// has_messages = 0) gets recomputed. Covers rows written while the
// columns did not exist / a restored backup; steady-state ingest keeps
// the copy exact, so this normally matches nothing. The id comparison
// is a cheap indexed probe per contact, once — not per poll.
async function healStaleContacts() {
  const [rows] = await pool.query(
    'SELECT c.phone FROM whatsapp_contacts c WHERE ' +
    '(c.has_messages = 0 AND EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.phone = c.phone)) OR ' +
    "EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.phone = c.phone AND m.message_type <> 'reaction' AND m.id > COALESCE(c.last_message_id, 0))",
  );
  await refreshContactsLastMessage(pool, (rows || []).map((r) => r.phone));
  return (rows || []).length;
}

let lastMessageColsReady = null;
function ensureLastMessageColumns() {
  if (!lastMessageColsReady) {
    lastMessageColsReady = (async () => {
      const probe = () => pool.query(
        'SELECT last_body, last_message_type, last_direction, last_status, last_message_timestamp, last_message_id, message_count, inbound_count, has_messages FROM whatsapp_contacts LIMIT 1');
      let added = false;
      try {
        await probe();
      } catch {
        for (const [col, type] of LAST_MESSAGE_COLUMNS) {
          try {
            await pool.query(`ALTER TABLE whatsapp_contacts ADD COLUMN ${col} ${type}`);
            added = true;
          } catch { /* already exists / no table */ }
        }
      }
      try {
        await probe();
      } catch {
        lastMessageColsReady = null;
        return false;
      }
      try {
        if (added) await pool.query(BACKFILL_SQL);
        else await healStaleContacts();
      } catch { /* unmigrated messages table — refresh callers fail as before */ }
      return true;
    })().catch(() => { lastMessageColsReady = null; return false; });
  }
  return lastMessageColsReady;
}

module.exports = {
  LAST_MESSAGE_COLUMNS,
  BACKFILL_SQL,
  ensureLastMessageColumns,
  refreshContactLastMessage,
  refreshContactsLastMessage,
  refreshContactByProviderId,
};
