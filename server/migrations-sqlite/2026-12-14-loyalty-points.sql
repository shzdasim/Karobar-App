-- Loyalty points (2026-12-14): settings, customer balance cache, sale
-- invoice earn/redeem columns, ledger + FIFO lots. SQLite twin of
-- migrations/2026-12-14-loyalty-points.sql.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN loyalty_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN loyalty_earn_rs_per_point NUMERIC(15,2) NOT NULL DEFAULT 100;
ALTER TABLE settings ADD COLUMN loyalty_point_value NUMERIC(15,2) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN loyalty_expiry_months INTEGER NOT NULL DEFAULT 12;
ALTER TABLE settings ADD COLUMN loyalty_min_redeem_points INTEGER NOT NULL DEFAULT 100;
ALTER TABLE settings ADD COLUMN loyalty_max_redeem_percent NUMERIC(5,2) NOT NULL DEFAULT 50;
ALTER TABLE settings ADD COLUMN loyalty_exclude_controlled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN loyalty_excluded_category_ids TEXT NULL;
ALTER TABLE settings ADD COLUMN loyalty_whatsapp_template TEXT NULL;
ALTER TABLE customers ADD COLUMN loyalty_points_balance INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN loyalty_points_earned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN loyalty_points_redeemed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN loyalty_redeem_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS loyalty_points_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  sale_invoice_id INTEGER NULL,
  sale_return_id INTEGER NULL,
  entry_type VARCHAR(32) NOT NULL,
  points INTEGER NOT NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  balance_after INTEGER NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(191) NOT NULL,
  reason TEXT NULL,
  detail TEXT NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT loyalty_ledger_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT loyalty_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_ledger_idem_unique ON loyalty_points_ledger (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_customer ON loyalty_points_ledger (customer_id, id);
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_invoice ON loyalty_points_ledger (sale_invoice_id);
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_return ON loyalty_points_ledger (sale_return_id);
CREATE TABLE IF NOT EXISTS loyalty_points_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  source_ledger_id INTEGER NULL,
  sale_invoice_id INTEGER NULL,
  points_total INTEGER NOT NULL,
  points_remaining INTEGER NOT NULL,
  expires_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT loyalty_lots_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT loyalty_lots_ledger_fk FOREIGN KEY (source_ledger_id) REFERENCES loyalty_points_ledger (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_lots_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_loyalty_lots_customer ON loyalty_points_lots (customer_id, points_remaining, expires_at);
CREATE INDEX IF NOT EXISTS idx_loyalty_lots_expiry ON loyalty_points_lots (expires_at, points_remaining);
