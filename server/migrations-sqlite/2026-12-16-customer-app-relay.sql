-- City Pharmacy customer app Phase 2 Firebase relay (2026-12-16):
-- SQLite twin of migrations/2026-12-16-customer-app-relay.sql.
-- order_requests.relay_uid = customer app anonymous-auth Firebase
-- uid, for uid-scoped customer_order_status writeback. Idempotent:
-- "duplicate column name" is ignored by migrate.js.
ALTER TABLE order_requests ADD COLUMN relay_uid VARCHAR(128) NULL;
