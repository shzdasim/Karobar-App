-- Duplicate default Cash in Hand heal + unique guard (Lane A, 2026-12-12).
-- MySQL twin of migrations-sqlite/2026-12-12-duplicate-cash-in-hand-merge.sql:
-- merge every extra type='cash' AND is_default=1 account into the oldest
-- one (balances summed, account_id references repointed, duplicate
-- retained inactive at 0, audited zero-amount 'merge' ledger row), then
-- add the unique guard. MySQL has no partial indexes, so the guard is a
-- generated column that is 'cash' only for the default cash row (NULL
-- otherwise, and NULLs never collide in a unique key). Idempotent:
-- duplicate-column / duplicate-key errors are ignored by the migrator.

UPDATE sale_invoices SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE purchase_invoices SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE sale_returns SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE purchase_returns SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE payments SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE expenses SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE journal_entries SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE employee_advances SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE payroll_items SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE account_transactions SET account_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE account_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);
UPDATE account_transactions SET reference_id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
 WHERE reference_type = 'transfer'
   AND reference_id IN (SELECT id FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1 AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m)) x);

INSERT INTO account_transactions (account_id, type, amount, balance_after, reference_type, reference_id, description, transaction_date)
SELECT (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d), 'merge', 0,
       (SELECT SUM(current_balance) FROM (SELECT current_balance FROM accounts WHERE type = 'cash' AND is_default = 1) s),
       'cash_account_merge', dup.id,
       CONCAT('Merged duplicate Cash in Hand account #', dup.id, ' (', dup.name, ', balance ', FORMAT(dup.current_balance, 2), ') into the canonical default; references repointed, duplicate retained inactive at 0'),
       NOW()
  FROM accounts dup
 WHERE dup.type = 'cash' AND dup.is_default = 1
   AND dup.id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m);

UPDATE accounts
   SET current_balance = (SELECT SUM(current_balance) FROM (SELECT current_balance FROM accounts WHERE type = 'cash' AND is_default = 1) s)
 WHERE id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
   AND (SELECT COUNT(*) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) c) > 1;

UPDATE accounts
   SET is_default = 0, is_active = 0, current_balance = 0,
       code = CONCAT('cash_drawer_merged_', id),
       notes = CONCAT(COALESCE(CONCAT(notes, '\n'), ''), 'Merged into the canonical Cash in Hand account (duplicate default cash account heal); balance folded in, history repointed there.')
 WHERE type = 'cash' AND is_default = 1
   AND id != (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) m);

UPDATE accounts SET code = 'cash_drawer'
 WHERE id = (SELECT MIN(id) FROM (SELECT id FROM accounts WHERE type = 'cash' AND is_default = 1) d)
   AND COALESCE(code, '') != 'cash_drawer';

ALTER TABLE accounts ADD COLUMN default_cash_guard VARCHAR(20)
  GENERATED ALWAYS AS (CASE WHEN type = 'cash' AND is_default = 1 THEN 'cash' ELSE NULL END) STORED;
ALTER TABLE accounts ADD UNIQUE KEY accounts_default_cash_unique (default_cash_guard);
