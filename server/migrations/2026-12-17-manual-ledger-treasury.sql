-- Manual customer/supplier ledger treasury effect (2026-12-17).
-- New manual/payment rows move real money by default (cash_effect=1 set by
-- the app on create): customer total_received + credited_amount deposits
-- into Cash in Hand (or the explicitly named matching account for a
-- settled non-cash method); supplier total_paid + debited_amount withdraws
-- (cash may go negative). cash_effect=0 is a historical row and moves
-- nothing. treasury_posted_amount records what actually posted, so
-- edit/delete reverse exactly that. Existing rows deliberately default
-- to cash_effect=0 / treasury_posted_amount=0: their money was never
-- posted by the ledger, so editing or deleting them must not invent a
-- phantom movement — money moves only if cash_effect is explicitly
-- turned on for the row.
ALTER TABLE customer_ledgers ADD COLUMN payment_method VARCHAR(32) NULL;
ALTER TABLE customer_ledgers ADD COLUMN account_id BIGINT UNSIGNED NULL;
ALTER TABLE customer_ledgers ADD COLUMN treasury_posted_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE customer_ledgers ADD COLUMN cash_effect TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE supplier_ledgers ADD COLUMN payment_method VARCHAR(32) NULL;
ALTER TABLE supplier_ledgers ADD COLUMN account_id BIGINT UNSIGNED NULL;
ALTER TABLE supplier_ledgers ADD COLUMN treasury_posted_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
ALTER TABLE supplier_ledgers ADD COLUMN cash_effect TINYINT(1) NOT NULL DEFAULT 0;
