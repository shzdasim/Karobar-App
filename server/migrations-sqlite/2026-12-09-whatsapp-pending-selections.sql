-- WhatsApp pending product-variant selections, Phase B2.2-variant (2026-12-09):
-- SQLite port of migrations/2026-12-09-whatsapp-pending-selections.sql.
-- One durable row per (shop_id, phone): the numbered list the bot just
-- sent and is awaiting an answer to, so a bare digit ("2") resolves to
-- the EXACT stored product ID at that option index — never a fresh
-- search on the number. NO AI here: the list is built from the
-- matcher's own ambiguous/unsafe candidates, and the reply is plain
-- numbered text (the Baileys sidecar has no interactive list support).
-- - product_ids / display_lines: the SHOWN options only (max 10), in
--   displayed order, 1:1 with each other. display_lines are the exact
--   numbered lines shown ("1. NOVIDAT TABLET 250MG (Pack of 10)"), so
--   an invalid-number re-show reproduces the same list verbatim.
-- - inquiry / matched_query: the original normalized inquiry and the
--   matcher's matched query (for the list header + audit).
-- - requested_quantity / requested_unit / requested_unit_word: the
--   original parsed quantity, if any (e.g. "Novidat 2 packs" -> list
--   -> "2" still prices 2 packs of the chosen variant). The unit WORD
--   is stored too, so a strip request is never silently re-priced as
--   units. NULL when the inquiry asked for no quantity.
-- - total_candidates: the full ambiguous count (e.g. 49 for KEUNE),
--   so the re-show can reproduce the overflow line ("Showing 10 of 49
--   products...") — the stored IDs/lines alone cannot.
-- - list_message_id: whatsapp_messages.id of the sent list, set
--   best-effort after a confirmed send (correlation only).
-- - status: 'pending' | 'expired' ONLY. There is NO retained
--   'selected' status: the claim atomically DELETEs the row, so the
--   customer's next bare number (answering "How many packs?") can
--   never be misread as another selection. Supersede replaces the row
--   (upsert); cancellation deletes it. The automation log is the audit
--   trail of resolutions.
-- - listed_at / expires_at: EPOCH SECONDS (INTEGER), never DATETIME
--   strings. Expiry is a FIXED 15-minute window from the initial list
--   send (SELECTION_TTL_SECONDS) — an invalid-number re-show never
--   extends it. Expired rows are marked 'expired' on read and lazily
--   deleted once older than expires_at + 24h.
-- Idempotent: re-running a duplicate-table/column error is ignored by
-- migrate.js (message match); tables/indexes use IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS whatsapp_pending_selections (
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  product_ids TEXT NOT NULL,
  display_lines TEXT NOT NULL,
  inquiry TEXT NOT NULL,
  matched_query VARCHAR(255) NULL,
  requested_quantity INTEGER NULL,
  requested_unit VARCHAR(16) NULL,
  requested_unit_word VARCHAR(32) NULL,
  total_candidates INTEGER NOT NULL DEFAULT 0,
  list_message_id INTEGER NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  listed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("shop_id", "phone")
);
CREATE INDEX IF NOT EXISTS whatsapp_pending_selections_expires_idx ON whatsapp_pending_selections ("expires_at");
CREATE INDEX IF NOT EXISTS whatsapp_pending_selections_status_idx ON whatsapp_pending_selections ("status");
