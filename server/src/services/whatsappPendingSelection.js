// WhatsApp pending product-variant selections — deterministic only
// (Phase 2.1 Phase B2.2-variant, 2026-12-09). NO AI, NO fuzzy matching,
// NO typo suggestions, NO orders. One durable row per (shop_id, phone):
// the numbered list the bot just sent and is awaiting an answer to.
//
// Lifecycle (ChatGPT Research Plan (3) prompt, binding over the audit):
//   - Created ONLY when the matcher returns ambiguous / unsafe_match:
//     the row is persisted BEFORE the list is sent, so the system never
//     sends a list it cannot map back to exact stored product IDs.
//   - A bare digit with a live pending selection resolves from the
//     STORED product ID at that option index — never a fresh search.
//   - RESERVATION (corrective pass, refines override A): the claim no
//     longer deletes the row before the pre-send gate runs: a
//     rate-limit / pause rejection used to lose a valid selection.
//     Instead a bare-number job atomically RESERVES the row
//     (conditional UPDATE pending -> reserved, one owner = the queue
//     job id; the reservation never destroys the only recoverable
//     copy), the gate / dispatch checks run, and the selection is
//     CONSUMED (conditional DELETE) at the dispatch-acceptance
//     boundary: after the gate passes and the dispatch lock is held,
//     immediately before send(). A pre-send gate rejection BEFORE
//     dispatch RELEASES the reservation back to pending when the
//     rejection is temporary (rate_limited, automation_disabled) and
//     the conversation is still eligible; after staff takeover,
//     manual pause, a superseding inquiry or expiry the row is
//     already gone (pause/takeover/supersede DELETE it), so the
//     release is a harmless no-op and NEVER restores it. The
//     reservation is short-lived processing state only: once the
//     answer is dispatched the selection is GONE, so the customer's
//     next bare number (answering "How many packs?") can never be
//     misread as another selection. The automation log is the record
//     of the resolution. A stale reservation (holder crashed or
//     wedged past the 60 s lease) is released back to pending on the
//     next read, never past expiry.
//   - The old claimSelection (atomic conditional DELETE) is kept
//     unchanged for the store tests; the engine no longer calls it.
//   - TTL is FIXED 15 minutes from the initial list send
//     (SELECTION_TTL_SECONDS, override B): an invalid-number re-show
//     never extends it. Expired selections never resolve. REPROCESSING
//     the same list (crash / lease recovery / duplicate processing)
//     REUSES the stored row: findReusableSelection returns the
//     original listed_at / expires_at and the exact product IDs and
//     displayed lines, instead of upserting a fresh window. Only a
//     genuinely new (different) inquiry creates a fresh window, via
//     createSelection. An expired row is never revived: reprocessing
//     past expiry falls back to the plain clarification, no list, no
//     fresh row.
//   - A new genuine inquiry SUPERSEDES the pending list (the row is
//     replaced by createSelection, or removed when the inquiry answers
//     directly); staff takeover / manual pause / manual send / LID
//     merge CLEARS it (clearSelection). An explicit resume never
//     resurrects a selection — the row is gone.
//   - Terminal rows: an expired row is marked 'expired' on read so a
//     late number gets the expired reply instead of the wrong "how many
//     packs?" one, and is lazily deleted once older than
//     expires_at + SELECTION_TERMINAL_RETENTION_SECONDS (24h). There is
//     no background cleanup job; none is introduced.
//
// Statuses in the table: 'pending' | 'reserved' | 'expired'. The audit's
// five-status machine (pending/selected/expired/superseded/cancelled)
// is reduced on purpose: there is NO retained 'selected' status —
// the selection is consumed (deleted) at dispatch; 'superseded' is a
// replace via createSelection's upsert; 'cancelled' is a DELETE via
// clearSelection. No reader consults a terminal row except the
// expired-reply distinction above.
//
// Timestamps are EPOCH SECONDS (INTEGER), never DATETIME strings, like
// the B1 context store. CURRENT_TIMESTAMP is used only for the audit
// columns (created_at / updated_at).
//
// Requiring this module starts NOTHING (no timers, no sends). All
// functions take a mysql2-style pool (the SQLite shim included).
'use strict';

