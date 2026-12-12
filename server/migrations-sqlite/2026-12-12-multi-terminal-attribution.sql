-- Multi-terminal Phase 0.2 + 0.3 (2026-12-12): per-device sessions and
-- user+terminal attribution groundwork.
--
-- 0.2: personal_access_tokens gains terminal_id / device_label / last_ip.
-- Login mints one token row per device and no longer kicks other sessions;
-- explicit "log out everywhere" replaces the implicit kick.
--
-- 0.3: terminal_id (nullable; NULL = server / standalone / legacy row) on
-- every money document. It is a PLAIN nullable integer with NO foreign
-- key: the terminals registry does not exist until Phase 1, and terminal
-- history must never be deletable under referenced financial records —
-- Phase 1's registry adopts these columns (RESTRICT semantics) rather
-- than cascading. Historical rows stay NULL; no backfill. Discounts ride
-- on the invoice row (discount_* columns), so invoice attribution covers
-- them; voids/cancellations are reversal status on the document rows
-- themselves (no separate void table exists) and are audited in the new
-- actor_events log. purchase_invoices / purchase_returns also gain the
-- user_id they never had, so user+terminal attribution is complete.
-- Idempotent: re-running ignores duplicate column/key/table errors
-- (message match in migrate.js).

ALTER TABLE personal_access_tokens ADD COLUMN terminal_id INTEGER NULL;
ALTER TABLE personal_access_tokens ADD COLUMN device_label VARCHAR(255) NULL;
ALTER TABLE personal_access_tokens ADD COLUMN last_ip VARCHAR(45) NULL;
CREATE INDEX IF NOT EXISTS idx_pat_terminal_id ON personal_access_tokens ("terminal_id");
ALTER TABLE sale_invoices ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_sale_invoices_terminal_id ON sale_invoices ("terminal_id");
ALTER TABLE sale_returns ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_sale_returns_terminal_id ON sale_returns ("terminal_id");
ALTER TABLE purchase_invoices ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_terminal_id ON purchase_invoices ("terminal_id");
ALTER TABLE purchase_returns ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_purchase_returns_terminal_id ON purchase_returns ("terminal_id");
ALTER TABLE payments ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_payments_terminal_id ON payments ("terminal_id");
ALTER TABLE cash_drawer_sessions ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_cash_drawer_sessions_terminal_id ON cash_drawer_sessions ("terminal_id");
ALTER TABLE cash_drawer_transactions ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_cash_drawer_transactions_terminal_id ON cash_drawer_transactions ("terminal_id");
ALTER TABLE stock_adjustments ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_stock_adjustments_terminal_id ON stock_adjustments ("terminal_id");
ALTER TABLE expenses ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_expenses_terminal_id ON expenses ("terminal_id");
ALTER TABLE journal_entries ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_journal_entries_terminal_id ON journal_entries ("terminal_id");
ALTER TABLE account_transactions ADD COLUMN terminal_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_account_transactions_terminal_id ON account_transactions ("terminal_id");
ALTER TABLE purchase_invoices ADD COLUMN user_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_user_id ON purchase_invoices ("user_id");
ALTER TABLE purchase_returns ADD COLUMN user_id INTEGER NULL;
CREATE INDEX IF NOT EXISTS idx_purchase_returns_user_id ON purchase_returns ("user_id");
CREATE TABLE IF NOT EXISTS actor_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  user_id INTEGER NULL,
  terminal_id INTEGER NULL,
  action VARCHAR(60) NOT NULL,
  entity_type VARCHAR(120) NULL,
  entity_id INTEGER NULL,
  detail TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT actor_events_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_actor_events_user_id ON actor_events ("user_id");
CREATE INDEX IF NOT EXISTS idx_actor_events_terminal_id ON actor_events ("terminal_id");
CREATE INDEX IF NOT EXISTS idx_actor_events_entity ON actor_events ("entity_type", "entity_id");
CREATE INDEX IF NOT EXISTS idx_actor_events_action ON actor_events ("action");
CREATE INDEX IF NOT EXISTS idx_actor_events_created_at ON actor_events ("created_at");
