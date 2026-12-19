-- City Pharmacy customer app (2026-12-19): SQLite twin of
-- migrations/2026-12-19-customer-app-received.sql. See the MySQL file
-- for the design comments. Idempotent: "duplicate column name" is
-- ignored by migrate.js.
ALTER TABLE order_requests ADD COLUMN customer_received_at TEXT NULL;
