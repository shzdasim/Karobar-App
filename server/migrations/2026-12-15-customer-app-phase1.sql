-- City Pharmacy customer online order app, Phase 1 Slice A (2026-12-15):
-- channel-tagged order requests shared with the Order Booker desk.
-- Architecture: customer-app-architecture.md §4/§5. Feature defaults OFF
-- (customer_app_settings.ordering_enabled = 0); a shop that never enables
-- it sees no behaviour change. Controlled/narcotic products are NEVER
-- listed in the customer catalogue — that is a hard rule in the publisher,
-- deliberately NOT a settings column/toggle here.
-- Idempotent: duplicate column/key/table errors (1060/1061/1050) are
-- ignored by migrate.js; MODIFY to the same definition is a no-op.

-- order_requests: channel + customer-app fields. Existing booker rows
-- backfill channel='booker' from the column default. booker_user_id /
-- customer_id become NULLABLE: a customer-app order has neither a booker
-- nor (necessarily) a customers row — identity is customer_name/phone.
ALTER TABLE order_requests ADD COLUMN channel VARCHAR(20) NOT NULL DEFAULT 'booker';
ALTER TABLE order_requests MODIFY COLUMN booker_user_id BIGINT UNSIGNED NULL;
ALTER TABLE order_requests MODIFY COLUMN customer_id BIGINT UNSIGNED NULL;
ALTER TABLE order_requests ADD COLUMN customer_name VARCHAR(255) NULL;
ALTER TABLE order_requests ADD COLUMN customer_phone VARCHAR(32) NULL;
ALTER TABLE order_requests ADD COLUMN customer_address TEXT NULL;
ALTER TABLE order_requests ADD COLUMN customer_area VARCHAR(255) NULL;
ALTER TABLE order_requests ADD COLUMN fulfilment VARCHAR(20) NULL;
ALTER TABLE order_requests ADD COLUMN payment_method VARCHAR(32) NULL;
ALTER TABLE order_requests ADD COLUMN delivery_fee DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN confirmed_total DECIMAL(15,2) NULL;
ALTER TABLE order_requests ADD COLUMN prescription_refs TEXT NULL;
ALTER TABLE order_requests ADD COLUMN source_catalogue_version VARCHAR(64) NULL;
ALTER TABLE order_requests ADD COLUMN confirm_call_at DATETIME NULL;
ALTER TABLE order_requests ADD COLUMN confirm_call_by BIGINT UNSIGNED NULL;
ALTER TABLE order_requests ADD COLUMN refused_cod TINYINT(1) NOT NULL DEFAULT 0;
-- Slice C desk fields (also added by the invoice-delivery-fee migration).
ALTER TABLE order_requests ADD COLUMN duplicate_flag TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN desk_flags TEXT NULL;
ALTER TABLE order_requests ADD COLUMN confirm_call_note TEXT NULL;
CREATE INDEX order_requests_channel_status_idx ON order_requests (channel, status);
CREATE INDEX order_requests_customer_phone_idx ON order_requests (customer_phone);

-- order_request_items: customer lines snapshot sell_kind + price_seen
-- (evidence, not authority — desk re-prices) and carry the partial-
-- confirmation state. Booker lines leave sell_kind/price_seen NULL and
-- line_state at its 'pending' default; pack_price snapshot semantics are
-- unchanged (for customer lines it snapshots the retail price).
ALTER TABLE order_request_items ADD COLUMN sell_kind VARCHAR(10) NULL;
ALTER TABLE order_request_items ADD COLUMN price_seen DECIMAL(15,2) NULL;
ALTER TABLE order_request_items ADD COLUMN line_state VARCHAR(20) NOT NULL DEFAULT 'pending';
ALTER TABLE order_request_items ADD COLUMN confirmed_qty DECIMAL(15,3) NULL;

-- Single-row settings (id = 1), booker_firebase_settings pattern.
-- Branding display_* fields are NULL = fall back to settings.store_name /
-- phone_number / address / license_number at publish time.
-- free_delivery_above = 0 means no free-delivery threshold.
-- stale_pause_hours = 0 means never pause ordering for a stale snapshot.
CREATE TABLE IF NOT EXISTS customer_app_settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ordering_enabled TINYINT(1) NOT NULL DEFAULT 0,
  delivery_fee DECIMAL(15,2) NOT NULL DEFAULT 150,
  free_delivery_above DECIMAL(15,2) NOT NULL DEFAULT 2500,
  min_order DECIMAL(15,2) NOT NULL DEFAULT 300,
  pickup_enabled TINYINT(1) NOT NULL DEFAULT 1,
  delivery_enabled TINYINT(1) NOT NULL DEFAULT 1,
  shop_open_time VARCHAR(5) NOT NULL DEFAULT '08:00',
  shop_close_time VARCHAR(5) NOT NULL DEFAULT '23:00',
  accept_orders_24_7 TINYINT(1) NOT NULL DEFAULT 1,
  rx_listed TINYINT(1) NOT NULL DEFAULT 1,
  strict_rx_pickup_only TINYINT(1) NOT NULL DEFAULT 1,
  safety_buffer INT NOT NULL DEFAULT 0,
  include_not_available TINYINT(1) NOT NULL DEFAULT 1,
  hide_no_price TINYINT(1) NOT NULL DEFAULT 1,
  excluded_category_ids TEXT NULL,
  stale_pause_hours INT NOT NULL DEFAULT 12,
  prescription_retention_days INT NOT NULL DEFAULT 365,
  per_phone_daily_cap INT NOT NULL DEFAULT 5,
  high_value_confirm_threshold DECIMAL(15,2) NOT NULL DEFAULT 10000,
  delivery_areas_note TEXT NULL,
  display_name VARCHAR(255) NULL,
  tagline VARCHAR(255) NULL,
  display_phone VARCHAR(32) NULL,
  display_whatsapp VARCHAR(32) NULL,
  display_address TEXT NULL,
  show_license_number TINYINT(1) NOT NULL DEFAULT 1,
  last_published_at DATETIME NULL,
  last_published_version VARCHAR(64) NULL,
  last_published_count INT NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO customer_app_settings (id) VALUES (1);

-- Catalogue publish audit trail (one row per publish attempt).
CREATE TABLE IF NOT EXISTS customer_app_publish_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  version VARCHAR(64) NULL,
  published_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  product_count INT NOT NULL DEFAULT 0,
  chunk_count INT NOT NULL DEFAULT 0,
  result VARCHAR(20) NOT NULL DEFAULT 'success',
  error TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  KEY customer_app_publish_log_published_idx (published_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Desk-managed phone blocklist (fake / refused-COD control).
CREATE TABLE IF NOT EXISTS customer_app_blocklist (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(32) NOT NULL,
  reason TEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY customer_app_blocklist_phone_unique (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Desk permissions. Granted to Admin (and to a Pharmacist role if one
-- exists — no such role is seeded today; the SELECT simply matches
-- nothing for it). The Booker role gets none of these.
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('customer_app.orders.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('customer_app.orders.manage', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('customer_app.settings', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.name IN ('customer_app.orders.view', 'customer_app.orders.manage', 'customer_app.settings')
     AND p.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'Pharmacist', 'pharmacist') AND r.guard_name = 'sanctum';
