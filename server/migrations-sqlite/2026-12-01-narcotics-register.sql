-- Narcotics & Controlled Drugs register — SQLite port of
-- server/migrations/2026-12-01-narcotics-register.sql
-- Ported 2026-12-04 by the schema-port agent.
--
-- What changed vs the MySQL original:
-- * The MySQL migration is migration-time only: it creates the stored
--   procedure narcotics_register_add_columns(), CALLs it, then DROPs it.
--   SQLite has no stored procedures and no information_schema, so the
--   procedure is rewritten as three plain ALTER TABLE ... ADD COLUMN
--   statements (one column per statement — SQLite accepts only one
--   column per ALTER TABLE, and has no AFTER clause and no
--   ADD COLUMN IF NOT EXISTS).
-- * VARCHAR kept as declared.
--
-- Idempotency: on a second run each ALTER raises
-- "duplicate column name: <col>" (code ERR_SQLITE_ERROR, errcode 1).
-- migrate.js must catch and ignore exactly that error (the MySQL
-- runner ignores errno 1060 "Duplicate column name" the same way).
--
-- NOTE: a fresh DB built from server/schema.sqlite.sql already contains
-- patient_cnic / patient_address / pharmacist_name on sale_invoices, so
-- on a fresh DB all three ALTERs raise "duplicate column name" and are
-- skipped by the runner. These statements exist for DBs created from a
-- pre-narcotics-register schema.

ALTER TABLE sale_invoices ADD COLUMN patient_cnic VARCHAR(50) NULL;
ALTER TABLE sale_invoices ADD COLUMN patient_address VARCHAR(500) NULL;
ALTER TABLE sale_invoices ADD COLUMN pharmacist_name VARCHAR(255) NULL;
