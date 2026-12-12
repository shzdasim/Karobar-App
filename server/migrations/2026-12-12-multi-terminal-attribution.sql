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
-- (1050/1060/1061 in migrate.js).

ALTER TABLE personal_access_tokens ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE personal_access_tokens ADD COLUMN device_label VARCHAR(255) NULL;
ALTER TABLE personal_access_tokens ADD COLUMN last_ip VARCHAR(45) NULL;
ALTER TABLE personal_access_tokens ADD KEY idx_pat_terminal_id (terminal_id);
ALTER TABLE sale_invoices ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD KEY idx_sale_invoices_terminal_id (terminal_id);
ALTER TABLE sale_returns ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE sale_returns ADD KEY idx_sale_returns_terminal_id (terminal_id);
ALTER TABLE purchase_invoices ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE purchase_invoices ADD KEY idx_purchase_invoices_terminal_id (terminal_id);
ALTER TABLE purchase_returns ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE purchase_returns ADD KEY idx_purchase_returns_terminal_id (terminal_id);
ALTER TABLE payments ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE payments ADD KEY idx_payments_terminal_id (terminal_id);
ALTER TABLE cash_drawer_sessions ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE cash_drawer_sessions ADD KEY idx_cash_drawer_sessions_terminal_id (terminal_id);
ALTER TABLE cash_drawer_transactions ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE cash_drawer_transactions ADD KEY idx_cash_drawer_transactions_terminal_id (terminal_id);
ALTER TABLE stock_adjustments ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE stock_adjustments ADD KEY idx_stock_adjustments_terminal_id (terminal_id);
ALTER TABLE expenses ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE expenses ADD KEY idx_expenses_terminal_id (terminal_id);
ALTER TABLE journal_entries ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE journal_entries ADD KEY idx_journal_entries_terminal_id (terminal_id);
ALTER TABLE account_transactions ADD COLUMN terminal_id BIGINT UNSIGNED NULL;
ALTER TABLE account_transactions ADD KEY idx_account_transactions_terminal_id (terminal_id);
ALTER TABLE purchase_invoices ADD COLUMN user_id BIGINT UNSIGNED NULL;
ALTER TABLE purchase_invoices ADD KEY idx_purchase_invoices_user_id (user_id);
ALTER TABLE purchase_invoices ADD CONSTRAINT purchase_invoices_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE purchase_returns ADD COLUMN user_id BIGINT UNSIGNED NULL;
ALTER TABLE purchase_returns ADD KEY idx_purchase_returns_user_id (user_id);
ALTER TABLE purchase_returns ADD CONSTRAINT purchase_returns_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
CREATE TABLE IF NOT EXISTS actor_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NULL,
  terminal_id BIGINT UNSIGNED NULL,
  action VARCHAR(60) NOT NULL,
  entity_type VARCHAR(120) NULL,
  entity_id BIGINT UNSIGNED NULL,
  detail JSON NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_actor_events_user_id (user_id),
  KEY idx_actor_events_terminal_id (terminal_id),
  KEY idx_actor_events_entity (entity_type, entity_id),
  KEY idx_actor_events_action (action),
  KEY idx_actor_events_created_at (created_at),
  CONSTRAINT fk_actor_events_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
