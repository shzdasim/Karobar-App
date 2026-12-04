-- Pharmacy Clinical migration — SQLite port of
-- server/migrations/2026-12-01-pharmacy-clinical.sql
-- Ported 2026-12-04 by the schema-port agent.
--
-- What changed vs the MySQL original:
-- * AFTER <col> dropped everywhere: SQLite has no column positioning
--   (new columns always append). Column order is irrelevant to the app.
-- * SQLite accepts only ONE column per ALTER TABLE statement and has NO
--   ADD COLUMN IF NOT EXISTS, so the four multi-column MySQL ALTERs
--   become 11 separate statements.
-- * TINYINT(1) -> INTEGER; JSON (dosage_sticker_config) -> TEXT;
--   VARCHAR kept as declared.
--
-- Idempotency: on a second run each ALTER raises
-- "duplicate column name: <col>" (code ERR_SQLITE_ERROR, errcode 1).
-- migrate.js must catch and ignore exactly that error (the MySQL
-- runner ignores errno 1060 "Duplicate column name" the same way).
--
-- NOTE: a fresh DB built from server/schema.sqlite.sql already contains
-- all 11 columns, so on a fresh DB every ALTER below raises
-- "duplicate column name" and is skipped by the runner. These statements
-- exist for DBs created from a pre-clinical schema.

-- (a) Product clinical metadata
ALTER TABLE products ADD COLUMN drug_schedule VARCHAR(255) NULL DEFAULT 'otc';
ALTER TABLE products ADD COLUMN default_dosage VARCHAR(255) NULL;
ALTER TABLE products ADD COLUMN requires_cold_chain INTEGER NOT NULL DEFAULT 0;

-- (b) Clinical settings (single-row settings table, id = 1)
ALTER TABLE settings ADD COLUMN enable_dosage_stickers INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN enable_prescription_attachments INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN enable_drug_interaction_warnings INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN enable_cold_chain_log INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN dosage_sticker_config TEXT NULL;

-- (c) Per-line dosage instructions (written by PUT /api/sale-invoices/:id/dosages)
ALTER TABLE sale_invoice_items ADD COLUMN dosage_instruction VARCHAR(255) NULL;

-- (d) Prescription scan attachment on the sale invoice
ALTER TABLE sale_invoices ADD COLUMN prescription_image_path VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN prescription_no VARCHAR(255) NULL;
