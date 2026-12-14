-- Refill automation gap #10 (2026-12-14): plans + events + settings
-- (default OFF, staff-triggered WhatsApp only). SQLite twin.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE settings ADD COLUMN refill_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN refill_exclude_controlled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN refill_exclude_antibiotics INTEGER NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN refill_default_cycle_days INTEGER NOT NULL DEFAULT 30;
ALTER TABLE settings ADD COLUMN refill_reminder_lead_days INTEGER NOT NULL DEFAULT 3;
ALTER TABLE settings ADD COLUMN refill_whatsapp_template TEXT NULL;
CREATE TABLE IF NOT EXISTS refill_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL, product_id INTEGER NOT NULL,
  cycle_days INTEGER NOT NULL DEFAULT 30,
  reminder_lead_days INTEGER NOT NULL DEFAULT 3,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  source VARCHAR(32) NOT NULL DEFAULT 'detected',
  manual_cycle INTEGER NOT NULL DEFAULT 0,
  last_purchase_date TEXT NULL, last_sale_invoice_id INTEGER NULL,
  next_due_date TEXT NULL, snoozed_until TEXT NULL, last_reminded_at TEXT NULL,
  notes TEXT NULL, created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS refill_plans_customer_product_unique ON refill_plans (customer_id, product_id);
CREATE INDEX IF NOT EXISTS idx_refill_plans_due ON refill_plans (status, next_due_date);
CREATE INDEX IF NOT EXISTS idx_refill_plans_customer ON refill_plans (customer_id);
CREATE TABLE IF NOT EXISTS refill_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  plan_id INTEGER NULL, customer_id INTEGER NOT NULL, product_id INTEGER NULL,
  action VARCHAR(48) NOT NULL, channel VARCHAR(32) NULL, message TEXT NULL,
  sale_invoice_id INTEGER NULL, revenue NUMERIC(15,2) NOT NULL DEFAULT 0,
  detail TEXT NULL, actor_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_refill_events_plan ON refill_events (plan_id, created_at);
CREATE INDEX IF NOT EXISTS idx_refill_events_action ON refill_events (action, created_at);
