-- City Pharmacy customer app prescription uploads (2026-12-16):
-- SQLite twin of migrations/2026-12-16-customer-app-prescription-upload.sql.
-- See the MySQL file for the column contract. Idempotent:
-- "duplicate column name" is ignored by migrate.js.
ALTER TABLE order_requests ADD COLUMN prescription_files TEXT NULL;
ALTER TABLE order_requests ADD COLUMN prescription_status VARCHAR(20) NOT NULL DEFAULT 'none';
ALTER TABLE order_requests ADD COLUMN prescription_viewed_by INTEGER NULL;
ALTER TABLE order_requests ADD COLUMN prescription_viewed_at TEXT NULL;
ALTER TABLE order_requests ADD COLUMN prescription_reviewed_by INTEGER NULL;
ALTER TABLE order_requests ADD COLUMN prescription_reviewed_at TEXT NULL;
ALTER TABLE order_requests ADD COLUMN prescription_reject_reason TEXT NULL;
