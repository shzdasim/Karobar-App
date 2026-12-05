-- Stage 2 (Order Booker): SQLite port of migrations/2026-12-04-booker-stage2.sql.
-- Idempotent: re-running ignores "already exists" / "duplicate column name".
-- See the MySQL file for the pricing/stock rules and lifecycle comments.

CREATE TABLE IF NOT EXISTS order_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  reference VARCHAR(32) NOT NULL,
  booker_user_id INTEGER NOT NULL,
  customer_id INTEGER NOT NULL,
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
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS order_requests_reference_unique ON order_requests ("reference");
CREATE UNIQUE INDEX IF NOT EXISTS order_requests_idempotency_key_unique ON order_requests ("idempotency_key");
CREATE INDEX IF NOT EXISTS order_requests_booker_idx ON order_requests ("booker_user_id");
CREATE INDEX IF NOT EXISTS order_requests_customer_idx ON order_requests ("customer_id");
CREATE INDEX IF NOT EXISTS order_requests_status_idx ON order_requests ("status");
CREATE INDEX IF NOT EXISTS order_requests_sale_invoice_idx ON order_requests ("sale_invoice_id");

CREATE TABLE IF NOT EXISTS order_request_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  order_request_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  pack_size INTEGER NOT NULL,
  pack_quantity NUMERIC(15,3) NOT NULL DEFAULT 0,
  unit_quantity INTEGER NOT NULL DEFAULT 0,
  pack_price NUMERIC(15,2) NOT NULL,
  needs_stock_confirmation INTEGER NOT NULL DEFAULT 0,
  trade_scheme_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (order_request_id) REFERENCES order_requests (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS order_request_items_order_idx ON order_request_items ("order_request_id");
CREATE INDEX IF NOT EXISTS order_request_items_product_idx ON order_request_items ("product_id");

CREATE TABLE IF NOT EXISTS shop_approval_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  requested_by_booker_id INTEGER NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'pending',
  requested_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_by_user_id INTEGER NULL,
  decided_at TEXT NULL,
  rejected_reason TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS shop_approval_requests_customer_idx ON shop_approval_requests ("customer_id");
CREATE INDEX IF NOT EXISTS shop_approval_requests_booker_idx ON shop_approval_requests ("requested_by_booker_id");
CREATE INDEX IF NOT EXISTS shop_approval_requests_status_idx ON shop_approval_requests ("status");

ALTER TABLE sale_invoices ADD COLUMN order_request_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_sale_invoices_order_request_id ON sale_invoices ("order_request_id");

INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('booker.orders.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('booker.orders.manage', 'sanctum');
