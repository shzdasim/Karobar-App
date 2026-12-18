-- City Pharmacy customer app Phase 3-5 core (Malik 2026-12-18):
-- SQLite twin of migrations/2026-12-18-customer-app-phase345.sql.
-- See the MySQL file for the design comments. Idempotent: "already
-- exists" / "duplicate column name" are ignored by migrate.js.
CREATE TABLE IF NOT EXISTS customer_app_coupons (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  code VARCHAR(32) NOT NULL,
  title VARCHAR(255) NULL,
  type VARCHAR(16) NOT NULL DEFAULT 'percent',
  value NUMERIC(15,2) NOT NULL DEFAULT 0,
  min_order NUMERIC(15,2) NOT NULL DEFAULT 0,
  max_discount NUMERIC(15,2) NULL,
  active INTEGER NOT NULL DEFAULT 1,
  starts_at TEXT NULL,
  ends_at TEXT NULL,
  usage_limit_total INTEGER NULL,
  usage_limit_per_phone INTEGER NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_app_coupons_code_unique ON customer_app_coupons ("code");
CREATE INDEX IF NOT EXISTS customer_app_coupons_active_idx ON customer_app_coupons ("active");
ALTER TABLE order_requests ADD COLUMN coupon_id INTEGER NULL;
ALTER TABLE order_requests ADD COLUMN coupon_code VARCHAR(32) NULL;
ALTER TABLE order_requests ADD COLUMN coupon_discount NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN customer_address_label VARCHAR(100) NULL;
ALTER TABLE order_requests ADD COLUMN address_lat NUMERIC(10,7) NULL;
ALTER TABLE order_requests ADD COLUMN address_lng NUMERIC(11,7) NULL;
CREATE TABLE IF NOT EXISTS customer_app_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  relay_doc_id VARCHAR(128) NULL,
  uid VARCHAR(128) NULL,
  customer_name VARCHAR(255) NULL,
  customer_phone VARCHAR(32) NULL,
  category VARCHAR(32) NOT NULL DEFAULT 'feedback',
  rating INTEGER NULL,
  message TEXT NOT NULL,
  order_reference VARCHAR(64) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'new',
  source VARCHAR(32) NOT NULL DEFAULT 'relay',
  read_by INTEGER NULL,
  read_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_app_feedback_relay_unique ON customer_app_feedback ("relay_doc_id");
CREATE INDEX IF NOT EXISTS customer_app_feedback_status_idx ON customer_app_feedback ("status");
