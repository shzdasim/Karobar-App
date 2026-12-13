-- Loyalty points (2026-12-14): settings, customer balance cache, sale
-- invoice earn/redeem columns, ledger + FIFO lots. MySQL twin of
-- migrations-sqlite/2026-12-14-loyalty-points.sql.
-- Idempotent: duplicate-column/table/key errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN loyalty_enabled TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN loyalty_earn_rs_per_point DECIMAL(15,2) NOT NULL DEFAULT 100;
ALTER TABLE settings ADD COLUMN loyalty_point_value DECIMAL(15,2) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN loyalty_expiry_months INT NOT NULL DEFAULT 12;
ALTER TABLE settings ADD COLUMN loyalty_min_redeem_points INT NOT NULL DEFAULT 100;
ALTER TABLE settings ADD COLUMN loyalty_max_redeem_percent DECIMAL(5,2) NOT NULL DEFAULT 50;
ALTER TABLE settings ADD COLUMN loyalty_exclude_controlled TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN loyalty_excluded_category_ids JSON NULL;
ALTER TABLE settings ADD COLUMN loyalty_whatsapp_template TEXT NULL;
ALTER TABLE customers ADD COLUMN loyalty_points_balance INT NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN loyalty_points_earned INT NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN loyalty_points_redeemed INT NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN loyalty_redeem_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS loyalty_points_ledger (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id BIGINT UNSIGNED NOT NULL,
  sale_invoice_id BIGINT UNSIGNED NULL,
  sale_return_id BIGINT UNSIGNED NULL,
  entry_type VARCHAR(32) NOT NULL,
  points INT NOT NULL,
  amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  balance_after INT NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(191) NOT NULL,
  reason TEXT NULL,
  detail JSON NULL,
  created_by BIGINT UNSIGNED NULL,
  terminal_id BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY loyalty_ledger_idem_unique (idempotency_key),
  KEY idx_loyalty_ledger_customer (customer_id, id),
  KEY idx_loyalty_ledger_invoice (sale_invoice_id),
  KEY idx_loyalty_ledger_return (sale_return_id),
  CONSTRAINT loyalty_ledger_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT loyalty_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS loyalty_points_lots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id BIGINT UNSIGNED NOT NULL,
  source_ledger_id BIGINT UNSIGNED NULL,
  sale_invoice_id BIGINT UNSIGNED NULL,
  points_total INT NOT NULL,
  points_remaining INT NOT NULL,
  expires_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_loyalty_lots_customer (customer_id, points_remaining, expires_at),
  KEY idx_loyalty_lots_expiry (expires_at, points_remaining),
  CONSTRAINT loyalty_lots_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT loyalty_lots_ledger_fk FOREIGN KEY (source_ledger_id) REFERENCES loyalty_points_ledger (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_lots_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
