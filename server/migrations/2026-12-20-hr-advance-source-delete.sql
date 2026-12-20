-- HR redesign (2026-12-20): explicit advance payment source
-- (cash_drawer / cash_in_hand are the same physical Cash in Hand account;
-- bank / mobile_wallet / cheque name their account) and soft-delete audit
-- for edited/deleted disbursements (money + balance reversed, row kept).
ALTER TABLE employee_advances ADD COLUMN payment_source VARCHAR(30) NULL;
ALTER TABLE employee_advances ADD COLUMN deleted_at DATETIME NULL;
ALTER TABLE employee_advances ADD COLUMN deleted_by BIGINT UNSIGNED NULL;
