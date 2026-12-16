-- City Pharmacy customer app Phase 2 Firebase relay (2026-12-16):
-- order_requests.relay_uid stores the customer app's anonymous-auth
-- Firebase uid (from the customer_orders doc the watcher imported),
-- so desk status writeback can scope customer_order_status docs to
-- that uid (firestore.rules read-own). NULL for desk-imported and
-- pre-Phase-2 orders. Idempotent: duplicate column errors (1060)
-- are ignored by migrate.js.
ALTER TABLE order_requests ADD COLUMN relay_uid VARCHAR(128) NULL;
