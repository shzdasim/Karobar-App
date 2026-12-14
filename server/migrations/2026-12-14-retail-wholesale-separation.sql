-- Retail/wholesale separation Stages 1-2 (2026-12-14, Malik).
-- Wholesale-only per-customer price memory; retail untouched. MySQL twin.
ALTER TABLE customers ADD COLUMN customer_type VARCHAR(20) NOT NULL DEFAULT 'both';
ALTER TABLE customers ADD COLUMN retail_credit_limit DECIMAL(15,2) NULL;
ALTER TABLE customers ADD COLUMN retail_credit_days INT NULL;
ALTER TABLE customers ADD COLUMN wholesale_credit_limit DECIMAL(15,2) NULL;
ALTER TABLE customers ADD COLUMN wholesale_credit_days INT NULL;
ALTER TABLE settings ADD COLUMN retail_license_number VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN wholesale_license_number VARCHAR(255) NULL;
ALTER TABLE account_transactions ADD COLUMN channel VARCHAR(20) NULL;
CREATE TABLE IF NOT EXISTS customer_channel_prices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  channel VARCHAR(20) NOT NULL DEFAULT 'wholesale',
  price DECIMAL(15,2) NOT NULL DEFAULT 0,
  pack_price DECIMAL(15,2) NULL,
  discount_percentage DECIMAL(8,2) NOT NULL DEFAULT 0,
  source_invoice_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY ccp_unique (customer_id, product_id, channel),
  KEY idx_ccp_customer (customer_id, channel)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO customer_channel_prices (customer_id, product_id, channel, price, pack_price, discount_percentage)
SELECT w.customer_id, w.product_id, 'wholesale',
       CASE WHEN COALESCE(p.pack_size,1) > 0 THEN w.pack_price / p.pack_size ELSE w.pack_price END,
       w.pack_price, 0
FROM customer_whole_sale_prices w LEFT JOIN products p ON p.id = w.product_id;