const { normalizeInquiry } = require('./whatsappProductMatch');

// Fixed 15-minute window from the initial list send (override B).
// One named constant — the engine, store and tests all follow it.
const SELECTION_TTL_SECONDS = 15 * 60;
// Maximum options shown in one list (ChatGPT decision: 10).
const SELECTION_MAX_OPTIONS = 10;
// Terminal (expired) rows are retained this long past expiry, then
// lazily deleted on read.
const SELECTION_TERMINAL_RETENTION_SECONDS = 24 * 60 * 60;
// Reservation lease (corrective pass): a reservation held longer
// than this without reaching dispatch belongs to a holder that
// crashed or is wedged. The bound is generous on purpose — the whole
// reserve -> gate -> lock -> dispatch window is a handful of seconds
// in production (the sidecar send times out at 12 s, one retry), so
// a live holder is never stale, and a dead holder's row recovers on
// the next read. Shorter than the 120 s dispatch-lock TTL, so a
// stale reservation never outlives the lock that guards its send.
const SELECTION_RESERVATION_LEASE_SECONDS = 60;

function nowEpoch() {
  return Math.floor(Date.now() / 1000);
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  try {
    const parsed = JSON.parse(String(value));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function toRow(r) {
  if (!r) return null;
  return {
    shop_id: Number(r.shop_id),
    phone: String(r.phone),
    product_ids: parseJsonArray(r.product_ids).map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0),
    display_lines: parseJsonArray(r.display_lines).map((s) => String(s)),
    inquiry: String(r.inquiry ?? ''),
    matched_query: r.matched_query === null || r.matched_query === undefined ? null : String(r.matched_query),
    requested_quantity: r.requested_quantity === null || r.requested_quantity === undefined ? null : Number(r.requested_quantity),
    requested_unit: r.requested_unit === null || r.requested_unit === undefined ? null : String(r.requested_unit),
    requested_unit_word: r.requested_unit_word === null || r.requested_unit_word === undefined ? null : String(r.requested_unit_word),
    total_candidates: r.total_candidates === null || r.total_candidates === undefined ? 0 : Number(r.total_candidates),
    list_message_id: r.list_message_id === null || r.list_message_id === undefined ? null : Number(r.list_message_id),
    status: String(r.status ?? 'pending'),
    reserved_by: r.reserved_by === null || r.reserved_by === undefined ? null : String(r.reserved_by),
    reserved_at: r.reserved_at === null || r.reserved_at === undefined ? null : Number(r.reserved_at),
    listed_at: Number(r.listed_at),
    expires_at: Number(r.expires_at),
    created_at: r.created_at ?? null,
    updated_at: r.updated_at ?? null,
  };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

// Read the selection for a phone, or null. A live pending row is
// returned as-is. A pending row past its (fixed) expiry is marked
// 'expired' and returned as expired — the engine then tells the
// customer the selection expired instead of answering a stale number.
// A terminal row older than expires_at + retention is lazily deleted
// and returns null. A missing table (a DB the B2.2 migration has not
// touched yet) is also null, never a throw: the engine then falls
// through to the normal pipeline instead of failing the whole job
// for a store it can live without.
async function getSelection(pool, phone, now = nowEpoch()) {
  try {
    const [rows] = await pool.query(
      'SELECT shop_id, phone, product_ids, display_lines, inquiry, matched_query, ' +
      'requested_quantity, requested_unit, requested_unit_word, total_candidates, list_message_id, ' +
      'status, reserved_by, reserved_at, listed_at, expires_at, created_at, updated_at ' +
      'FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ? LIMIT 1',
      [String(phone)],
    );
    const row = toRow(rows?.[0]);
    if (!row) return null;
    const at = Number(now);
    // Retention first: a terminal row older than expiry + 24h is gone,
    // whatever its status (a pending row that expired days ago is
    // terminal too — it must not answer "expired" forever).
    if (Number(row.expires_at) + SELECTION_TERMINAL_RETENTION_SECONDS <= at) {
      try {
        await pool.query(
          'DELETE FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ?',
          [String(phone)],
        );
      } catch { /* best-effort cleanup; the row is terminal either way */ }
      return null;
    }
    if (row.status === 'pending' || row.status === 'reserved') {
      if (Number(row.expires_at) <= at) {
        // Expiry first, for both live states: an expired reservation
        // is marked 'expired', never released back to pending (an
        // expired selection must never be revived).
        try {
          await pool.query(
            "UPDATE whatsapp_pending_selections SET status = 'expired', reserved_by = NULL, reserved_at = NULL, updated_at = CURRENT_TIMESTAMP " +
            'WHERE shop_id = 1 AND phone = ? AND status = ?',
            [String(phone), row.status],
          );
        } catch { /* best-effort; the row is expired either way */ }
        return { ...row, status: 'expired', reserved_by: null, reserved_at: null };
      }
      if (row.status === 'reserved') {
        // Stale lease: the holder crashed or is wedged — release back
        // to pending so the next bare number can still resolve. The
        // release is conditional on the exact owner + timestamp just
        // read, so a live holder that reclaimed its reservation in
        // the meantime is never disturbed; a lost race re-reads once
        // and returns the fresh state.
        const reservedAt = Number(row.reserved_at) || 0;
        if (at - reservedAt > SELECTION_RESERVATION_LEASE_SECONDS) {
          try {
            const [res] = await pool.query(
              'UPDATE whatsapp_pending_selections SET status = \'pending\', reserved_by = NULL, reserved_at = NULL, updated_at = CURRENT_TIMESTAMP ' +
              'WHERE shop_id = 1 AND phone = ? AND status = \'reserved\' AND reserved_by = ? AND reserved_at = ?',
              [String(phone), row.reserved_by, reservedAt],
            );
            if (Number(res?.affectedRows ?? res?.changes ?? 0) > 0) {
              return { ...row, status: 'pending', reserved_by: null, reserved_at: null };
            }
          } catch { /* best-effort; fall through to the re-read */ }
          try {
            const [freshRows] = await pool.query(
              'SELECT shop_id, phone, product_ids, display_lines, inquiry, matched_query, ' +
              'requested_quantity, requested_unit, requested_unit_word, total_candidates, list_message_id, ' +
              'status, reserved_by, reserved_at, listed_at, expires_at, created_at, updated_at ' +
              'FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ? LIMIT 1',
              [String(phone)],
            );
            const fresh = toRow(freshRows?.[0]);
            if (fresh) return fresh;
          } catch { /* best-effort; return the row as read */ }
        }
        // Live reservation held by another job: not pending, so the
        // caller falls through to the normal pipeline (safe direction
        // — a clarification, never a wrong selection).
        return row;
      }
    }
    return row;
  } catch (e) {
    console.error('[whatsapp-selection] getSelection failed:', e?.message || e);
    return null;
  }
}

// Create (or replace) the pending selection for a phone. Upsert on
// (shop_id, phone): a new inquiry replaces the previous list — the
// old question is superseded, never kept alongside the new one.
// The expiry is FIXED from this creation (listed_at + TTL); a later
// re-show must never call this again for the same list — it re-sends
// the stored lines without touching the row.
// Throws on DB failure — the engine catches it and falls back to
// today's plain clarification, so the throw is the caller's to
// swallow, never silent here.
async function createSelection(pool, phone, data, now = nowEpoch()) {
  const productIds = Array.isArray(data?.productIds) ? data.productIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0) : [];
  const displayLines = Array.isArray(data?.displayLines) ? data.displayLines.map((s) => String(s)) : [];
  if (!productIds.length || displayLines.length !== productIds.length) {
    throw new TypeError('createSelection requires productIds and displayLines of equal non-zero length');
  }
  const at = Number(now);
  const total = Number(data?.totalCandidates ?? productIds.length) || productIds.length;
  await pool.query(
    'INSERT INTO whatsapp_pending_selections ' +
    '(shop_id, phone, product_ids, display_lines, inquiry, matched_query, ' +
    'requested_quantity, requested_unit, requested_unit_word, total_candidates, ' +
    'status, listed_at, expires_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, \'pending\', ?, ?) ' +
    'ON DUPLICATE KEY UPDATE product_ids = VALUES(product_ids), display_lines = VALUES(display_lines), ' +
    'inquiry = VALUES(inquiry), matched_query = VALUES(matched_query), ' +
    'requested_quantity = VALUES(requested_quantity), requested_unit = VALUES(requested_unit), ' +
    'requested_unit_word = VALUES(requested_unit_word), total_candidates = VALUES(total_candidates), ' +
    'status = \'pending\', listed_at = VALUES(listed_at), expires_at = VALUES(expires_at), ' +
    'list_message_id = NULL, updated_at = CURRENT_TIMESTAMP',
    [
      String(phone),
      JSON.stringify(productIds),
      JSON.stringify(displayLines),
      String(data?.inquiry ?? ''),
      data?.matchedQuery ?? null,
      data?.requestedQuantity ?? null,
      data?.requestedUnit ?? null,
      data?.requestedUnitWord ?? null,
      total,
      at,
      at + SELECTION_TTL_SECONDS,
    ],
  );
}

// Atomically claim (consume) the pending selection. The conditional
// DELETE is the atomicity: only the claim whose statement affects 1
// row wins; every other claimant gets 0 and must fall through to the
// normal pipeline (safe direction — a clarification, never a wrong
// selection). The expiry is enforced in the same statement, so a
// row that expired between the read and the claim can never resolve.
// Returns true when this call consumed the row.
//
// KEPT UNCHANGED for the store tests (corrective pass): the engine no
// longer calls it — a claim before the pre-send gate lost valid
// selections on gate rejection. The engine reserves instead (below)
// and consumes only at dispatch acceptance.
async function claimSelection(pool, phone, now = nowEpoch()) {
  const [res] = await pool.query(
    "DELETE FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ? AND status = 'pending' AND expires_at > ?",
    [String(phone), Number(now)],
  );
  const affected = res?.affectedRows ?? res?.changes ?? 0;
  return Number(affected) > 0;
}

// ---------------------------------------------------------------------------
// Reservation lifecycle (corrective pass, Correction 1)
// ---------------------------------------------------------------------------
//
// pending --reserve--> reserved --consume--> (row deleted, at dispatch)
// pending --reserve--> reserved --release--> pending (temporary gate
// rejection, still eligible). pause / takeover / supersede DELETE the
// row in any state, so release after one of those is a no-op, never a
// restore. Expiry is enforced in every statement, so an expired row
// can never be reserved, released back to life, or consumed.
//
// `owner` is the queue job id (as text) holding the reservation. The
// same owner may reclaim its own reservation (a retry of the same job
// refreshes the lease); another owner may take it over only once the
// lease has expired (stale holder: crashed or wedged).

// Atomically reserve the pending selection for `owner`. The
// conditional UPDATE is the atomicity: only the reserve whose
// statement affects 1 row wins; every other claimant gets 0 and must
// fall through to the normal pipeline. A live reservation held by
// another owner is never stolen; a stale one (reserved_at older than
// the lease) may be taken over, and the same owner may reclaim its
// own. Returns the reserved row, or null when this call did not win
// the reservation (row gone, expired, or held live by another job).
async function reserveSelection(pool, phone, owner, now = nowEpoch()) {
  const at = Number(now);
  const ownerText = String(owner ?? '');
  if (!ownerText) return null;
  const [res] = await pool.query(
    'UPDATE whatsapp_pending_selections SET status = \'reserved\', reserved_by = ?, reserved_at = ?, updated_at = CURRENT_TIMESTAMP ' +
    'WHERE shop_id = 1 AND phone = ? AND expires_at > ? ' +
    'AND (status = \'pending\' ' +
    'OR (status = \'reserved\' AND reserved_by = ?) ' +
    'OR (status = \'reserved\' AND reserved_at <= ?))',
    [ownerText, at, String(phone), at, ownerText, at - SELECTION_RESERVATION_LEASE_SECONDS],
  );
  const affected = res?.affectedRows ?? res?.changes ?? 0;
  if (Number(affected) <= 0) return null;
  // The UPDATE established ownership; the re-read returns the row
  // for the caller. A null here means pause / takeover / supersede
  // deleted the row in the gap — treat as a lost reservation (the
  // caller falls through; safe direction).
  const row = await getSelection(pool, phone, at);
  if (!row || row.status !== 'reserved' || row.reserved_by !== ownerText) return null;
  return row;
}

// Release a reservation this owner holds, back to pending — the
// pre-send gate rejected the send for a temporary reason and the
// conversation is still eligible, so the selection survives for the
// customer's next number (or the job's retry). Conditional on the
// owner and on the row still being live: a row cleared by pause /
// takeover / supersede is already gone (no-op, never restored), and
// an expired reservation is marked 'expired' instead of revived.
// Returns true when the row is back to pending.
async function releaseSelection(pool, phone, owner, now = nowEpoch()) {
  const at = Number(now);
  const ownerText = String(owner ?? '');
  if (!ownerText) return false;
  const [res] = await pool.query(
    'UPDATE whatsapp_pending_selections SET status = \'pending\', reserved_by = NULL, reserved_at = NULL, updated_at = CURRENT_TIMESTAMP ' +
    'WHERE shop_id = 1 AND phone = ? AND status = \'reserved\' AND reserved_by = ? AND expires_at > ?',
    [String(phone), ownerText, at],
  );
  const affected = res?.affectedRows ?? res?.changes ?? 0;
  if (Number(affected) > 0) return true;
  // Not released: either already gone/consumed (fine — nothing to
  // restore) or expired while reserved. An expired reservation must
  // be marked 'expired', never left reserved past its window.
  try {
    await pool.query(
      "UPDATE whatsapp_pending_selections SET status = 'expired', reserved_by = NULL, reserved_at = NULL, updated_at = CURRENT_TIMESTAMP " +
      'WHERE shop_id = 1 AND phone = ? AND status = \'reserved\' AND reserved_by = ? AND expires_at <= ?',
      [String(phone), ownerText, at],
    );
  } catch { /* best-effort; the row is terminal either way */ }
  return false;
}

// Atomically consume the selection at the dispatch-acceptance
// boundary: after the pre-send gate passes and the dispatch lock is
// held, immediately before send(). The conditional DELETE is the
// atomicity — only the consume whose statement affects 1 row wins,
// and only for the owner that reserved it. Once consumed the row is
// GONE, so a crash after send can never leave a selection behind for
// a later bare number to re-pick, and two workers can never send two
// answers for one selection (the loser’s consume affects 0 rows and
// it must not send). Returns true when this call consumed the row.
async function consumeSelection(pool, phone, owner, now = nowEpoch()) {
  const ownerText = String(owner ?? '');
  if (!ownerText) return false;
  const [res] = await pool.query(
    "DELETE FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ? AND status = 'reserved' AND reserved_by = ? AND expires_at > ?",
    [String(phone), ownerText, Number(now)],
  );
  const affected = res?.affectedRows ?? res?.changes ?? 0;
  return Number(affected) > 0;
}

// ---------------------------------------------------------------------------
// List reuse (corrective pass, Correction 2)
// ---------------------------------------------------------------------------

function sameStringArray(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (String(a[i]) !== String(b[i])) return false;
  }
  return true;
}

