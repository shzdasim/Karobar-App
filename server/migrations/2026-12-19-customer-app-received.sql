-- City Pharmacy customer app (2026-12-19): customer-confirmed receipt.
-- The Android app's ONE client write is customer_received_at (server
-- timestamp) on customer_order_status/<idempotency_key> once the order
-- is dispatched/delivered/collected (server/firestore.rules). The shop
-- PC watcher drains that stamp into this column (first stamp wins) so
-- the Online Orders desk shows "Customer confirmed received" even if
-- staff never marked the order delivered. NULL = not confirmed.
-- Idempotent: duplicate column error (1060) is ignored by migrate.js.
ALTER TABLE order_requests ADD COLUMN customer_received_at DATETIME NULL;
