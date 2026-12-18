-- City Pharmacy customer app Phase 3-5 core (Malik 2026-12-18):
-- coupons/vouchers, saved-address map pin, feedback/complaints.
--   customer_app_coupons: desk-built voucher codes (Settings ->
--     Customer App -> Coupons). Codes are NEVER published to the app
--     (anyone could use them); only "coupons enabled" is published.
--     The order payload carries coupon_code and the server validates
--     + applies it at import, stacked AFTER deals on the payable
--     goods total, capped by max_discount (percent) and never below
--     Rs. 0. usage_limit_total / usage_limit_per_phone NULL = no
--     limit; usage is counted from imported orders (rejected/
--     cancelled orders do not consume usage) and used_count is the
--     desk display counter incremented on import.
--   order_requests.coupon_id/coupon_code/coupon_discount: what the
--     server granted at import (code snapshot survives coupon edits).
--   order_requests.customer_address_label/address_lat/address_lng:
--     the saved-address label + map pin the customer picked in the
--     app (address book itself is Android-local). Desk shows the pin
--     with a Google Maps link.
--   customer_app_feedback: feedback/complaints imported from the
--     customer_feedback relay collection (the phone cannot reach the
--     shop PC directly; Firestore relay like orders/OTP). relay_doc_id
--     is the idempotency key. status: new -> read -> resolved.
CREATE TABLE IF NOT EXISTS customer_app_coupons (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  title VARCHAR(255) NULL,
  type VARCHAR(16) NOT NULL DEFAULT 'percent',
  value DECIMAL(15,2) NOT NULL DEFAULT 0,
  min_order DECIMAL(15,2) NOT NULL DEFAULT 0,
  max_discount DECIMAL(15,2) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  starts_at DATETIME NULL,
  ends_at DATETIME NULL,
  usage_limit_total INT NULL,
  usage_limit_per_phone INT NULL,
  used_count INT NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY customer_app_coupons_code_unique (code),
  KEY customer_app_coupons_active_idx (active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE order_requests ADD COLUMN coupon_id BIGINT UNSIGNED NULL;
ALTER TABLE order_requests ADD COLUMN coupon_code VARCHAR(32) NULL;
ALTER TABLE order_requests ADD COLUMN coupon_discount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN customer_address_label VARCHAR(100) NULL;
ALTER TABLE order_requests ADD COLUMN address_lat DECIMAL(10,7) NULL;
ALTER TABLE order_requests ADD COLUMN address_lng DECIMAL(11,7) NULL;
CREATE TABLE IF NOT EXISTS customer_app_feedback (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  relay_doc_id VARCHAR(128) NULL,
  uid VARCHAR(128) NULL,
  customer_name VARCHAR(255) NULL,
  customer_phone VARCHAR(32) NULL,
  category VARCHAR(32) NOT NULL DEFAULT 'feedback',
  rating INT NULL,
  message TEXT NOT NULL,
  order_reference VARCHAR(64) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'new',
  source VARCHAR(32) NOT NULL DEFAULT 'relay',
  read_by BIGINT UNSIGNED NULL,
  read_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY customer_app_feedback_relay_unique (relay_doc_id),
  KEY customer_app_feedback_status_idx (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
