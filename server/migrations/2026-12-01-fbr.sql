-- FBR fiscalization migration — 2026-12-01
-- Mirrors the .NET Windows app (FbrController.cs + FbrFiscalizationEngine.cs
-- + Setting entity FBR fields) for the Node.js backend (Phase B feature 9).
--
-- RUN ONCE against an existing DB:
--   mysql -uroot karobar < server/migrations/2026-12-01-fbr.sql
-- (Also append the matching CREATE TABLE / column lines to server/schema.sql
-- so a fresh install gets them; schema.sql itself is not touched by this file.)
--
-- NOTES
-- * Node's `settings` table is a single wide row (id = 1), NOT a key/value
--   table, so the FBR settings are columns on that row — exactly like
--   .NET's Setting entity. There are no "settings seed rows" to insert; the
--   column DEFAULTs are the seeds (.NET defaults: enabled false, environment
--   "sandbox", mode "digital_invoicing", province "Punjab", HS code
--   "3004.9099", scenario "SN001", POS fee 1, auto-sync true).
-- * fbr_bearer_token is stored as a plain TEXT column, like .NET stores it
--   on the Setting entity. It must NEVER be logged or returned by an API —
--   GET /api/fbr/status-summary reports only has_fbr_bearer_token (boolean).
-- * Deliberate difference vs .NET: .NET also keeps per-invoice columns
--   (fbr_sync_status, fbr_invoice_number, fbr_qr_data, fbr_error_message,
--   fbr_usin, fbr_synced_at, fbr_response_payload) on sale_invoices /
--   sale_returns. Node does NOT add those — all sync state lives in the
--   fbr_sync_queue table below, and the sync endpoints return the queue
--   entry. Add the per-invoice columns only if a later phase needs the
--   receipt QR / FBR invoice number printed from the invoice row itself.
-- * NO live FBR call is made by the Node backend in this phase. Sync
--   endpoints record the attempt in fbr_sync_queue with status 'queued'
--   and a "FBR is not configured" message; test-connection only validates
--   the settings shape and reports live_call_made = false.

-- (a) Sync queue — one row per document (sale invoice or sale return).
--     A document is re-queued by upserting on (document_type, document_id),
--     so a re-sync bumps `attempts` instead of creating a duplicate row.
CREATE TABLE IF NOT EXISTS fbr_sync_queue (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  document_type VARCHAR(255) NOT NULL,
  document_id BIGINT UNSIGNED NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'queued',
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  payload JSON NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY fbr_sync_queue_document_unique (document_type, document_id),
  KEY fbr_sync_queue_status_index (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- (b) FBR settings (single-row settings table, id = 1).
--     Plain ADD COLUMN (no AFTER) so the migration applies regardless of
--     which earlier migrations have run.
ALTER TABLE settings
  ADD COLUMN fbr_enabled TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN fbr_environment VARCHAR(255) NOT NULL DEFAULT 'sandbox',
  ADD COLUMN fbr_mode VARCHAR(255) NOT NULL DEFAULT 'digital_invoicing',
  ADD COLUMN fbr_bearer_token TEXT NULL,
  ADD COLUMN fbr_pos_id VARCHAR(255) NULL,
  ADD COLUMN fbr_seller_ntn VARCHAR(255) NULL,
  ADD COLUMN fbr_seller_strn VARCHAR(255) NULL,
  ADD COLUMN fbr_seller_province VARCHAR(255) NOT NULL DEFAULT 'Punjab',
  ADD COLUMN fbr_sandbox_url VARCHAR(255) NULL,
  ADD COLUMN fbr_production_url VARCHAR(255) NULL,
  ADD COLUMN fbr_default_hs_code VARCHAR(255) NOT NULL DEFAULT '3004.9099',
  ADD COLUMN fbr_scenario_id VARCHAR(255) NOT NULL DEFAULT 'SN001',
  ADD COLUMN fbr_pos_fee_enabled TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN fbr_pos_fee_amount DECIMAL(15,2) NOT NULL DEFAULT 1,
  ADD COLUMN fbr_auto_sync TINYINT(1) NOT NULL DEFAULT 1;
