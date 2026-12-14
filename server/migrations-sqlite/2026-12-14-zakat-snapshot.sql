-- Zakat snapshot (2026-12-14): settings (default OFF), frozen snapshot
-- + lines + paid-tracking payments. SQLite twin of migrations/2026-12-14-zakat-snapshot.sql.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN zakat_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN zakat_valuation_basis VARCHAR(16) NOT NULL DEFAULT 'retail';
ALTER TABLE settings ADD COLUMN zakat_nisab_basis VARCHAR(16) NOT NULL DEFAULT 'silver';
ALTER TABLE settings ADD COLUMN zakat_silver_price_per_tola NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN zakat_gold_price_per_tola NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN zakat_metal_price_date TEXT NULL;
ALTER TABLE settings ADD COLUMN zakat_metal_price_source VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN zakat_doubtful_percent NUMERIC(5,2) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN zakat_liabilities_mode VARCHAR(16) NOT NULL DEFAULT 'due_12m';
ALTER TABLE settings ADD COLUMN zakat_include_advance_tax INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN zakat_anniversary_type VARCHAR(16) NOT NULL DEFAULT 'hijri';
ALTER TABLE settings ADD COLUMN zakat_anniversary_date TEXT NULL;
CREATE TABLE IF NOT EXISTS zakat_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    snapshot_date TEXT NOT NULL,
    title VARCHAR(255) NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'draft',
    revision_of_id INTEGER NULL,
    revision_number INTEGER NOT NULL DEFAULT 1,
    valuation_basis VARCHAR(16) NOT NULL DEFAULT 'retail',
    nisab_basis VARCHAR(16) NOT NULL DEFAULT 'silver',
    silver_price_per_tola NUMERIC(15,2) NOT NULL DEFAULT 0,
    gold_price_per_tola NUMERIC(15,2) NOT NULL DEFAULT 0,
    metal_price_date TEXT NULL,
    metal_price_source VARCHAR(255) NULL,
    doubtful_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
    liabilities_mode VARCHAR(16) NOT NULL DEFAULT 'due_12m',
    include_advance_tax INTEGER NOT NULL DEFAULT 0,
    anniversary_type VARCHAR(16) NOT NULL DEFAULT 'hijri',
    anniversary_date TEXT NULL,
    rate_percent NUMERIC(6,3) NOT NULL DEFAULT 2.5,
    stock_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    stock_retail_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    stock_wholesale_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    stock_cost_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    expired_stock_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    cash_bank_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    receivables_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    receivables_included NUMERIC(15,2) NOT NULL DEFAULT 0,
    advance_tax_receivable NUMERIC(15,2) NOT NULL DEFAULT 0,
    assets_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    supplier_payables_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    manual_liabilities_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    liabilities_deducted NUMERIC(15,2) NOT NULL DEFAULT 0,
    zakatable_base NUMERIC(15,2) NOT NULL DEFAULT 0,
    nisab_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    nisab_met INTEGER NOT NULL DEFAULT 0,
    zakat_due NUMERIC(15,2) NOT NULL DEFAULT 0,
    notes TEXT NULL,
    created_by INTEGER NULL,
    finalised_by INTEGER NULL,
    finalised_at TEXT NULL,
    terminal_id INTEGER NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE TABLE IF NOT EXISTS zakat_snapshot_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    snapshot_id INTEGER NOT NULL,
    line_type VARCHAR(24) NOT NULL,
    label VARCHAR(255) NOT NULL,
    party_type VARCHAR(16) NULL,
    party_id INTEGER NULL,
    account_id INTEGER NULL,
    quantity NUMERIC(15,3) NULL,
    amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    included_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    due_date TEXT NULL,
    is_manual INTEGER NOT NULL DEFAULT 0,
    detail TEXT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE TABLE IF NOT EXISTS zakat_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    snapshot_id INTEGER NOT NULL,
    payment_date TEXT NOT NULL,
    amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    recipient VARCHAR(255) NULL,
    method VARCHAR(24) NOT NULL DEFAULT 'cash',
    account_id INTEGER NULL,
    reference VARCHAR(255) NULL,
    notes TEXT NULL,
    created_by INTEGER NULL,
    terminal_id INTEGER NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE INDEX IF NOT EXISTS idx_zakat_snap_status_date ON zakat_snapshots (status, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_zakat_lines_snapshot ON zakat_snapshot_lines (snapshot_id);
CREATE INDEX IF NOT EXISTS idx_zakat_payments_snapshot ON zakat_payments (snapshot_id);
