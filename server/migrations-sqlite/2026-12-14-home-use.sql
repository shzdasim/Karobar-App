-- Home / Personal Use issue HU- (2026-12-14): user-configurable categories,
-- issues at batch cost to drawings/welfare/salary/promotion/consumables.
ALTER TABLE settings ADD COLUMN home_issue_pin_threshold NUMERIC(15,2) NOT NULL DEFAULT 2000;
CREATE TABLE IF NOT EXISTS home_issue_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    name VARCHAR(120) NOT NULL,
    code VARCHAR(60) NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    description VARCHAR(500) NULL,
    is_system INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE TABLE IF NOT EXISTS home_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    posted_number VARCHAR(30) NOT NULL,
    issue_date TEXT NOT NULL,
    category_id INTEGER NULL,
    category_name VARCHAR(120) NOT NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    person_name VARCHAR(255) NOT NULL,
    employee_id INTEGER NULL,
    note TEXT NULL,
    total_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'posted',
    journal_entry_id INTEGER NULL,
    employee_advance_id INTEGER NULL,
    approved_by INTEGER NULL,
    approval_method VARCHAR(30) NULL,
    source VARCHAR(30) NOT NULL DEFAULT 'manual',
    migrated_from_invoice_id INTEGER NULL,
    user_id INTEGER NULL,
    terminal_id INTEGER NULL,
    reversed_by INTEGER NULL,
    reversed_at TEXT NULL,
    reversal_reason VARCHAR(500) NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT home_issues_category_id_fk FOREIGN KEY (category_id) REFERENCES home_issue_categories (id) ON DELETE SET NULL
  );
CREATE TABLE IF NOT EXISTS home_issue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    home_issue_id INTEGER NOT NULL,
    product_id INTEGER NOT NULL,
    product_name VARCHAR(255) NULL,
    batch_number VARCHAR(255) NULL,
    expiry TEXT NULL,
    pack_size INTEGER NULL,
    pack_qty NUMERIC(15,2) NOT NULL DEFAULT 0,
    unit_qty INTEGER NOT NULL DEFAULT 0,
    quantity_units INTEGER NOT NULL DEFAULT 0,
    unit_cost NUMERIC(15,4) NOT NULL DEFAULT 0,
    total_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    unit_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT home_issue_items_issue_fk FOREIGN KEY (home_issue_id) REFERENCES home_issues (id) ON DELETE CASCADE
  );
CREATE UNIQUE INDEX IF NOT EXISTS home_issue_categories_code_unique ON home_issue_categories (code);
CREATE UNIQUE INDEX IF NOT EXISTS home_issues_posted_number_unique ON home_issues (posted_number);
CREATE INDEX IF NOT EXISTS idx_home_issues_date ON home_issues (issue_date);
CREATE INDEX IF NOT EXISTS idx_home_issue_items_issue ON home_issue_items (home_issue_id);
