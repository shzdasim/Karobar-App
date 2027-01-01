-- Company Ledger + Purchase-to-Principal (Missing-features Module 1, 2027-01-01).
-- Derived ledger: allocations + approved claims/settlements + manual
-- entries (opening/payment/receipt/adjustment/reversal). Opening
-- COMPANYS balances park in review batches and post only on approval.
-- Runtime ensure in services/distributionCompanyLedger.js is the backstop.
CREATE TABLE IF NOT EXISTS distribution_company_ledger_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        company_id INTEGER NOT NULL,
        entry_type VARCHAR(20) NOT NULL,
        entry_date TEXT NOT NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        signed_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        method VARCHAR(20) NULL,
        account_id INTEGER NULL, account_transaction_id INTEGER NULL,
        supplier_id INTEGER NULL,
        reference VARCHAR(255) NULL, note TEXT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'posted',
        source_type VARCHAR(40) NULL, source_id INTEGER NULL,
        reverses_entry_id INTEGER NULL, reversed_by_entry_id INTEGER NULL,
        reversal_reason TEXT NULL,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_co_ledger_company_fk FOREIGN KEY (company_id)
          REFERENCES distribution_companies (id) ON DELETE RESTRICT,
        CONSTRAINT dist_co_ledger_source_unique UNIQUE (source_type, source_id),
        CONSTRAINT dist_co_ledger_reverses_unique UNIQUE (reverses_entry_id));

CREATE TABLE IF NOT EXISTS distribution_purchase_company_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        purchase_invoice_id INTEGER NOT NULL,
        company_id INTEGER NOT NULL,
        supplier_id INTEGER NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        allocation_date TEXT NOT NULL, due_date TEXT NULL,
        reference VARCHAR(255) NULL, note TEXT NULL,
        created_by INTEGER NULL, updated_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_pca_invoice_fk FOREIGN KEY (purchase_invoice_id)
          REFERENCES purchase_invoices (id) ON DELETE CASCADE,
        CONSTRAINT dist_pca_company_fk FOREIGN KEY (company_id)
          REFERENCES distribution_companies (id) ON DELETE RESTRICT,
        CONSTRAINT dist_pca_unique UNIQUE (purchase_invoice_id, company_id));

CREATE TABLE IF NOT EXISTS distribution_company_opening_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        source VARCHAR(40) NOT NULL DEFAULT 'manual',
        status VARCHAR(20) NOT NULL DEFAULT 'parked',
        reference VARCHAR(255) NULL, note TEXT NULL,
        idempotency_key VARCHAR(128) NULL,
        total_payable NUMERIC(15,2) NOT NULL DEFAULT 0,
        total_receivable NUMERIC(15,2) NOT NULL DEFAULT 0,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_co_open_batch_idem_unique UNIQUE (idempotency_key));

CREATE TABLE IF NOT EXISTS distribution_company_opening_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        batch_id INTEGER NOT NULL,
        company_name VARCHAR(255) NOT NULL, company_code VARCHAR(50) NULL,
        matched_company_id INTEGER NULL, match_status VARCHAR(20) NOT NULL DEFAULT 'new',
        supplier_id INTEGER NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        direction VARCHAR(20) NOT NULL DEFAULT 'payable',
        signed_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        entry_date TEXT NOT NULL,
        reference VARCHAR(255) NULL, note TEXT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'parked',
        approved_company_id INTEGER NULL, ledger_entry_id INTEGER NULL,
        decided_by INTEGER NULL, decided_at TEXT NULL, decision_reason TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_co_open_item_batch_fk FOREIGN KEY (batch_id)
          REFERENCES distribution_company_opening_batches (id) ON DELETE CASCADE);

CREATE TABLE IF NOT EXISTS distribution_company_ledger_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        company_id INTEGER NULL,
        entity_type VARCHAR(40) NOT NULL, entity_id INTEGER NULL,
        action VARCHAR(40) NOT NULL,
        amount NUMERIC(15,2) NULL, signed_amount NUMERIC(15,2) NULL,
        reason TEXT NULL, before_json TEXT NULL, after_json TEXT NULL,
        user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE INDEX IF NOT EXISTS idx_dist_co_ledger_company_date ON distribution_company_ledger_entries (company_id, entry_date);

CREATE INDEX IF NOT EXISTS idx_dist_pca_company ON distribution_purchase_company_allocations (company_id, due_date);

CREATE INDEX IF NOT EXISTS idx_dist_pca_invoice ON distribution_purchase_company_allocations (purchase_invoice_id);

CREATE INDEX IF NOT EXISTS idx_dist_co_open_items_batch ON distribution_company_opening_items (batch_id, status);

CREATE INDEX IF NOT EXISTS idx_dist_co_open_items_company ON distribution_company_opening_items (matched_company_id, status);

CREATE INDEX IF NOT EXISTS idx_dist_co_ledger_audit_company ON distribution_company_ledger_audit (company_id, id);

ALTER TABLE settings ADD COLUMN `distribution_purchase_company_mode` VARCHAR(16) NOT NULL DEFAULT 'warn';
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('distribution.company_ledger', 'sanctum'), ('distribution.company_ledger.view', 'sanctum'), ('distribution.company_ledger.manage', 'sanctum'), ('distribution.company_ledger.approve-opening', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('distribution.company_ledger', 'distribution.company_ledger.view', 'distribution.company_ledger.manage', 'distribution.company_ledger.approve-opening');
