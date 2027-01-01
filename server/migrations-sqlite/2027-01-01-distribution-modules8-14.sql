-- Missing-features Modules 8-14 (2027-01-01): Urdu Reports, Company
-- Excel Formats, Warranty Splitting, Cheque Register, Samples
-- Register, Shift Sales, Invoice Book Serials. Cheque money moves
-- through payments; sample stock is separate from sale stock;
-- shift variance journal only on approval. Runtime ensure in
-- services/distributionModules814.js is the backstop.
CREATE TABLE IF NOT EXISTS company_excel_formats (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, company_id INTEGER NULL, name VARCHAR(255) NOT NULL, columns_json TEXT NOT NULL, is_default TINYINT(1) NOT NULL DEFAULT 0, reminder_enabled TINYINT(1) NOT NULL DEFAULT 1, last_downloaded_at TEXT NULL, last_downloaded_month VARCHAR(7) NULL, created_by INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT uq_excel_format_company_name UNIQUE (company_id, name));
CREATE TABLE IF NOT EXISTS warranty_groups (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, name VARCHAR(255) NOT NULL, months INT NOT NULL DEFAULT 0, terms TEXT NULL, is_active TINYINT(1) NOT NULL DEFAULT 1, created_by INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT uq_warranty_group_name UNIQUE (name));
CREATE TABLE IF NOT EXISTS cheque_register (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, direction VARCHAR(16) NOT NULL DEFAULT 'received', party_type VARCHAR(16) NOT NULL, party_id INTEGER NULL, payment_id INTEGER NULL, cheque_number VARCHAR(100) NOT NULL, bank_name VARCHAR(255) NULL, cheque_date DATE NULL, amount REAL NOT NULL DEFAULT 0, status VARCHAR(16) NOT NULL DEFAULT 'received', deposit_account_id INTEGER NULL, deposited_at TEXT NULL, cleared_at TEXT NULL, bounced_at TEXT NULL, bounce_reason TEXT NULL, bounce_charge REAL NOT NULL DEFAULT 0, charge_ledger_id INTEGER NULL, notes TEXT NULL, opening_batch_id INTEGER NULL, created_by INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT uq_cheque_register_payment UNIQUE (payment_id));
CREATE TABLE IF NOT EXISTS sample_stock (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, product_id INTEGER NULL, company_id INTEGER NULL, batch_number VARCHAR(100) NULL, expiry_date DATE NULL, qty_received REAL NOT NULL DEFAULT 0, qty_on_hand REAL NOT NULL DEFAULT 0, received_date DATE NULL, source VARCHAR(255) NULL, notes TEXT NULL, opening_batch_id INTEGER NULL, created_by INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sample_issues (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, sample_stock_id INTEGER NULL, product_id INTEGER NULL, doctor_id INTEGER NULL, med_rep_id INTEGER NULL, visit_id INTEGER NULL, visit_sample_id INTEGER NULL, qty REAL NOT NULL DEFAULT 0, issue_date DATE NULL, notes TEXT NULL, created_by INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT uq_sample_issue_visit_sample UNIQUE (visit_sample_id));
CREATE TABLE IF NOT EXISTS shifts (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, user_id INTEGER NULL, shift_name VARCHAR(100) NULL, opened_at TEXT NULL, closed_at TEXT NULL, opening_float REAL NOT NULL DEFAULT 0, expected_cash REAL NULL, counted_cash REAL NULL, variance REAL NULL, status VARCHAR(24) NOT NULL DEFAULT 'open', approved_by INTEGER NULL, approved_at TEXT NULL, journal_entry_id INTEGER NULL, notes TEXT NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS invoice_books (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, book_name VARCHAR(255) NOT NULL, prefix VARCHAR(32) NULL, serial_from INT NOT NULL, serial_to INT NOT NULL, issued_to_user_id INTEGER NULL, issued_date DATE NULL, status VARCHAR(16) NOT NULL DEFAULT 'active', notes TEXT NULL, created_by INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS invoice_book_serials (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, book_id INTEGER NULL, serial_no INT NOT NULL, serial_label VARCHAR(64) NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'unused', sale_invoice_id INTEGER NULL, invoice_ref VARCHAR(100) NULL, used_date DATE NULL, cancelled_reason TEXT NULL, opening_batch_id INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT uq_book_serial_no UNIQUE (book_id, serial_no), CONSTRAINT uq_book_serial_label UNIQUE (serial_label));
CREATE TABLE IF NOT EXISTS modules814_audit (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, module VARCHAR(32) NOT NULL, action VARCHAR(64) NOT NULL, entity_type VARCHAR(64) NULL, entity_id INTEGER NULL, detail_json TEXT NULL, user_id INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS modules814_opening_batches (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, kind VARCHAR(32) NOT NULL, batch_hash VARCHAR(64) NOT NULL, detail_json TEXT NULL, created_by INTEGER NULL, created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT uq_opening_kind_hash UNIQUE (kind, batch_hash));
ALTER TABLE settings ADD COLUMN `store_urdu_name` VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN `store_urdu_address` TEXT NULL;
ALTER TABLE settings ADD COLUMN `urdu_reports_paper_default` VARCHAR(16) NOT NULL DEFAULT 'a4';
ALTER TABLE settings ADD COLUMN `excel_formats_reminder_enabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `excel_formats_reminder_day` INT NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `warranty_split_enabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `warranty_terms_text` TEXT NULL;
ALTER TABLE settings ADD COLUMN `cheque_bounce_charge` DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `cheque_due_alert_days` INT NOT NULL DEFAULT 3;
ALTER TABLE settings ADD COLUMN `samples_expiry_alert_days` INT NOT NULL DEFAULT 30;
ALTER TABLE settings ADD COLUMN `shift_require_mode` VARCHAR(16) NOT NULL DEFAULT 'off';
ALTER TABLE settings ADD COLUMN `shift_variance_approval_required` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `invoice_book_mode` VARCHAR(16) NOT NULL DEFAULT 'off';
ALTER TABLE suppliers ADD COLUMN `urdu_name` VARCHAR(255) NULL;
ALTER TABLE suppliers ADD COLUMN `urdu_address` TEXT NULL;
ALTER TABLE products ADD COLUMN `warranty_group` VARCHAR(255) NULL;
ALTER TABLE products ADD COLUMN `warranty_months` INT NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN `warranty_terms` TEXT NULL;
ALTER TABLE products ADD COLUMN `is_sample_only` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN `shift_id` INTEGER NULL;
ALTER TABLE sale_invoices ADD COLUMN `invoice_book_id` INTEGER NULL;
ALTER TABLE sale_invoices ADD COLUMN `invoice_book_serial` VARCHAR(64) NULL;
ALTER TABLE sale_invoice_items ADD COLUMN `warranty_serial` VARCHAR(100) NULL;
INSERT OR IGNORE INTO chart_of_accounts (code, name, account_type, sub_type, normal_balance, system_key, opening_balance, is_system, is_active, description)
VALUES ('5450', 'Cash Short / Over (Shift Variance)', 'expense', 'cash_short_over', 'debit', 'cash_short_over', 0, 1, 1, 'Approved counter shift cash variance only');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('printing.urdu_reports', 'sanctum'), ('printing.urdu_reports.view', 'sanctum'), ('distribution.excel_formats', 'sanctum'), ('distribution.excel_formats.view', 'sanctum'), ('distribution.excel_formats.manage', 'sanctum'), ('sales.warranty', 'sanctum'), ('sales.warranty.view', 'sanctum'), ('sales.warranty.manage', 'sanctum'), ('money.cheques', 'sanctum'), ('money.cheques.view', 'sanctum'), ('money.cheques.manage', 'sanctum'), ('distribution.samples', 'sanctum'), ('distribution.samples.view', 'sanctum'), ('distribution.samples.manage', 'sanctum'), ('money.shifts', 'sanctum'), ('money.shifts.view', 'sanctum'), ('money.shifts.manage', 'sanctum'), ('money.shifts.approve', 'sanctum'), ('sales.invoice_books', 'sanctum'), ('sales.invoice_books.view', 'sanctum'), ('sales.invoice_books.manage', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('printing.urdu_reports', 'printing.urdu_reports.view', 'distribution.excel_formats', 'distribution.excel_formats.view', 'distribution.excel_formats.manage', 'sales.warranty', 'sales.warranty.view', 'sales.warranty.manage', 'money.cheques', 'money.cheques.view', 'money.cheques.manage', 'distribution.samples', 'distribution.samples.view', 'distribution.samples.manage', 'money.shifts', 'money.shifts.view', 'money.shifts.manage', 'money.shifts.approve', 'sales.invoice_books', 'sales.invoice_books.view', 'sales.invoice_books.manage');
