-- Loyalty return settlement (money audit 2026-12-14): money value of
-- the points a sale return restored. Settlement (cash refund / credit
-- note) is the return total minus this amount, so the loyalty tender
-- is not paid out twice as points + full cash.
ALTER TABLE sale_returns ADD COLUMN loyalty_restore_amount DECIMAL(15,2) NOT NULL DEFAULT 0;
