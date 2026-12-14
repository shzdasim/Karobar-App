-- Insurance / TPA gap #7 (2026-12-14): payers, customer policies, claims,
-- insurer payments, receivable ledger, sale split columns, return split
-- columns, settings toggle (default OFF). SQLite twin of
-- migrations/2026-12-14-insurance-tpa.sql.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN insurance_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN insurance_policy_id INTEGER NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_payer_id INTEGER NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_patient_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN insurance_insurer_amount NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE sale_invoices ADD COLUMN insurance_copay_percent NUMERIC(5,2) NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_payer_name VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_member_no VARCHAR(100) NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_pre_auth_no VARCHAR(100) NULL;
ALTER TABLE sale_invoices ADD COLUMN insurance_claim_no VARCHAR(100) NULL;
ALTER TABLE sale_returns ADD COLUMN insurance_patient_amount NUMERIC(15,2) NULL;
ALTER TABLE sale_returns ADD COLUMN insurance_claim_reduction NUMERIC(15,2) NULL;
CREATE TABLE IF NOT EXISTS insurance_payers (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          name VARCHAR(255) NOT NULL,
          type VARCHAR(32) NOT NULL DEFAULT 'insurer',
          contact_person VARCHAR(255) NULL,
          phone VARCHAR(50) NULL,
          email VARCHAR(255) NULL,
          address TEXT NULL,
          claim_submission_info TEXT NULL,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_by INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_payers_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS customer_insurance_policies (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          customer_id INTEGER NOT NULL,
          payer_id INTEGER NOT NULL,
          member_no VARCHAR(100) NOT NULL,
          plan_name VARCHAR(255) NULL,
          copay_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
          per_claim_cap NUMERIC(15,2) NULL,
          annual_cap NUMERIC(15,2) NULL,
          valid_from TEXT NULL,
          valid_to TEXT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          is_active INTEGER NOT NULL DEFAULT 1,
          notes TEXT NULL,
          created_by INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_policies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT insurance_policies_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_policies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS insurance_claims (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          sale_invoice_id INTEGER NULL,
          customer_id INTEGER NULL,
          policy_id INTEGER NULL,
          payer_id INTEGER NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'pending',
          claim_date TEXT NULL,
          bill_total NUMERIC(15,2) NOT NULL DEFAULT 0,
          patient_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          claim_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          approved_amount NUMERIC(15,2) NULL,
          paid_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          copay_percent NUMERIC(5,2) NULL,
          per_claim_cap NUMERIC(15,2) NULL,
          annual_cap NUMERIC(15,2) NULL,
          annual_available_snapshot NUMERIC(15,2) NULL,
          pre_auth_no VARCHAR(100) NULL,
          claim_no VARCHAR(100) NULL,
          submitted_at TEXT NULL,
          approved_at TEXT NULL,
          rejected_at TEXT NULL,
          paid_at TEXT NULL,
          rejection_reason TEXT NULL,
          notes TEXT NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_claims_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_policy_fk FOREIGN KEY (policy_id) REFERENCES customer_insurance_policies (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_claims_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS insurance_claim_payments (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          claim_id INTEGER NOT NULL,
          payer_id INTEGER NOT NULL,
          amount NUMERIC(15,2) NOT NULL,
          payment_date TEXT NULL,
          payment_method VARCHAR(32) NOT NULL DEFAULT 'bank_transfer',
          account_id INTEGER NULL,
          reference VARCHAR(255) NULL,
          notes TEXT NULL,
          idempotency_key VARCHAR(191) NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_payments_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE CASCADE,
          CONSTRAINT insurance_payments_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_payments_account_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
          CONSTRAINT insurance_payments_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS insurance_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          payer_id INTEGER NOT NULL,
          claim_id INTEGER NULL,
          sale_invoice_id INTEGER NULL,
          sale_return_id INTEGER NULL,
          entry_type VARCHAR(32) NOT NULL,
          amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          balance_after NUMERIC(15,2) NOT NULL DEFAULT 0,
          idempotency_key VARCHAR(191) NOT NULL,
          reason TEXT NULL,
          detail TEXT NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_ledger_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_ledger_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE INDEX IF NOT EXISTS idx_insurance_policies_customer ON customer_insurance_policies (customer_id, is_active, is_primary);
CREATE INDEX IF NOT EXISTS idx_insurance_policies_payer ON customer_insurance_policies (payer_id);
CREATE INDEX IF NOT EXISTS idx_insurance_claims_payer_status ON insurance_claims (payer_id, status);
CREATE INDEX IF NOT EXISTS idx_insurance_claims_policy_date ON insurance_claims (policy_id, claim_date);
CREATE INDEX IF NOT EXISTS idx_insurance_claims_customer ON insurance_claims (customer_id);
CREATE INDEX IF NOT EXISTS idx_insurance_payments_claim ON insurance_claim_payments (claim_id);
CREATE INDEX IF NOT EXISTS idx_insurance_ledger_payer ON insurance_ledger (payer_id, id);
CREATE INDEX IF NOT EXISTS idx_insurance_ledger_claim ON insurance_ledger (claim_id);
