-- Vyapar print templates: business identity printed on invoices
-- (drug licence / NTN / STRN header, bank details block, payment QR
-- payload e.g. JazzCash/Easypaisa/bank string). MySQL twin of
-- migrations-sqlite/2026-12-13-print-business-settings.sql.
-- Idempotent: duplicate-column errors are ignored by the migrator.
ALTER TABLE settings ADD COLUMN drug_licence_no VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN ntn_no VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN strn_no VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN bank_details TEXT NULL;
ALTER TABLE settings ADD COLUMN payment_qr_text TEXT NULL;
