-- Retail/wholesale separation Stages 1-2 (2026-12-14, Malik).
-- Wholesale-only per-customer price memory; retail untouched. SQLite twin.
ALTER TABLE customers ADD COLUMN customer_type VARCHAR(20) NOT NULL DEFAULT 'both';
ALTER TABLE customers ADD COLUMN retail_credit_limit NUMERIC(15,2) NULL;
ALTER TABLE customers ADD COLUMN retail_credit_days INTEGER NULL;
ALTER TABLE customers ADD COLUMN wholesale_credit_limit NUMERIC(15,2) NULL;
ALTER TABLE customers ADD COLUMN wholesale_credit_days INTEGER NULL;
ALTER TABLE settings ADD COLUMN retail_license_number VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN wholesale_license_number VARCHAR(255) NULL;
ALTER TABLE account_transactions ADD COLUMN channel VARCHAR(20) NULL;
CREATE TABLE IF NOT EXISTS customer_channel_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  channel VARCHAR(20) NOT NULL DEFAULT 'wholesale',
  price NUMERIC(15,2) NOT NULL DEFAULT 0,
  pack_price NUMERIC(15,2) NULL,
  discount_percentage NUMERIC(8,2) NOT NULL DEFAULT 0,
  source_invoice_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS ccp_unique ON customer_channel_prices (customer_id, product_id, channel);
INSERT OR IGNORE INTO customer_channel_prices (customer_id, product_id, channel, price, pack_price, discount_percentage)
SELECT w.customer_id, w.product_id, 'wholesale',
       CASE WHEN COALESCE(p.pack_size,1) > 0 THEN w.pack_price / p.pack_size ELSE w.pack_price END,
       w.pack_price, 0
FROM customer_whole_sale_prices w LEFT JOIN products p ON p.id = w.product_id;
