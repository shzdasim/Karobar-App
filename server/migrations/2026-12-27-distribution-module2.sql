-- Distribution Module 2 (2026-12-27, Malik-approved design + decisions):
-- Company Claims, Recovery collections, saved group reports, day closes,
-- dead-stock action drafts. Additive only; claims never post money or
-- remove stock by themselves (settlement is the only posting moment).

CREATE TABLE IF NOT EXISTS distribution_claims (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_number VARCHAR(40) NOT NULL, company_id BIGINT UNSIGNED NOT NULL,
      supplier_id BIGINT UNSIGNED NULL, claim_type VARCHAR(100) NOT NULL DEFAULT 'Expiry',
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      claim_date DATE NOT NULL, sent_date DATE NULL, approved_date DATE NULL,
      settled_date DATE NULL, rejected_date DATE NULL,
      company_reference VARCHAR(255) NULL, purchase_invoice_id BIGINT UNSIGNED NULL,
      claim_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      approved_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      settled_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      revision INT NOT NULL DEFAULT 1, is_opening TINYINT(1) NOT NULL DEFAULT 0,
      internally_approved TINYINT(1) NOT NULL DEFAULT 0,
      notes TEXT NULL, created_by BIGINT UNSIGNED NULL, approved_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_claims_number_unique (claim_number),
      KEY idx_dist_claims_company_status (company_id, status),
      KEY idx_dist_claims_status_sent (status, sent_date),
      CONSTRAINT dist_claims_company_fk FOREIGN KEY (company_id)
        REFERENCES distribution_companies (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_claim_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_id BIGINT UNSIGNED NOT NULL, product_id BIGINT UNSIGNED NULL,
      product_name VARCHAR(255) NULL, batch_id BIGINT UNSIGNED NULL,
      batch_number VARCHAR(255) NULL, expiry_date DATE NULL,
      quantity DECIMAL(15,3) NOT NULL DEFAULT 0,
      rate DECIMAL(15,2) NOT NULL DEFAULT 0,
      claim_percent DECIMAL(7,2) NOT NULL DEFAULT 100,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_claim_items_claim (claim_id),
      CONSTRAINT dist_claim_items_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_claim_documents (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_id BIGINT UNSIGNED NOT NULL, phone_upload_inbox_id BIGINT UNSIGNED NULL,
      source VARCHAR(20) NOT NULL DEFAULT 'upload',
      original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NULL,
      mime_type VARCHAR(100) NULL, size_bytes BIGINT NOT NULL DEFAULT 0,
      uploaded_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_claim_docs_claim (claim_id),
      CONSTRAINT dist_claim_docs_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_claim_events (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_id BIGINT UNSIGNED NOT NULL, event VARCHAR(40) NOT NULL,
      from_status VARCHAR(20) NULL, to_status VARCHAR(20) NULL,
      amount DECIMAL(15,2) NULL, note TEXT NULL, user_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_claim_events_claim (claim_id),
      CONSTRAINT dist_claim_events_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_claim_settlements (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_id BIGINT UNSIGNED NOT NULL, settlement_type VARCHAR(32) NOT NULL,
      amount DECIMAL(15,2) NOT NULL, applied_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      settlement_date DATE NOT NULL, supplier_id BIGINT UNSIGNED NULL,
      account_id BIGINT UNSIGNED NULL, payment_id BIGINT UNSIGNED NULL,
      account_transaction_id BIGINT UNSIGNED NULL,
      purchase_invoice_id BIGINT UNSIGNED NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'posted',
      reference VARCHAR(255) NULL, notes TEXT NULL, created_by BIGINT UNSIGNED NULL,
      cancelled_by BIGINT UNSIGNED NULL, cancelled_at DATETIME NULL,
      cancel_reason TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_claim_settle_claim (claim_id, status),
      CONSTRAINT dist_claim_settle_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_recovery_collections (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      payment_id BIGINT UNSIGNED NOT NULL, customer_id BIGINT UNSIGNED NOT NULL,
      salesman_id BIGINT UNSIGNED NULL, collection_date DATE NOT NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      advance_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      method VARCHAR(50) NOT NULL DEFAULT 'cash', notes TEXT NULL,
      created_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_recovery_payment_unique (payment_id),
      KEY idx_dist_recovery_date (collection_date, salesman_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_saved_reports (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      user_id BIGINT UNSIGNED NULL, name VARCHAR(255) NOT NULL,
      report_type VARCHAR(32) NOT NULL, group_by VARCHAR(32) NOT NULL,
      compare_mode VARCHAR(32) NOT NULL DEFAULT 'previous_month',
      filters TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_day_closes (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      close_date DATE NOT NULL, account_id BIGINT UNSIGNED NOT NULL,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      counted_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      difference DECIMAL(15,2) NOT NULL DEFAULT 0,
      difference_posted TINYINT(1) NOT NULL DEFAULT 0,
      account_transaction_id BIGINT UNSIGNED NULL, note TEXT NULL,
      closed_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_day_close_unique (close_date, account_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_action_drafts (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      kind VARCHAR(32) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'draft',
      product_ids TEXT NULL, supplier_id BIGINT UNSIGNED NULL,
      company_id BIGINT UNSIGNED NULL, linked_type VARCHAR(40) NULL,
      linked_id BIGINT UNSIGNED NULL,
      total_value DECIMAL(15,2) NOT NULL DEFAULT 0, notes TEXT NULL,
      created_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE settings ADD COLUMN `distribution_claims_enabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_claim_approval_required` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_claim_types` TEXT NULL;
ALTER TABLE settings ADD COLUMN `distribution_claim_expiry_window_days` INT NOT NULL DEFAULT 90;
ALTER TABLE settings ADD COLUMN `distribution_claim_settlement_default` VARCHAR(32) NOT NULL DEFAULT 'credit_note';
ALTER TABLE settings ADD COLUMN `distribution_recovery_print_default` VARCHAR(16) NOT NULL DEFAULT 'a4';
ALTER TABLE settings ADD COLUMN `distribution_recovery_urdu_headings` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_recovery_show_zero_balance` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_collection_allocation_default` VARCHAR(16) NOT NULL DEFAULT 'oldest_first';
ALTER TABLE settings ADD COLUMN `distribution_dead_stock_days` INT NOT NULL DEFAULT 90;
ALTER TABLE settings ADD COLUMN `distribution_report_compare_default` VARCHAR(32) NOT NULL DEFAULT 'previous_month';
ALTER TABLE sale_invoices ADD COLUMN `distribution_customer_type` VARCHAR(100) NULL;
-- No new indexes on sale/purchase invoices or items: date/posted_date/
-- product_id lookups are already served by idx_si_date_cover,
-- idx_pur_inv_posted_date, idx_sii_product_id and idx_pii_product_id.
-- An earlier draft of this (then unpushed) migration created prefix/
-- exact duplicates of those; drop them so a DB that applied the draft
-- is cleaned on upgrade (migrator ignores 1091 when absent).
ALTER TABLE sale_invoices DROP INDEX idx_sale_inv_date;
ALTER TABLE purchase_invoices DROP INDEX idx_purchase_inv_posted_date;
ALTER TABLE sale_invoice_items DROP INDEX idx_sale_items_product;
ALTER TABLE purchase_invoice_items DROP INDEX idx_purchase_items_product;
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('claims.view', 'sanctum'), ('claims.create', 'sanctum'), ('claims.approve', 'sanctum'), ('claims.settle', 'sanctum'), ('recovery.view', 'sanctum'), ('recovery.collect', 'sanctum'), ('distribution.reports.view', 'sanctum'), ('distribution.reports.export', 'sanctum'), ('books.view', 'sanctum'), ('books.close', 'sanctum'), ('dead-stock.view', 'sanctum'), ('dead-stock.action', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('claims.view', 'claims.create', 'claims.approve', 'claims.settle', 'recovery.view', 'recovery.collect', 'distribution.reports.view', 'distribution.reports.export', 'books.view', 'books.close', 'dead-stock.view', 'dead-stock.action');
