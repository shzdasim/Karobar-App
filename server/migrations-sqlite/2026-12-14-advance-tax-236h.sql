-- Advance income tax u/s 236H (2026-12-14): settings (default OFF),
-- customer/supplier ATL status, invoice advance-tax fields, return
-- reductions, ledger + deposits. SQLite twin of
-- migrations/2026-12-14-advance-tax-236h.sql.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN advance_tax_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN advance_tax_shop_atl INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN advance_tax_atl_rate NUMERIC(5,2) NOT NULL DEFAULT 0.5;
ALTER TABLE settings ADD COLUMN advance_tax_non_atl_rate NUMERIC(5,2) NOT NULL DEFAULT 2.5;
ALTER TABLE settings ADD COLUMN advance_tax_wholesale_mode VARCHAR(16) NOT NULL DEFAULT 'charge';
ALTER TABLE settings ADD COLUMN advance_tax_purchase_record INTEGER NOT NULL DEFAULT 1;
ALTER TABLE customers ADD COLUMN atl_status VARCHAR(16) NOT NULL DEFAULT 'unknown';
ALTER TABLE customers ADD COLUMN atl_verified_at TEXT NULL;
ALTER TABLE suppliers ADD COLUMN atl_status VARCHAR(16) NOT NULL DEFAULT 'unknown';
ALTER TABLE suppliers ADD COLUMN atl_verified_at TEXT NULL;
ALTER TABLE sale_invoices ADD COLUMN advance_tax_rate NUMERIC(5,2) NULL;
ALTER TABLE sale_invoices ADD COLUMN advance_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN advance_tax_section VARCHAR(16) NULL;
ALTER TABLE sale_invoices ADD COLUMN advance_tax_mode VARCHAR(16) NULL;
ALTER TABLE sale_invoices ADD COLUMN advance_tax_cpr_no VARCHAR(100) NULL;
ALTER TABLE purchase_invoices ADD COLUMN advance_tax_rate NUMERIC(5,2) NULL;
ALTER TABLE purchase_invoices ADD COLUMN advance_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN advance_tax_section VARCHAR(16) NULL;
ALTER TABLE purchase_invoices ADD COLUMN advance_tax_cpr_no VARCHAR(100) NULL;
ALTER TABLE sale_returns ADD COLUMN advance_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE purchase_returns ADD COLUMN advance_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS advance_tax_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  direction VARCHAR(16) NOT NULL,
  party_type VARCHAR(16) NULL,
  party_id INTEGER NULL,
  party_name VARCHAR(255) NULL,
  party_tax_number VARCHAR(255) NULL,
  invoice_type VARCHAR(24) NOT NULL,
  invoice_id INTEGER NULL,
  invoice_number VARCHAR(255) NULL,
  entry_date TEXT NOT NULL,
  section VARCHAR(16) NOT NULL DEFAULT '236H',
  atl_status VARCHAR(16) NULL,
  rate NUMERIC(5,2) NULL,
  base_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  mode VARCHAR(16) NULL,
  cpr_no VARCHAR(100) NULL,
  challan_no VARCHAR(100) NULL,
  deposited_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  deposit_date TEXT NULL,
  account_id INTEGER NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  notes TEXT NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS advance_tax_deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  deposit_date TEXT NOT NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  challan_no VARCHAR(100) NULL,
  cpr_no VARCHAR(100) NULL,
  account_id INTEGER NULL,
  notes TEXT NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_adv_tax_invoice ON advance_tax_entries (invoice_type, invoice_id);
CREATE INDEX IF NOT EXISTS idx_adv_tax_direction_date ON advance_tax_entries (direction, entry_date);
CREATE INDEX IF NOT EXISTS idx_adv_tax_party ON advance_tax_entries (party_type, party_id);
INSERT OR IGNORE INTO chart_of_accounts (code, name, account_type, sub_type, normal_balance, system_key, opening_balance, is_system, is_active, description, created_at, updated_at)
VALUES ('1450', 'Advance Income Tax Receivable (236H)', 'asset', 'tax_receivable', 'debit', 'advance_tax_receivable', 0, 0, 1, 'Advance tax u/s 236H paid on purchases, adjustable in annual return', datetime('now'), datetime('now'));
