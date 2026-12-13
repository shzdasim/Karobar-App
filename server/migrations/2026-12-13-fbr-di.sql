-- FBR Digital Invoicing v1.12 conformance (MySQL).
-- SQLite twin: migrations-sqlite/2026-12-13-fbr-di.sql.
-- Runtime backstop: ensureFbrSchema() in server/src/routes/fbr.js adds
-- the same columns on DBs the migrator has not touched yet.
--
-- products: per-product DI item defaults (fall back to settings defaults,
-- then the header tax percentage / built-in sale type + UoM).
ALTER TABLE products ADD COLUMN hs_code VARCHAR(50) NULL;
ALTER TABLE products ADD COLUMN fbr_sale_type VARCHAR(255) NULL;
ALTER TABLE products ADD COLUMN fbr_rate VARCHAR(50) NULL;
ALTER TABLE products ADD COLUMN fbr_uom VARCHAR(100) NULL;

-- settings: DI defaults (standard-rate sale type, 18%, pieces — the
-- builder only labels a line with the default rate when the document
-- actually carries tax). Buyer defaults are NULL = unset and cover
-- walk-in/unregistered buyers with no province or registration type
-- on the customer record.
ALTER TABLE settings ADD COLUMN fbr_default_sale_type VARCHAR(255) NOT NULL DEFAULT 'Goods at standard rate (default)';
ALTER TABLE settings ADD COLUMN fbr_default_rate VARCHAR(50) NOT NULL DEFAULT '18%';
ALTER TABLE settings ADD COLUMN fbr_default_uom VARCHAR(100) NOT NULL DEFAULT 'Numbers, pieces, units';
ALTER TABLE settings ADD COLUMN fbr_default_buyer_province VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN fbr_default_buyer_registration_type VARCHAR(50) NULL;

-- Per-document FBR state. fbr_invoice_number set = fiscalised; sync is
-- idempotent and never posts such a document again. fbr_item_numbers is
-- a JSON array of the per-item FBR numbers; fbr_response is the raw
-- gateway response JSON (success or business-level rejection).
ALTER TABLE sale_invoices ADD COLUMN fbr_invoice_number VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN fbr_item_numbers TEXT NULL;
ALTER TABLE sale_invoices ADD COLUMN fbr_status VARCHAR(50) NULL;
ALTER TABLE sale_invoices ADD COLUMN fbr_error TEXT NULL;
ALTER TABLE sale_invoices ADD COLUMN fbr_synced_at DATETIME NULL;
ALTER TABLE sale_invoices ADD COLUMN fbr_response TEXT NULL;

ALTER TABLE sale_returns ADD COLUMN fbr_invoice_number VARCHAR(255) NULL;
ALTER TABLE sale_returns ADD COLUMN fbr_item_numbers TEXT NULL;
ALTER TABLE sale_returns ADD COLUMN fbr_status VARCHAR(50) NULL;
ALTER TABLE sale_returns ADD COLUMN fbr_error TEXT NULL;
ALTER TABLE sale_returns ADD COLUMN fbr_synced_at DATETIME NULL;
ALTER TABLE sale_returns ADD COLUMN fbr_response TEXT NULL;

-- Queue: persist the gateway outcome next to the payload snapshot.
-- (status also gains 'syncing' as the concurrent-claim marker; the
-- column is VARCHAR so no DDL change is needed for that.)
ALTER TABLE fbr_sync_queue ADD COLUMN fbr_invoice_number VARCHAR(255) NULL;
ALTER TABLE fbr_sync_queue ADD COLUMN response TEXT NULL;
ALTER TABLE fbr_sync_queue ADD COLUMN synced_at DATETIME NULL;
