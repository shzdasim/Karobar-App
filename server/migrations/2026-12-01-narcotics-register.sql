-- Narcotics & Controlled Drugs register (Phase B feature 8) — 2026-12-01
-- Adds the three sale_invoices columns the .NET statutory Rx / PMDC / CNIC
-- editor needs. No new tables: the register is built from the existing
-- `narcotic` flag on products plus sale/purchase/return/disposal/adjustment
-- data (see server/src/routes/narcoticsReport.js).
--
-- The backend tolerates these columns being absent (it selects NULL for
-- them until this migration is applied), but the Rx editor cannot persist
-- patient CNIC / patient address / pharmacist name without them.
-- NOTE for the coordinator: add these three columns to the sale_invoices
-- table in server/schema.sql as well, so fresh installs get them.
-- NOTE: the existing PUT /api/sale-invoices/:saleInvoice/meta endpoint
-- (server/src/routes/saleInvoices.js) also needs extending to accept
-- prescription_no, patient_cnic, patient_address and pharmacist_name;
-- it currently only updates doctor_name / doctor_id / doctor_pmdc /
-- doctor_hospital / patient_name.

-- MySQL has no ADD COLUMN IF NOT EXISTS, so each column is added only
-- when information_schema shows it missing (safe to re-run).
DELIMITER //
CREATE PROCEDURE narcotics_register_add_columns()
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
                   AND COLUMN_NAME = 'patient_cnic') THEN
    ALTER TABLE sale_invoices ADD COLUMN patient_cnic VARCHAR(50) NULL AFTER patient_name;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
                   AND COLUMN_NAME = 'patient_address') THEN
    ALTER TABLE sale_invoices ADD COLUMN patient_address VARCHAR(500) NULL AFTER patient_cnic;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
                   AND COLUMN_NAME = 'pharmacist_name') THEN
    ALTER TABLE sale_invoices ADD COLUMN pharmacist_name VARCHAR(255) NULL AFTER patient_address;
  END IF;
END //
DELIMITER ;
CALL narcotics_register_add_columns();
DROP PROCEDURE narcotics_register_add_columns;