// Decide what sendSelectionList should do with the stored row before
// it sends (or re-sends) a list. `data` carries the list this call
// would persist — the same shape createSelection takes. Returns:
//   { action: 'reuse', row } — the SAME list is already stored
//     (identical inquiry, matched query, product IDs in order,
//     display lines, requested quantity/unit, total): reuse it, so
//     the original listed_at / expires_at survive reprocessing.
//   { action: 'create' } — no row, or a stored row for a DIFFERENT
//     list: createSelection (fresh window) is correct — a genuinely
//     new inquiry, or the first persist of this list.
//   { action: 'none' } — the stored row is expired, or reserved by
//     another job's live selection: never revive the list and never
//     destroy a live reservation — the caller falls back to the plain
//     clarification, no list, no fresh row.
// Never throws for a missing table: null (no row) degrades to
// 'create', and createSelection's own failure still falls back to
// the plain clarification in the engine.
async function findReusableSelection(pool, phone, data, now = nowEpoch()) {
  let row = null;
  try {
    row = await getSelection(pool, phone, now);
  } catch {
    row = null;
  }
  if (!row) return { action: 'create', row: null };
  if (row.status === 'expired') return { action: 'none', row };
  if (row.status === 'reserved') return { action: 'none', row };
  if (row.status !== 'pending') return { action: 'none', row };
  const productIds = Array.isArray(data?.productIds) ? data.productIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0) : [];
  const displayLines = Array.isArray(data?.displayLines) ? data.displayLines.map((s) => String(s)) : [];
  const same =
    sameStringArray(row.product_ids, productIds) &&
    sameStringArray(row.display_lines, displayLines) &&
    String(row.inquiry ?? '') === String(data?.inquiry ?? '') &&
    String(row.matched_query ?? '') === String(data?.matchedQuery ?? '') &&
    Number(row.requested_quantity ?? null) === Number(data?.requestedQuantity ?? null) &&
    String(row.requested_unit ?? '') === String(data?.requestedUnit ?? '') &&
    String(row.requested_unit_word ?? '') === String(data?.requestedUnitWord ?? '') &&
    Number(row.total_candidates ?? 0) === Number(data?.totalCandidates ?? productIds.length);
  return same ? { action: 'reuse', row } : { action: 'create', row };
}

