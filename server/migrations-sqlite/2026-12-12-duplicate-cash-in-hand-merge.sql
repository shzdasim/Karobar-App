-- Duplicate default Cash in Hand heal + unique guard (Lane A, 2026-12-12).
-- Live DBs could hold TWO type='cash' AND is_default=1 accounts (preset
-- re-add + PUT promotion; nothing enforced uniqueness), splitting the
-- cash balance across both. This migration merges every extra default
-- into the oldest one WITHOUT losing money: balances summed onto the
-- canonical row, all account_id references (documents + ledger)
-- repointed, duplicate retained inactive at 0 with a renamed code and
-- an audited zero-amount 'merge' ledger row. Only then is the partial
-- unique index created, so it can never fail on the duplicates it
-- guards against. Idempotent: with a single default every statement
-- is a no-op. The runtime heal in routes/accounts.js
-- (mergeDuplicateDefaultCashAccounts) does the same for DBs that are
-- not migrated at boot; keep the two in step.

UPDATE sale_invoices SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE purchase_invoices SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE sale_returns SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE purchase_returns SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE payments SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE expenses SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE journal_entries SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE employee_advances SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE payroll_items SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE account_transactions SET account_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE account_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));
UPDATE account_transactions SET reference_id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE reference_type = 'transfer'
   AND reference_id IN (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1));

INSERT INTO account_transactions (account_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
SELECT (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1), 'merge', 0,
       (SELECT SUM(current_balance) FROM accounts WHERE type = 'cash' AND is_default = 1),
       'cash_account_merge', dup.id,
       'Merged duplicate Cash in Hand account #' || dup.id || ' (' || dup.name || ', balance ' || printf('%.2f', dup.current_balance) || ') into the canonical default; references repointed, duplicate retained inactive at 0',
       datetime('now')
  FROM accounts dup
 WHERE dup.type = 'cash' AND dup.is_default = 1
   AND dup.id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1);

UPDATE accounts
   SET current_balance = (SELECT SUM(current_balance) FROM accounts WHERE type = 'cash' AND is_default = 1)
 WHERE id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
   AND (SELECT COUNT(*) FROM accounts WHERE type = 'cash' AND is_default = 1) > 1;

UPDATE accounts
   SET is_default = 0, is_active = 0, current_balance = 0,
       code = 'cash_drawer_merged_' || id,
       notes = COALESCE(notes || char(10), '') || 'Merged into the canonical Cash in Hand account (duplicate default cash account heal); balance folded in, history repointed there.'
 WHERE type = 'cash' AND is_default = 1
   AND id != (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1);

UPDATE accounts SET code = 'cash_drawer'
 WHERE id = (SELECT MIN(id) FROM accounts WHERE type = 'cash' AND is_default = 1)
   AND COALESCE(code, '') != 'cash_drawer';

CREATE UNIQUE INDEX IF NOT EXISTS accounts_default_cash_unique
  ON accounts (type) WHERE type = 'cash' AND is_default = 1;
