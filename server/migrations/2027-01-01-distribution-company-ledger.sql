-- Company Ledger + Purchase-to-Principal (Missing-features Module 1, 2027-01-01).
-- Derived ledger: allocations + approved claims/settlements + manual
-- entries (opening/payment/receipt/adjustment/reversal). Opening
-- COMPANYS balances park in review batches and post only on approval.
-- Runtime ensure in services/distributionCompanyLedger.js is the backstop.
CREATE TABLE IF NOT EXISTS distribution_company_ledger_entries (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      company_id BIGINT UNSIGNED NOT NULL,
      entry_type VARCHAR(20) NOT NULL, entry_date DATE NOT NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      signed_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      method VARCHAR(20) NULL,
      account_id BIGINT UNSIGNED NULL, account_transaction_id BIGINT UNSIGNED NULL,
      supplier_id BIGINT UNSIGNED NULL,
      reference VARCHAR(255) NULL, note TEXT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'posted',
      source_type VARCHAR(40) NULL, source_id BIGINT UNSIGNED NULL,
      reverses_entry_id BIGINT UNSIGNED NULL, reversed_by_entry_id BIGINT UNSIGNED NULL,
      reversal_reason TEXT NULL, created_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_co_ledger_source_unique (source_type, source_id),
      UNIQUE KEY dist_co_ledger_reverses_unique (reverses_entry_id),
      KEY idx_dist_co_ledger_company_date (company_id, entry_date),
      CONSTRAINT dist_co_ledger_company_fk FOREIGN KEY (company_id)
        REFERENCES distribution_companies (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_purchase_company_allocations (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      purchase_invoice_id BIGINT UNSIGNED NOT NULL,
      company_id BIGINT UNSIGNED NOT NULL, supplier_id BIGINT UNSIGNED NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      allocation_date DATE NOT NULL, due_date DATE NULL,
      reference VARCHAR(255) NULL, note TEXT NULL,
      created_by BIGINT UNSIGNED NULL, updated_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_pca_unique (purchase_invoice_id, company_id),
      KEY idx_dist_pca_company (company_id, due_date),
      KEY idx_dist_pca_invoice (purchase_invoice_id),
      CONSTRAINT dist_pca_invoice_fk FOREIGN KEY (purchase_invoice_id)
        REFERENCES purchase_invoices (id) ON DELETE CASCADE,
      CONSTRAINT dist_pca_company_fk FOREIGN KEY (company_id)
        REFERENCES distribution_companies (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_company_opening_batches (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      source VARCHAR(40) NOT NULL DEFAULT 'manual',
      status VARCHAR(20) NOT NULL DEFAULT 'parked',
      reference VARCHAR(255) NULL, note TEXT NULL,
      idempotency_key VARCHAR(128) NULL,
      total_payable DECIMAL(15,2) NOT NULL DEFAULT 0,
      total_receivable DECIMAL(15,2) NOT NULL DEFAULT 0,
      created_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_co_open_batch_idem_unique (idempotency_key)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_company_opening_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      batch_id BIGINT UNSIGNED NOT NULL,
      company_name VARCHAR(255) NOT NULL, company_code VARCHAR(50) NULL,
      matched_company_id BIGINT UNSIGNED NULL,
      match_status VARCHAR(20) NOT NULL DEFAULT 'new',
      supplier_id BIGINT UNSIGNED NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      direction VARCHAR(20) NOT NULL DEFAULT 'payable',
      signed_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      entry_date DATE NOT NULL,
      reference VARCHAR(255) NULL, note TEXT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'parked',
      approved_company_id BIGINT UNSIGNED NULL, ledger_entry_id BIGINT UNSIGNED NULL,
      decided_by BIGINT UNSIGNED NULL, decided_at DATETIME NULL,
      decision_reason TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_co_open_items_batch (batch_id, status),
      KEY idx_dist_co_open_items_company (matched_company_id, status),
      CONSTRAINT dist_co_open_item_batch_fk FOREIGN KEY (batch_id)
        REFERENCES distribution_company_opening_batches (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_company_ledger_audit (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      company_id BIGINT UNSIGNED NULL,
      entity_type VARCHAR(40) NOT NULL, entity_id BIGINT UNSIGNED NULL,
      action VARCHAR(40) NOT NULL,
      amount DECIMAL(15,2) NULL, signed_amount DECIMAL(15,2) NULL,
      reason TEXT NULL, before_json TEXT NULL, after_json TEXT NULL,
      user_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_co_ledger_audit_company (company_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE settings ADD COLUMN `distribution_purchase_company_mode` VARCHAR(16) NOT NULL DEFAULT 'warn';
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('distribution.company_ledger', 'sanctum'), ('distribution.company_ledger.view', 'sanctum'), ('distribution.company_ledger.manage', 'sanctum'), ('distribution.company_ledger.approve-opening', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('distribution.company_ledger', 'distribution.company_ledger.view', 'distribution.company_ledger.manage', 'distribution.company_ledger.approve-opening');
