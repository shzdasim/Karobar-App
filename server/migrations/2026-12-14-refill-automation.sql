-- Refill automation gap #10 (2026-12-14): plans + events + settings
-- (default OFF, staff-triggered WhatsApp only). MySQL twin.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN refill_enabled TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN refill_exclude_controlled TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN refill_exclude_antibiotics TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN refill_default_cycle_days INT NOT NULL DEFAULT 30;
ALTER TABLE settings ADD COLUMN refill_reminder_lead_days INT NOT NULL DEFAULT 3;
ALTER TABLE settings ADD COLUMN refill_whatsapp_template TEXT NULL;
CREATE TABLE IF NOT EXISTS refill_plans (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  customer_id BIGINT UNSIGNED NOT NULL, product_id BIGINT UNSIGNED NOT NULL,
  cycle_days INT NOT NULL DEFAULT 30,
  reminder_lead_days INT NOT NULL DEFAULT 3,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  source VARCHAR(32) NOT NULL DEFAULT 'detected',
  manual_cycle TINYINT(1) NOT NULL DEFAULT 0,
  last_purchase_date DATE NULL, last_sale_invoice_id BIGINT UNSIGNED NULL,
  next_due_date DATE NULL, snoozed_until DATE NULL, last_reminded_at DATETIME NULL,
  notes TEXT NULL, created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE UNIQUE INDEX refill_plans_customer_product_unique ON refill_plans (customer_id, product_id);
CREATE INDEX idx_refill_plans_due ON refill_plans (status, next_due_date);
CREATE INDEX idx_refill_plans_customer ON refill_plans (customer_id);
CREATE TABLE IF NOT EXISTS refill_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  plan_id BIGINT UNSIGNED NULL, customer_id BIGINT UNSIGNED NOT NULL, product_id BIGINT UNSIGNED NULL,
  action VARCHAR(48) NOT NULL, channel VARCHAR(32) NULL, message TEXT NULL,
  sale_invoice_id BIGINT UNSIGNED NULL, revenue DECIMAL(15,2) NOT NULL DEFAULT 0,
  detail TEXT NULL, actor_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_refill_events_plan ON refill_events (plan_id, created_at);
CREATE INDEX idx_refill_events_action ON refill_events (action, created_at);
