-- City Pharmacy customer app deals (DVAGO Phase 2/3, Malik 2026-12-18):
-- SQLite twin of migrations/2026-12-18-customer-app-deals.sql. See the
-- MySQL file for the design comments. Idempotent: "already exists" /
-- "duplicate column name" are ignored by migrate.js.
CREATE TABLE IF NOT EXISTS customer_app_deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  title VARCHAR(255) NOT NULL,
  type VARCHAR(32) NOT NULL,
  config_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  starts_at TEXT NULL,
  ends_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS customer_app_deals_active_idx ON customer_app_deals ("active");
ALTER TABLE order_requests ADD COLUMN deal_discount NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN applied_deals_json TEXT NULL;
ALTER TABLE order_request_items ADD COLUMN deal_id INTEGER NULL;
ALTER TABLE order_request_items ADD COLUMN deal_title VARCHAR(255) NULL;
ALTER TABLE order_request_items ADD COLUMN is_free INTEGER NOT NULL DEFAULT 0;
