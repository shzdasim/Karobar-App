-- Insurance / TPA gap #7 (2026-12-14): payers, customer policies, claims,
-- insurer payments, receivable ledger, sale split columns, return split
-- columns, settings toggle (default OFF). MySQL twin of
-- migrations-sqlite/2026-12-14-insurance-tpa.sql.
-- Idempotent: duplicate-column/table/key errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN insurance_enabled TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN insurance_policy_id BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_payer_id BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_patient_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN insurance_insurer_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN insurance_copay_percent DECIMAL(5,2) NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_payer_name VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_member_no VARCHAR(100) NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_pre_auth_no VARCHAR(100) NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_claim_no VARCHAR(100) NULL;
ALTER TABLE sale_returns ADD COLUMN insurance_patient_amount DECIMAL(15,2) NULL;
ALTER TABLE sale_returns ADD COLUMN insurance_claim_reduction DECIMAL(15,2) NULL;
CREATE TABLE IF NOT EXISTS insurance_payers (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(255) NOT NULL,
          type VARCHAR(32) NOT NULL DEFAULT 'insurer',
          contact_person VARCHAR(255) NULL,
          phone VARCHAR(50) NULL,
          email VARCHAR(255) NULL,
          address TEXT NULL,
          claim_submission_info TEXT NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_by BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          CONSTRAINT insurance_payers_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS customer_insurance_policies (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          customer_id BIGINT UNSIGNED NOT NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          member_no VARCHAR(100) NOT NULL,
          plan_name VARCHAR(255) NULL,
          copay_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
          per_claim_cap DECIMAL(15,2) NULL,
          annual_cap DECIMAL(15,2) NULL,
          valid_from DATE NULL,
          valid_to DATE NULL,
          is_primary TINYINT(1) NOT NULL DEFAULT 0,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          notes TEXT NULL,
          created_by BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_insurance_policies_customer (customer_id, is_active, is_primary),
          KEY idx_insurance_policies_payer (payer_id),
          CONSTRAINT insurance_policies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT insurance_policies_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_policies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS insurance_claims (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          sale_invoice_id BIGINT UNSIGNED NULL,
          customer_id BIGINT UNSIGNED NULL,
          policy_id BIGINT UNSIGNED NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'pending',
          claim_date DATE NULL,
          bill_total DECIMAL(15,2) NOT NULL DEFAULT 0,
          patient_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          claim_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          approved_amount DECIMAL(15,2) NULL,
          paid_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          copay_percent DECIMAL(5,2) NULL,
          per_claim_cap DECIMAL(15,2) NULL,
          annual_cap DECIMAL(15,2) NULL,
          annual_available_snapshot DECIMAL(15,2) NULL,
          pre_auth_no VARCHAR(100) NULL,
          claim_no VARCHAR(100) NULL,
          submitted_at DATETIME NULL,
          approved_at DATETIME NULL,
          rejected_at DATETIME NULL,
          paid_at DATETIME NULL,
          rejection_reason TEXT NULL,
          notes TEXT NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_claims_invoice_unique (sale_invoice_id),
          KEY idx_insurance_claims_payer_status (payer_id, status),
          KEY idx_insurance_claims_policy_date (policy_id, claim_date),
          KEY idx_insurance_claims_customer (customer_id),
          CONSTRAINT insurance_claims_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_policy_fk FOREIGN KEY (policy_id) REFERENCES customer_insurance_policies (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_claims_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS insurance_claim_payments (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          claim_id BIGINT UNSIGNED NOT NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          amount DECIMAL(15,2) NOT NULL,
          payment_date DATE NULL,
          payment_method VARCHAR(32) NOT NULL DEFAULT 'bank_transfer',
          account_id BIGINT UNSIGNED NULL,
          reference VARCHAR(255) NULL,
          notes TEXT NULL,
          idempotency_key VARCHAR(191) NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_payments_idem_unique (idempotency_key),
          KEY idx_insurance_payments_claim (claim_id),
          CONSTRAINT insurance_payments_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE CASCADE,
          CONSTRAINT insurance_payments_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_payments_account_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
          CONSTRAINT insurance_payments_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS insurance_ledger (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          payer_id BIGINT UNSIGNED NOT NULL,
          claim_id BIGINT UNSIGNED NULL,
          sale_invoice_id BIGINT UNSIGNED NULL,
          sale_return_id BIGINT UNSIGNED NULL,
          entry_type VARCHAR(32) NOT NULL,
          amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          balance_after DECIMAL(15,2) NOT NULL DEFAULT 0,
          idempotency_key VARCHAR(191) NOT NULL,
          reason TEXT NULL,
          detail JSON NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_ledger_idem_unique (idempotency_key),
          KEY idx_insurance_ledger_payer (payer_id, id),
          KEY idx_insurance_ledger_claim (claim_id),
          CONSTRAINT insurance_ledger_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_ledger_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
