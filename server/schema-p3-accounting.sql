-- Karobar-App Phase 3 — Accounting / financial accounts / expenses schema.
-- Idempotent fragment: CREATE TABLE IF NOT EXISTS + INSERT IGNORE seeds.
-- Port of Laravel migrations:
--   2026_10_23_000008_create_financial_accounts_tables.php
--   2026_10_23_000009_add_code_and_icon_to_accounts_table.php
--   2026_10_23_000010_create_expenses_and_categories_tables.php
--   2026_10_29_000001_create_accounting_and_tax_engine_tables.php
-- Apply: mysql -uroot --socket=/var/run/mysqld/mysqld.sock karobar < server/schema-p3-accounting.sql
-- NOTE: expenses.cash_drawer_session_id has NO foreign key — the
-- cash_drawer_sessions table belongs to the (not yet ported) cash-drawer
-- module, so the column is a plain nullable BIGINT until that lands.

CREATE TABLE IF NOT EXISTS accounts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  type VARCHAR(50) NOT NULL DEFAULT 'bank',
  code VARCHAR(50) NULL,
  icon VARCHAR(50) NULL,
  color VARCHAR(50) NULL,
  bank_name VARCHAR(100) NULL,
  account_number VARCHAR(100) NULL,
  opening_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
  current_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY accounts_type_index (type),
  KEY accounts_code_index (code),
  KEY accounts_is_active_index (is_active),
  KEY accounts_is_default_index (is_default)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS account_transactions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  account_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NULL,
  type VARCHAR(50) NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  balance_after DECIMAL(15,2) NOT NULL DEFAULT 0,
  reference_type VARCHAR(100) NULL,
  reference_id BIGINT UNSIGNED NULL,
  description VARCHAR(255) NULL,
  transaction_date DATETIME NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY account_transactions_type_index (type),
  KEY account_transactions_reference_id_index (reference_id),
  KEY account_transactions_transaction_date_index (transaction_date),
  KEY account_transactions_account_date_index (account_id, transaction_date),
  KEY account_transactions_reference_index (reference_type, reference_id),
  CONSTRAINT account_transactions_account_id_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE,
  CONSTRAINT account_transactions_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chart_of_accounts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL,
  name VARCHAR(150) NOT NULL,
  account_type VARCHAR(30) NOT NULL,
  sub_type VARCHAR(50) NULL,
  normal_balance VARCHAR(10) NOT NULL DEFAULT 'debit',
  system_key VARCHAR(60) NULL,
  opening_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
  is_system TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  description VARCHAR(500) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY chart_of_accounts_code_unique (code),
  UNIQUE KEY chart_of_accounts_system_key_unique (system_key),
  KEY chart_of_accounts_account_type_index (account_type),
  KEY chart_of_accounts_sub_type_index (sub_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS journal_entries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  entry_number VARCHAR(50) NOT NULL,
  entry_date DATE NOT NULL,
  reference_type VARCHAR(50) NOT NULL DEFAULT 'manual',
  reference_number VARCHAR(100) NULL,
  account_id BIGINT UNSIGNED NULL,
  description VARCHAR(500) NOT NULL,
  total_debit DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_credit DECIMAL(15,2) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'posted',
  created_by BIGINT UNSIGNED NULL,
  reversed_by BIGINT UNSIGNED NULL,
  reversed_at DATETIME NULL,
  reversal_reason VARCHAR(500) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY journal_entries_entry_number_unique (entry_number),
  KEY journal_entries_entry_date_index (entry_date),
  KEY journal_entries_reference_type_index (reference_type),
  KEY journal_entries_account_id_index (account_id),
  KEY journal_entries_status_index (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS journal_entry_lines (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  journal_entry_id BIGINT UNSIGNED NOT NULL,
  chart_of_account_id BIGINT UNSIGNED NOT NULL,
  party_type VARCHAR(30) NULL,
  party_id BIGINT UNSIGNED NULL,
  description VARCHAR(300) NULL,
  debit DECIMAL(15,2) NOT NULL DEFAULT 0,
  credit DECIMAL(15,2) NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY journal_entry_lines_coa_entry_index (chart_of_account_id, journal_entry_id),
  CONSTRAINT journal_entry_lines_journal_entry_id_fk FOREIGN KEY (journal_entry_id) REFERENCES journal_entries (id) ON DELETE CASCADE,
  CONSTRAINT journal_entry_lines_chart_of_account_id_fk FOREIGN KEY (chart_of_account_id) REFERENCES chart_of_accounts (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tax_rates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  code VARCHAR(40) NOT NULL,
  rate DECIMAL(8,2) NOT NULL DEFAULT 0,
  type VARCHAR(30) NOT NULL DEFAULT 'both',
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  description VARCHAR(300) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY tax_rates_code_unique (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS expense_categories (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  code VARCHAR(50) NULL,
  description TEXT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY expense_categories_code_unique (code),
  KEY expense_categories_is_active_index (is_active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS expenses (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  expense_number VARCHAR(50) NOT NULL,
  expense_category_id BIGINT UNSIGNED NOT NULL,
  account_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  cash_drawer_session_id BIGINT UNSIGNED NULL,
  amount DECIMAL(15,2) NOT NULL,
  date DATE NOT NULL,
  payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
  reference_number VARCHAR(100) NULL,
  payee VARCHAR(255) NULL,
  description TEXT NULL,
  receipt_path VARCHAR(500) NULL,
  is_recurring TINYINT(1) NOT NULL DEFAULT 0,
  recurring_frequency VARCHAR(50) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  UNIQUE KEY expenses_expense_number_unique (expense_number),
  KEY expenses_expense_number_index (expense_number),
  KEY expenses_date_index (date),
  KEY expenses_date_category_index (date, expense_category_id),
  KEY expenses_payment_method_date_index (payment_method, date),
  CONSTRAINT expenses_expense_category_id_fk FOREIGN KEY (expense_category_id) REFERENCES expense_categories (id) ON DELETE CASCADE,
  CONSTRAINT expenses_account_id_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
  CONSTRAINT expenses_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---- Idempotent seeds (mirrors the Laravel migrations) ----

-- Default Cash in Hand (Drawer) account, only when the table is empty.
INSERT INTO accounts (name, type, code, icon, color, bank_name, account_number, opening_balance, current_balance, is_active, is_default, notes, created_at, updated_at)
SELECT 'Cash in Hand (Drawer)', 'cash', 'cash_drawer', 'drawer', '#10b981', NULL, NULL, 0, 0, 1, 1, 'Primary cash counter / drawer balance', NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM accounts);

-- Standard Chart of Accounts (2026_10_29_000001).
INSERT IGNORE INTO chart_of_accounts (code, name, account_type, sub_type, normal_balance, system_key, opening_balance, is_system, is_active, description, created_at, updated_at) VALUES
('1010', 'Cash & Bank Equivalents (Treasury)', 'asset', 'cash_bank', 'debit', 'cash_and_banks', 0, 1, 1, 'Cash in hand, active drawers, commercial bank accounts, and mobile wallets', NOW(), NOW()),
('1200', 'Accounts Receivable (Trade Debtors)', 'asset', 'accounts_receivable', 'debit', 'accounts_receivable', 0, 1, 1, 'Receivable balances due from credit customers', NOW(), NOW()),
('1300', 'Merchandise Inventory (Stock-on-Hand)', 'asset', 'inventory', 'debit', 'merchandise_inventory', 0, 1, 1, 'On-hand product inventory valued at weighted-average cost', NOW(), NOW()),
('1400', 'Input Tax Receivable (Purchase GST/VAT)', 'asset', 'tax_receivable', 'debit', 'input_tax_receivable', 0, 1, 1, 'Input sales tax / VAT paid on supplier purchases claimable against output tax', NOW(), NOW()),
('1500', 'Prepayments & Supplier Advances', 'asset', 'current_asset', 'debit', 'supplier_advances', 0, 0, 1, 'Advance payments, security deposits, and prepaid store expenses', NOW(), NOW()),
('1600', 'Store Equipment, Fixtures & Fixed Assets', 'asset', 'fixed_asset', 'debit', 'fixed_assets', 0, 0, 1, 'Shelving, refrigerators, generators, POS hardware, and vehicles', NOW(), NOW()),
('2100', 'Accounts Payable (Trade Creditors)', 'liability', 'accounts_payable', 'credit', 'accounts_payable', 0, 1, 1, 'Payable balances owed to pharmaceutical & wholesale suppliers', NOW(), NOW()),
('2200', 'Output Tax Payable (Sales GST/VAT)', 'liability', 'tax_payable', 'credit', 'output_tax_payable', 0, 1, 1, 'Output GST / VAT collected on customer sales invoices', NOW(), NOW()),
('2300', 'Withholding Tax (WHT) & Statutory Dues Payable', 'liability', 'tax_payable', 'credit', 'withholding_tax_payable', 0, 0, 1, 'Withholding tax deducted on supplier payments and statutory obligations', NOW(), NOW()),
('2400', 'Accrued Expenses & Short-Term Liabilities', 'liability', 'current_liability', 'credit', 'accrued_liabilities', 0, 0, 1, 'Unpaid utility bills, rent accruals, and customer credit notes', NOW(), NOW()),
('3100', 'Owner''s Capital & Opening Equity Reserve', 'equity', 'equity', 'credit', 'owners_capital', 0, 1, 1, 'Owner capital contributions and opening inventory/treasury equity reserve', NOW(), NOW()),
('3200', 'Owner''s Drawings & Distributions', 'equity', 'equity', 'debit', 'owners_drawings', 0, 0, 1, 'Personal withdrawals and profit distributions to owners/partners', NOW(), NOW()),
('3300', 'Retained Earnings & Cumulative Net Income', 'equity', 'equity', 'credit', 'retained_earnings', 0, 1, 1, 'Accumulated net operating earnings retained in the business', NOW(), NOW()),
('4100', 'Gross Sales Revenue (Retail & Wholesale)', 'revenue', 'sales_revenue', 'credit', 'gross_sales_revenue', 0, 1, 1, 'Gross revenue from retail counter and wholesale distribution sales', NOW(), NOW()),
('4200', 'Sales Returns & Allowances (Contra-Revenue)', 'revenue', 'contra_revenue', 'debit', 'sales_returns', 0, 1, 1, 'Merchandise returned by customers (net of tax)', NOW(), NOW()),
('4300', 'Sales Discounts Allowed (Contra-Revenue)', 'revenue', 'contra_revenue', 'debit', 'sales_discounts', 0, 1, 1, 'Line-item and invoice-level promotional/trade discounts granted to customers', NOW(), NOW()),
('4400', 'Other Operating Income & Supplier Rebates', 'revenue', 'other_income', 'credit', 'other_income', 0, 0, 1, 'Purchase trade discounts, supplier rebates, and miscellaneous income', NOW(), NOW()),
('5100', 'Cost of Goods Sold (COGS)', 'expense', 'cogs', 'debit', 'cost_of_goods_sold', 0, 1, 1, 'Direct inventory cost of items sold (net of returned item cost)', NOW(), NOW()),
('5200', 'Inventory Shrinkage, Quarantine & Expiry Write-Offs', 'expense', 'cogs', 'debit', 'inventory_shrinkage', 0, 1, 1, 'Expired batch disposals, quarantine write-offs, and negative stocktake variances', NOW(), NOW()),
('5300', 'Store Operating & Administrative Expenses (OpEx)', 'expense', 'operating_expense', 'debit', 'operating_expenses', 0, 1, 1, 'Rent, salaries, electricity, delivery fuel, and general store expenses', NOW(), NOW()),
('5400', 'Depreciation & Amortization Expense', 'expense', 'operating_expense', 'debit', 'depreciation_expense', 0, 0, 1, 'Periodic depreciation of store equipment, fixtures, and vehicles', NOW(), NOW());

-- Standard statutory tax rates (2026_10_29_000001).
INSERT IGNORE INTO tax_rates (name, code, rate, type, is_default, is_active, description, created_at, updated_at) VALUES
('Standard GST / VAT (18%)', 'GST-18', 18.00, 'both', 1, 1, 'Standard statutory General Sales Tax (18%)', NOW(), NOW()),
('Standard GST (17%)', 'GST-17', 17.00, 'both', 0, 1, 'Standard Sales Tax 17%', NOW(), NOW()),
('Reduced Retail / Pharma Tax (5%)', 'GST-5', 5.00, 'both', 0, 1, 'Reduced statutory tax rate (5%)', NOW(), NOW()),
('Further Tax - Unregistered Buyer (4%)', 'FT-4', 4.00, 'sales', 0, 1, 'Further tax on wholesale supplies to unregistered persons', NOW(), NOW()),
('Advance / Withholding Tax u/s 236G/H (1%)', 'WHT-1', 1.00, 'withholding', 0, 1, 'Advance withholding tax on distribution / retail supplies', NOW(), NOW()),
('Zero-Rated / Essential Medicine (0%)', 'ZERO-0', 0.00, 'both', 0, 1, 'Zero-rated / Essential pharmaceutical or grocery supplies', NOW(), NOW());

-- Default expense categories (2026_10_23_000010).
INSERT IGNORE INTO expense_categories (name, code, description, is_active, created_at, updated_at) VALUES
('Shop / Premises Rent', 'rent', 'Store, shop, warehouse or premises rent', 1, NOW(), NOW()),
('Salaries & Staff Wages', 'salaries', 'Staff monthly salaries, commission, and daily wages', 1, NOW(), NOW()),
('Electricity & Utilities', 'utilities', 'WAPDA / K-Electric, Sui Gas, Water, and utility bills', 1, NOW(), NOW()),
('Generator & Fuel', 'fuel', 'Petrol/diesel for generator, delivery bikes, or UPS', 1, NOW(), NOW()),
('Tea & Refreshments (Kharcha)', 'refreshments', 'Daily staff tea, customer hospitality, and store petty cash', 1, NOW(), NOW()),
('Maintenance & Repairs', 'maintenance', 'AC servicing, electrical, furniture, shop fixtures repairs', 1, NOW(), NOW()),
('Packaging & Bags', 'packaging', 'Shopping shopper bags, medicine covers, cartons, tape', 1, NOW(), NOW()),
('Delivery, Courier & Carriage', 'delivery', 'Delivery boy fuel, local cargo, courier charges', 1, NOW(), NOW()),
('Printing & Office Supplies', 'stationery', 'Thermal paper rolls, invoice pads, stationery, cleaning items', 1, NOW(), NOW()),
('Licenses, Taxes & Fees', 'licenses', 'Drug license renewal, trade license, municipal taxes', 1, NOW(), NOW()),
('Bank & POS Card Charges', 'bank_charges', 'Bank transaction fees, POS machine merchant swipe charges', 1, NOW(), NOW()),
('Marketing & Signboards', 'marketing', 'Shop signboards, banners, social media promotions', 1, NOW(), NOW()),
('Miscellaneous / General', 'miscellaneous', 'Other general operational and ad-hoc business expenses', 1, NOW(), NOW());