// Drop the selection for a phone (staff takeover / manual pause /
// manual send / LID merge). Never throws for a missing row. The row
// is DELETED, not marked — an explicit resume can never resurrect it.
async function clearSelection(pool, phone) {
  await pool.query(
    'DELETE FROM whatsapp_pending_selections WHERE shop_id = 1 AND phone = ?',
    [String(phone)],
  );
}

// A genuine new product inquiry supersedes the pending list. The
// replacement list (if any) is created by createSelection afterwards;
// this just removes the old question. Same statement as
// clearSelection — kept as a named function so the call sites read
// as intent, not mechanics.
async function supersedeSelection(pool, phone) {
  return clearSelection(pool, phone);
}

// Record the sent list's message correlation (best-effort, only
// while the row is still pending — a claimed/cleared row is gone
// and must not be recreated by this update). Returns true when a
// pending row was updated.
async function setListMessageId(pool, phone, messageId) {
  if (messageId === null || messageId === undefined) return false;
  const [res] = await pool.query(
    'UPDATE whatsapp_pending_selections SET list_message_id = ?, updated_at = CURRENT_TIMESTAMP ' +
    "WHERE shop_id = 1 AND phone = ? AND status = 'pending'",
    [Number(messageId), String(phone)],
  );
  const affected = res?.affectedRows ?? res?.changes ?? 0;
  return Number(affected) > 0;
}

