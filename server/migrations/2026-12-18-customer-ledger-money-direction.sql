-- Customer manual-ledger money direction (2026-12-18).
-- 'received' (default, every existing row): money received from the
-- customer deposits into the account. 'paid': money given TO the
-- customer withdraws from the account (cash drawer falls by the amount
-- given) and the customer balance rises. treasury_posted_amount stays
-- unsigned; this column carries the sign for edit/delete reversals.
ALTER TABLE customer_ledgers ADD COLUMN money_direction VARCHAR(16) NOT NULL DEFAULT 'received';
