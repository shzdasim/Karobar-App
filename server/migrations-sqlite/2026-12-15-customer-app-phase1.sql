-- City Pharmacy customer online order app, Phase 1 Slice A (2026-12-15):
-- SQLite twin of migrations/2026-12-15-customer-app-phase1.sql.
-- See the MySQL file for the design comments (feature default OFF,
-- controlled never listed is not a toggle, branding fallbacks).
-- Idempotent: "already exists" / "duplicate column name" are ignored by
-- migrate.js, and the order_requests rebuild below preserves every row
-- on re-run.
--
-- Rebuild note: SQLite cannot ALTER a column's nullability, so
-- order_requests is rebuilt to make booker_user_id / customer_id NULL.
-- New columns are ADDed first (so the copy list exists on both the first
-- and every later run), then rows are copied into a fresh table, the old
-- table dropped, and the fresh table renamed into place. The parent
-- table is deliberately NOT renamed to *_old (the user_demands precedent):
-- order_request_items has an FK to order_requests, and SQLite rewrites
-- child FK references when a parent is renamed — the items FK would end
-- up pointing at the dropped *_old table. Creating *_new and renaming
-- THAT leaves the child FK text pointing at order_requests, which is the
-- rebuilt table. The migrator runs DDL with foreign_keys OFF; the PRAGMA
-- below keeps a hand-run of this file equally safe (it is not turned back
-- ON here — migrate.js owns that, after all migrations).
PRAGMA foreign_keys = OFF;

ALTER TABLE order_requests ADD COLUMN channel VARCHAR(20) NOT NULL DEFAULT 'booker';
ALTER TABLE order_requests ADD COLUMN customer_name VARCHAR(255) NULL;
ALTER TABLE order_requests ADD COLUMN customer_phone VARCHAR(32) NULL;
ALTER TABLE order_requests ADD COLUMN customer_address TEXT NULL;
ALTER TABLE order_requests ADD COLUMN customer_area VARCHAR(255) NULL;
ALTER TABLE order_requests ADD COLUMN fulfilment VARCHAR(20) NULL;
ALTER TABLE order_requests ADD COLUMN payment_method VARCHAR(32) NULL;
ALTER TABLE order_requests ADD COLUMN delivery_fee NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN confirmed_total NUMERIC(15,2) NULL;
ALTER TABLE order_requests ADD COLUMN prescription_refs TEXT NULL;
ALTER TABLE order_requests ADD COLUMN source_catalogue_version VARCHAR(64) NULL;
ALTER TABLE order_requests ADD COLUMN confirm_call_at TEXT NULL;
ALTER TABLE order_requests ADD COLUMN confirm_call_by INTEGER NULL;
ALTER TABLE order_requests ADD COLUMN refused_cod INTEGER NOT NULL DEFAULT 0;
-- Slice C desk fields (also added by the invoice-delivery-fee migration,
-- which sorts BEFORE this file): they must exist before the rebuild and
-- be in its copy list, or the rebuild would silently drop them.
ALTER TABLE order_requests ADD COLUMN duplicate_flag INTEGER NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN desk_flags TEXT NULL;
ALTER TABLE order_requests ADD COLUMN confirm_call_note TEXT NULL;

DROP TABLE IF EXISTS order_requests_customer_app_new;
CREATE TABLE order_requests_customer_app_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  reference VARCHAR(32) NOT NULL,
  booker_user_id INTEGER NULL,
  customer_id INTEGER NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'received',
  delivery_note TEXT NULL,
  estimated_total NUMERIC(15,2) NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(100) NOT NULL,
  payload_hash VARCHAR(64) NULL,
  sale_invoice_id INTEGER NULL,
  rejected_reason TEXT NULL,
  received_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  under_review_at TEXT NULL,
  accepted_at TEXT NULL,
  rejected_at TEXT NULL,
  packing_at TEXT NULL,
  invoiced_at TEXT NULL,
  dispatched_at TEXT NULL,
  delivered_at TEXT NULL,
  cancelled_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  channel VARCHAR(20) NOT NULL DEFAULT 'booker',
  customer_name VARCHAR(255) NULL,
  customer_phone VARCHAR(32) NULL,
  customer_address TEXT NULL,
  customer_area VARCHAR(255) NULL,
  fulfilment VARCHAR(20) NULL,
  payment_method VARCHAR(32) NULL,
  delivery_fee NUMERIC(15,2) NOT NULL DEFAULT 0,
  confirmed_total NUMERIC(15,2) NULL,
  prescription_refs TEXT NULL,
  source_catalogue_version VARCHAR(64) NULL,
  confirm_call_at TEXT NULL,
  confirm_call_by INTEGER NULL,
  refused_cod INTEGER NOT NULL DEFAULT 0,
  duplicate_flag INTEGER NOT NULL DEFAULT 0,
  desk_flags TEXT NULL,
  confirm_call_note TEXT NULL
);
INSERT INTO order_requests_customer_app_new (id, reference, booker_user_id, customer_id, status, delivery_note, estimated_total, idempotency_key, payload_hash, sale_invoice_id, rejected_reason, received_at, under_review_at, accepted_at, rejected_at, packing_at, invoiced_at, dispatched_at, delivered_at, cancelled_at, created_at, updated_at, channel, customer_name, customer_phone, customer_address, customer_area, fulfilment, payment_method, delivery_fee, confirmed_total, prescription_refs, source_catalogue_version, confirm_call_at, confirm_call_by, refused_cod, duplicate_flag, desk_flags, confirm_call_note)
SELECT id, reference, booker_user_id, customer_id, status, delivery_note, estimated_total, idempotency_key, payload_hash, sale_invoice_id, rejected_reason, received_at, under_review_at, accepted_at, rejected_at, packing_at, invoiced_at, dispatched_at, delivered_at, cancelled_at, created_at, updated_at, channel, customer_name, customer_phone, customer_address, customer_area, fulfilment, payment_method, delivery_fee, confirmed_total, prescription_refs, source_catalogue_version, confirm_call_at, confirm_call_by, refused_cod, duplicate_flag, desk_flags, confirm_call_note FROM order_requests;
DROP TABLE order_requests;
ALTER TABLE order_requests_customer_app_new RENAME TO order_requests;
CREATE UNIQUE INDEX IF NOT EXISTS order_requests_reference_unique ON order_requests ("reference");
CREATE UNIQUE INDEX IF NOT EXISTS order_requests_idempotency_key_unique ON order_requests ("idempotency_key");
CREATE INDEX IF NOT EXISTS order_requests_booker_idx ON order_requests ("booker_user_id");
CREATE INDEX IF NOT EXISTS order_requests_customer_idx ON order_requests ("customer_id");
CREATE INDEX IF NOT EXISTS order_requests_status_idx ON order_requests ("status");
CREATE INDEX IF NOT EXISTS order_requests_sale_invoice_idx ON order_requests ("sale_invoice_id");
CREATE INDEX IF NOT EXISTS order_requests_channel_status_idx ON order_requests ("channel", "status");
CREATE INDEX IF NOT EXISTS order_requests_customer_phone_idx ON order_requests ("customer_phone");

