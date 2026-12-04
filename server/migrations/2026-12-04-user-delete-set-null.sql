-- SQ6-BUG-01 (fix run 6): deleting a user silently cascade-deleted their
-- sale invoices (+lines), sale returns, invoice drafts and cash-drawer
-- sessions — user_id was ON DELETE CASCADE on all four tables while every
-- sibling user FK (stock_adjustments, expenses, account_transactions, ...)
-- is ON DELETE SET NULL. The user delete route now 422s while the user owns
-- any of those rows (R18-BUG-02 precedent); that guard is the protection
-- for existing databases. For fresh databases the four FKs become
-- SET NULL (schema.sql) — which also requires the columns to be nullable.
-- MySQL can ALTER an FK in place, so this migration does it for existing
-- MySQL databases. Idempotent: re-running ignores "duplicate column"
-- (1060) and "can't DROP" (1091) / duplicate key-name (1061) errors —
-- see migrate.js.
ALTER TABLE sale_invoices MODIFY COLUMN user_id BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices DROP FOREIGN KEY sale_invoices_user_id_fk;
ALTER TABLE sale_invoices ADD CONSTRAINT sale_invoices_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE sale_returns MODIFY COLUMN user_id BIGINT UNSIGNED NULL;
ALTER TABLE sale_returns DROP FOREIGN KEY sale_returns_user_id_fk;
ALTER TABLE sale_returns ADD CONSTRAINT sale_returns_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE invoice_drafts MODIFY COLUMN user_id BIGINT UNSIGNED NULL;
ALTER TABLE invoice_drafts DROP FOREIGN KEY invoice_drafts_user_id_fk;
ALTER TABLE invoice_drafts ADD CONSTRAINT invoice_drafts_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE cash_drawer_sessions MODIFY COLUMN user_id BIGINT UNSIGNED NULL;
ALTER TABLE cash_drawer_sessions DROP FOREIGN KEY fk_cash_drawer_sessions_user;
ALTER TABLE cash_drawer_sessions ADD CONSTRAINT fk_cash_drawer_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
