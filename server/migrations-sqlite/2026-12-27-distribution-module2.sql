-- Distribution Module 2 (2026-12-27, Malik-approved design + decisions):
-- Company Claims, Recovery collections, saved group reports, day closes,
-- dead-stock action drafts. Additive only; claims never post money or
-- remove stock by themselves (settlement is the only posting moment).

CREATE TABLE IF NOT EXISTS distribution_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_number VARCHAR(40) NOT NULL, company_id INTEGER NOT NULL,
        supplier_id INTEGER NULL, claim_type VARCHAR(100) NOT NULL DEFAULT 'Expiry',
        status VARCHAR(20) NOT NULL DEFAULT 'draft',
        claim_date TEXT NOT NULL, sent_date TEXT NULL, approved_date TEXT NULL,
        settled_date TEXT NULL, rejected_date TEXT NULL,
        company_reference VARCHAR(255) NULL, purchase_invoice_id INTEGER NULL,
        claim_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        approved_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        settled_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1, is_opening TINYINT(1) NOT NULL DEFAULT 0,
        internally_approved TINYINT(1) NOT NULL DEFAULT 0,
        notes TEXT NULL, created_by INTEGER NULL, approved_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claims_number_unique UNIQUE (claim_number),
        CONSTRAINT dist_claims_company_fk FOREIGN KEY (company_id)
          REFERENCES distribution_companies (id) ON DELETE RESTRICT);
CREATE TABLE IF NOT EXISTS distribution_claim_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, product_id INTEGER NULL,
        product_name VARCHAR(255) NULL, batch_id INTEGER NULL,
        batch_number VARCHAR(255) NULL, expiry_date TEXT NULL,
        quantity NUMERIC(15,3) NOT NULL DEFAULT 0,
        rate NUMERIC(15,2) NOT NULL DEFAULT 0,
        claim_percent NUMERIC(7,2) NOT NULL DEFAULT 100,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_items_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS distribution_claim_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, phone_upload_inbox_id INTEGER NULL,
        source VARCHAR(20) NOT NULL DEFAULT 'upload',
        original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NULL,
        mime_type VARCHAR(100) NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        uploaded_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_docs_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS distribution_claim_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, event VARCHAR(40) NOT NULL,
        from_status VARCHAR(20) NULL, to_status VARCHAR(20) NULL,
        amount NUMERIC(15,2) NULL, note TEXT NULL, user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_events_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS distribution_claim_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, settlement_type VARCHAR(32) NOT NULL,
        amount NUMERIC(15,2) NOT NULL, applied_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        settlement_date TEXT NOT NULL, supplier_id INTEGER NULL,
        account_id INTEGER NULL, payment_id INTEGER NULL,
        account_transaction_id INTEGER NULL, purchase_invoice_id INTEGER NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'posted',
        reference VARCHAR(255) NULL, notes TEXT NULL, created_by INTEGER NULL,
        cancelled_by INTEGER NULL, cancelled_at TEXT NULL, cancel_reason TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_settle_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE RESTRICT);
CREATE TABLE IF NOT EXISTS distribution_recovery_collections (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        payment_id INTEGER NOT NULL, customer_id INTEGER NOT NULL,
        salesman_id INTEGER NULL, collection_date TEXT NOT NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        advance_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        method VARCHAR(50) NOT NULL DEFAULT 'cash', notes TEXT NULL,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_recovery_payment_unique UNIQUE (payment_id));
CREATE TABLE IF NOT EXISTS distribution_saved_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        user_id INTEGER NULL, name VARCHAR(255) NOT NULL,
        report_type VARCHAR(32) NOT NULL, group_by VARCHAR(32) NOT NULL,
        compare_mode VARCHAR(32) NOT NULL DEFAULT 'previous_month',
        filters TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS distribution_day_closes (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        close_date TEXT NOT NULL, account_id INTEGER NOT NULL,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        counted_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        difference NUMERIC(15,2) NOT NULL DEFAULT 0,
        difference_posted TINYINT(1) NOT NULL DEFAULT 0,
        account_transaction_id INTEGER NULL, note TEXT NULL,
        closed_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_day_close_unique UNIQUE (close_date, account_id));
CREATE TABLE IF NOT EXISTS distribution_action_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        kind VARCHAR(32) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'draft',
        product_ids TEXT NULL, supplier_id INTEGER NULL, company_id INTEGER NULL,
        linked_type VARCHAR(40) NULL, linked_id INTEGER NULL,
        total_value NUMERIC(15,2) NOT NULL DEFAULT 0, notes TEXT NULL,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_dist_claims_company_status ON distribution_claims (company_id, status);
CREATE INDEX IF NOT EXISTS idx_dist_claims_status_sent ON distribution_claims (status, sent_date);
CREATE INDEX IF NOT EXISTS idx_dist_claim_items_claim ON distribution_claim_items (claim_id);
CREATE INDEX IF NOT EXISTS idx_dist_claim_settle_claim ON distribution_claim_settlements (claim_id, status);
CREATE INDEX IF NOT EXISTS idx_dist_recovery_date ON distribution_recovery_collections (collection_date, salesman_id);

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
-- is cleaned on upgrade.
DROP INDEX IF EXISTS idx_sale_inv_date;
DROP INDEX IF EXISTS idx_purchase_inv_posted_date;
DROP INDEX IF EXISTS idx_sale_items_product;
DROP INDEX IF EXISTS idx_purchase_items_product;
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('claims.view', 'sanctum'), ('claims.create', 'sanctum'), ('claims.approve', 'sanctum'), ('claims.settle', 'sanctum'), ('recovery.view', 'sanctum'), ('recovery.collect', 'sanctum'), ('distribution.reports.view', 'sanctum'), ('distribution.reports.export', 'sanctum'), ('books.view', 'sanctum'), ('books.close', 'sanctum'), ('dead-stock.view', 'sanctum'), ('dead-stock.action', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('claims.view', 'claims.create', 'claims.approve', 'claims.settle', 'recovery.view', 'recovery.collect', 'distribution.reports.view', 'distribution.reports.export', 'books.view', 'books.close', 'dead-stock.view', 'dead-stock.action');