ALTER TABLE order_request_items ADD COLUMN sell_kind VARCHAR(10) NULL;
ALTER TABLE order_request_items ADD COLUMN price_seen NUMERIC(15,2) NULL;
ALTER TABLE order_request_items ADD COLUMN line_state VARCHAR(20) NOT NULL DEFAULT 'pending';
ALTER TABLE order_request_items ADD COLUMN confirmed_qty NUMERIC(15,3) NULL;

CREATE TABLE IF NOT EXISTS customer_app_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  ordering_enabled INTEGER NOT NULL DEFAULT 0,
  delivery_fee NUMERIC(15,2) NOT NULL DEFAULT 150,
  free_delivery_above NUMERIC(15,2) NOT NULL DEFAULT 2500,
  min_order NUMERIC(15,2) NOT NULL DEFAULT 300,
  pickup_enabled INTEGER NOT NULL DEFAULT 1,
  delivery_enabled INTEGER NOT NULL DEFAULT 1,
  shop_open_time VARCHAR(5) NOT NULL DEFAULT '08:00',
  shop_close_time VARCHAR(5) NOT NULL DEFAULT '23:00',
  accept_orders_24_7 INTEGER NOT NULL DEFAULT 1,
  rx_listed INTEGER NOT NULL DEFAULT 1,
  strict_rx_pickup_only INTEGER NOT NULL DEFAULT 1,
  safety_buffer INTEGER NOT NULL DEFAULT 0,
  include_not_available INTEGER NOT NULL DEFAULT 1,
  hide_no_price INTEGER NOT NULL DEFAULT 1,
  excluded_category_ids TEXT NULL,
  stale_pause_hours INTEGER NOT NULL DEFAULT 12,
  prescription_retention_days INTEGER NOT NULL DEFAULT 365,
  per_phone_daily_cap INTEGER NOT NULL DEFAULT 5,
  high_value_confirm_threshold NUMERIC(15,2) NOT NULL DEFAULT 10000,
  delivery_areas_note TEXT NULL,
  display_name VARCHAR(255) NULL,
  tagline VARCHAR(255) NULL,
  display_phone VARCHAR(32) NULL,
  display_whatsapp VARCHAR(32) NULL,
  display_address TEXT NULL,
  show_license_number INTEGER NOT NULL DEFAULT 1,
  last_published_at TEXT NULL,
  last_published_version VARCHAR(64) NULL,
  last_published_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO customer_app_settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS customer_app_publish_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  version VARCHAR(64) NULL,
  published_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  product_count INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  result VARCHAR(20) NOT NULL DEFAULT 'success',
  error TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS customer_app_publish_log_published_idx ON customer_app_publish_log ("published_at");

CREATE TABLE IF NOT EXISTS customer_app_blocklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  phone VARCHAR(32) NOT NULL,
  reason TEXT NULL,
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_app_blocklist_phone_unique ON customer_app_blocklist ("phone");

INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('customer_app.orders.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('customer_app.orders.manage', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('customer_app.settings', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.name IN ('customer_app.orders.view', 'customer_app.orders.manage', 'customer_app.settings')
     AND p.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'Pharmacist', 'pharmacist') AND r.guard_name = 'sanctum';
