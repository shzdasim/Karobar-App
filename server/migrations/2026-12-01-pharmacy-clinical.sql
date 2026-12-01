-- Pharmacy Clinical migration — 2026-12-01
-- Mirrors the .NET Windows app (Karobar.Core Entities Product / Setting;
-- SaleInvoiceController dosage + prescription endpoints).
--
-- RUN ONCE against an existing DB:
--   mysql -uroot karobar < server/migrations/2026-12-01-pharmacy-clinical.sql
-- (Also append the matching CREATE TABLE column lines to server/schema.sql so a
-- fresh install gets them; schema.sql itself is not touched by this file.)
--
-- NOTES
-- * Node's `settings` table is a single wide row (id = 1), NOT a key/value
--   table, so the clinical settings are columns on that row — exactly like
--   .NET's Setting entity (enable_dosage_stickers, etc.). There are no
--   "settings seed rows" to insert; the column DEFAULTs are the seeds and
--   .NET defaults all four flags to true when the setting row is missing.
-- * dosage_sticker_config is a MySQL JSON column. mysql2 parses JSON columns
--   into objects automatically, so GET /api/settings returns it as an object.
--   The .NET default config (see resources/js/components/settings/
--   PharmacyClinicalSetting.jsx DEFAULT_STICKER_CONFIG) is applied
--   client-side when the column is NULL.

-- (a) Product clinical metadata
ALTER TABLE products
  ADD COLUMN drug_schedule VARCHAR(255) NULL DEFAULT 'otc' AFTER narcotic,
  ADD COLUMN default_dosage VARCHAR(255) NULL AFTER drug_schedule,
  ADD COLUMN requires_cold_chain TINYINT(1) NOT NULL DEFAULT 0 AFTER default_dosage;

-- (b) Clinical settings (single-row settings table, id = 1)
ALTER TABLE settings
  ADD COLUMN enable_dosage_stickers TINYINT(1) NOT NULL DEFAULT 1 AFTER legal_accepted_version,
  ADD COLUMN enable_prescription_attachments TINYINT(1) NOT NULL DEFAULT 1 AFTER enable_dosage_stickers,
  ADD COLUMN enable_drug_interaction_warnings TINYINT(1) NOT NULL DEFAULT 1 AFTER enable_prescription_attachments,
  ADD COLUMN enable_cold_chain_log TINYINT(1) NOT NULL DEFAULT 1 AFTER enable_drug_interaction_warnings,
  ADD COLUMN dosage_sticker_config JSON NULL AFTER enable_cold_chain_log;

-- (c) Per-line dosage instructions (written by PUT /api/sale-invoices/:id/dosages)
ALTER TABLE sale_invoice_items
  ADD COLUMN dosage_instruction VARCHAR(255) NULL AFTER expiry;

-- (d) Prescription scan attachment on the sale invoice
-- (.NET stores the file under storage/prescriptions/; the Node multipart
-- middleware stores uploads under public/storage/uploads/ and the URL is
-- /storage/<path>, so the column just holds the relative path.)
ALTER TABLE sale_invoices
  ADD COLUMN prescription_image_path VARCHAR(255) NULL AFTER doctor_name,
  ADD COLUMN prescription_no VARCHAR(255) NULL AFTER prescription_image_path;
