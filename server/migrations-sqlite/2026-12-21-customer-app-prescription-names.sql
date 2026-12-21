-- City Pharmacy customer app (2026-12-21): SQLite twin of
-- migrations/2026-12-21-customer-app-prescription-names.sql. See the
-- MySQL file for the design comments. Idempotent: "duplicate column
-- name" is ignored by migrate.js.
ALTER TABLE order_requests ADD COLUMN prescription_doctor_name TEXT NULL;
ALTER TABLE order_requests ADD COLUMN prescription_patient_name TEXT NULL;
