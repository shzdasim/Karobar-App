-- FBR fiscalization migration — SQLite port of server/migrations/2026-12-01-fbr.sql
-- Ported 2026-12-04 by server/scripts/convert-schema-to-sqlite.mjs (schema-port agent).
--
-- What changed vs the MySQL original:
-- * CREATE TABLE converted the same way as server/schema.sqlite.sql
--   (BIGINT -> INTEGER, JSON -> TEXT, DATETIME -> TEXT, AUTO_INCREMENT ->
--   INTEGER PRIMARY KEY AUTOINCREMENT, ON UPDATE -> trg_..._updated_at).
-- * ALTER TABLE ... ADD COLUMN: SQLite accepts only ONE column per
--   statement and has NO AFTER clause and NO ADD COLUMN IF NOT EXISTS,
--   so the 15 columns are 15 separate statements.
-- * NOW() is not used here (no seed rows in this migration).
--
-- Idempotency: the CREATE TABLE / CREATE INDEX / CREATE TRIGGER use
-- IF NOT EXISTS and are safe to re-run. The ALTER TABLE ADD COLUMN
-- statements are NOT: on a second run SQLite raises
-- "duplicate column name: <col>" (code ERR_SQLITE_ERROR, errcode 1).
-- migrate.js must catch and ignore exactly that error for these files
-- (the MySQL runner ignores errno 1060 "Duplicate column name" the
-- same way). Do NOT wrap the whole file in a transaction that aborts
-- on the first duplicate column — run statement-by-statement like
-- the MySQL runner does.
--
-- NOTE: a fresh DB built from server/schema.sqlite.sql already contains
-- fbr_sync_queue and all 15 settings columns, so on a fresh DB every
-- ALTER below raises "duplicate column name" and is skipped by the
-- runner. These statements exist for DBs created from a pre-FBR schema.

-- (a) Sync queue — one row per document (sale invoice or sale return).
CREATE TABLE IF NOT EXISTS fbr_sync_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  document_type VARCHAR(255) NOT NULL,
  document_id INTEGER NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  payload TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS fbr_sync_queue_document_unique ON fbr_sync_queue ("document_type", "document_id");
CREATE INDEX IF NOT EXISTS fbr_sync_queue_status_index ON fbr_sync_queue ("status");
CREATE TRIGGER IF NOT EXISTS trg_fbr_sync_queue_updated_at AFTER UPDATE ON fbr_sync_queue FOR EACH ROW BEGIN
  UPDATE fbr_sync_queue SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- (b) FBR settings (single-row settings table, id = 1).
ALTER TABLE settings ADD COLUMN fbr_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN fbr_environment VARCHAR(255) NOT NULL DEFAULT 'sandbox';
ALTER TABLE settings ADD COLUMN fbr_mode VARCHAR(255) NOT NULL DEFAULT 'digital_invoicing';
ALTER TABLE settings ADD COLUMN fbr_bearer_token TEXT NULL;
ALTER TABLE settings ADD COLUMN fbr_pos_id VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN fbr_seller_ntn VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN fbr_seller_strn VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN fbr_seller_province VARCHAR(255) NOT NULL DEFAULT 'Punjab';
ALTER TABLE settings ADD COLUMN fbr_sandbox_url VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN fbr_production_url VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN fbr_default_hs_code VARCHAR(255) NOT NULL DEFAULT '3004.9099';
ALTER TABLE settings ADD COLUMN fbr_scenario_id VARCHAR(255) NOT NULL DEFAULT 'SN001';
ALTER TABLE settings ADD COLUMN fbr_pos_fee_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN fbr_pos_fee_amount NUMERIC(15,2) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN fbr_auto_sync INTEGER NOT NULL DEFAULT 1;