// ---------------------------------------------------------------------------
// Bare option number (pure — no I/O, no catalogue access)
// ---------------------------------------------------------------------------

// A bare standalone number (digits only, after normalisation):
// '2' / '02' / '2.' / '#2' -> 2. Anything else — '2 packs', 'two',
// '2.5', '' — is NOT an option pick and returns null, so the normal
// pipeline handles it. Number words are NOT selections in v1. The
// range check (1..N shown options) is the engine's job, not this
// helper's: 0 and out-of-range numbers still reach the engine as
// "invalid option" re-shows instead of being silently dropped.
const BARE_NUMBER_RE = /^\d+$/;

function parseBareOptionNumber(text) {
  const normalized = normalizeInquiry(text);
  if (!normalized || !BARE_NUMBER_RE.test(normalized)) return null;
  const n = Number(normalized);
  if (!Number.isFinite(n)) return null;
  return n;
}

module.exports = {
  SELECTION_TTL_SECONDS,
  SELECTION_MAX_OPTIONS,
  SELECTION_TERMINAL_RETENTION_SECONDS,
  SELECTION_RESERVATION_LEASE_SECONDS,
  nowEpoch,
  getSelection,
  createSelection,
  claimSelection,
  reserveSelection,
  releaseSelection,
  consumeSelection,
  findReusableSelection,
  clearSelection,
  supersedeSelection,
  setListMessageId,
  parseBareOptionNumber,
};
