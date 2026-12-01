-- Trade Schemes migration for the Karobar-App Node.js backend.
-- Mirrors the .NET trade_schemes / trade_scheme_slabs tables
-- (native-win TradeScheme / TradeSchemeSlab entities).
--
-- Apply to a fresh DB by appending to server/schema.sql, or to an existing
-- DB with:  mysql -uroot karobar < server/trade-schemes-migration.sql
-- Idempotent: CREATE TABLE IF NOT EXISTS throughout.

CREATE TABLE IF NOT EXISTS trade_schemes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  scheme_type VARCHAR(50) NOT NULL DEFAULT 'ratio' COMMENT 'ratio = buy X get Y free (repeated); slab = tiered brackets',
  target_type VARCHAR(50) NOT NULL DEFAULT 'product' COMMENT 'product | brand | category',
  target_id BIGINT UNSIGNED NOT NULL,
  bonus_type VARCHAR(50) NOT NULL DEFAULT 'pack' COMMENT 'pack = bonus counted in packs; unit = loose units',
  customer_id BIGINT UNSIGNED NULL COMMENT 'NULL = all customers',
  sale_type VARCHAR(50) NOT NULL DEFAULT 'all' COMMENT 'all | wholesale | retail',
  start_date DATE NULL,
  end_date DATE NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  priority INT NOT NULL DEFAULT 0 COMMENT 'Higher priority is evaluated first',
  notes TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_trade_schemes_active_dates (is_active, start_date, end_date),
  KEY idx_trade_schemes_target (target_type, target_id),
  KEY idx_trade_schemes_customer (customer_id),
  KEY idx_trade_schemes_priority (priority)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS trade_scheme_slabs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  trade_scheme_id BIGINT UNSIGNED NOT NULL,
  min_qty DECIMAL(15,3) NOT NULL COMMENT 'Minimum purchased qty (packs or units, per bonus_type) to qualify',
  max_qty DECIMAL(15,3) NULL COMMENT 'NULL = no upper bound',
  bonus_qty DECIMAL(15,3) NOT NULL COMMENT 'Free bonus qty awarded',
  bonus_product_id BIGINT UNSIGNED NULL COMMENT 'NULL = same product as the purchased line',
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_trade_scheme_slabs_scheme (trade_scheme_id, min_qty),
  CONSTRAINT fk_trade_scheme_slabs_scheme
    FOREIGN KEY (trade_scheme_id) REFERENCES trade_schemes (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Optional: customer-level scheme eligibility, as in the .NET customers
-- table (TradeSchemeService skips ALL schemes for a customer whose flag is
-- 0). The Node backend detects the column's absence and skips the gate, so
-- this is only needed if per-customer opt-out is wanted. MySQL has no
-- ADD COLUMN IF NOT EXISTS, so run it once and ignore error 1060
-- ("Duplicate column name") if it is already present:
--   ALTER TABLE customers ADD COLUMN eligible_for_schemes TINYINT(1) NOT NULL DEFAULT 1;
