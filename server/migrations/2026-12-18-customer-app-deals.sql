-- City Pharmacy customer app deals (DVAGO Phase 2/3, Malik 2026-12-18):
-- desktop-built offers shown in the customer app and applied by the
-- server at order import (services/customerAppDeals.js).
--   customer_app_deals: one row per deal; config_json holds the offer
--     terms ({buy,get,bundle} with nulls where N/A). type is
--     'buy_x_get_y' or 'bundle_percent'. starts_at/ends_at NULL =
--     open-ended. active=0 deals never publish and never apply.
--   order_requests.deal_discount / applied_deals_json: the bundle
--     discount the server granted at import and which deals applied
--     ([{deal_id,title,type,discount_amount,free_qty}]).
--   order_request_items.deal_id / deal_title / is_free: explicit free
--     lines inserted by the deals engine at price 0 (pack_price 0).
--     A free narcotic line still holds the order for a prescription.
CREATE TABLE IF NOT EXISTS customer_app_deals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  type VARCHAR(32) NOT NULL,
  config_json TEXT NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  starts_at DATETIME NULL,
  ends_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY customer_app_deals_active_idx (active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
ALTER TABLE order_requests ADD COLUMN deal_discount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN applied_deals_json TEXT NULL;
ALTER TABLE order_request_items ADD COLUMN deal_id BIGINT UNSIGNED NULL;
ALTER TABLE order_request_items ADD COLUMN deal_title VARCHAR(255) NULL;
ALTER TABLE order_request_items ADD COLUMN is_free TINYINT(1) NOT NULL DEFAULT 0;
