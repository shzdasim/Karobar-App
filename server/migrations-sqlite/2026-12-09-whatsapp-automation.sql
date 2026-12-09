-- WhatsApp product-inquiry automation, Phase A (2026-12-09): SQLite port
-- of migrations/2026-12-09-whatsapp-automation.sql. Deterministic engine
-- store — durable queue + audit log + per-conversation pause + global
-- enable flag. NO AI here: matching, pricing and replying are a later
-- worker's job; this file is DDL only.
-- - whatsapp_contacts.automation_paused / automation_paused_at: staff
--   pause for one conversation (manual reply pauses immediately; resume
--   is explicit only).
-- - settings.whatsapp_automation_enabled: global flag, default OFF (0).
-- - whatsapp_automation_queue: durable job queue (atomic claims via
--   lease_token, leases, crash recovery by a later worker).
-- - whatsapp_automation_log: one audit row per processed inquiry.
-- Idempotent: re-running a duplicate-column error is ignored by migrate.js
-- (message match); tables/indexes use IF NOT EXISTS.
ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused INTEGER NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused_at DATETIME NULL;
ALTER TABLE settings ADD COLUMN whatsapp_automation_enabled INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS whatsapp_automation_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  message_id INTEGER NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NULL,
  lease_token VARCHAR(64) NULL,
  claimed_at DATETIME NULL,
  worker_id VARCHAR(64) NULL,
  error TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_automation_queue_shop_provider_unique ON whatsapp_automation_queue ("shop_id", "provider_message_id");
CREATE INDEX IF NOT EXISTS whatsapp_automation_queue_status_next_idx ON whatsapp_automation_queue ("status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS whatsapp_automation_queue_phone_idx ON whatsapp_automation_queue ("phone");

CREATE TABLE IF NOT EXISTS whatsapp_automation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NULL,
  phone VARCHAR(32) NOT NULL,
  incoming_message_id INTEGER NULL,
  intent VARCHAR(32) NULL,
  normalized_inquiry TEXT NULL,
  matching_method VARCHAR(32) NULL,
  candidate_product_ids TEXT NULL,
  selected_product_id INTEGER NULL,
  match_decision VARCHAR(32) NULL,
  available_units INTEGER NULL,
  available_packs INTEGER NULL,
  requested_quantity INTEGER NULL,
  requested_packs INTEGER NULL,
  pack_size INTEGER NULL,
  retail_unit_price DECIMAL(10,2) NULL,
  retail_pack_price DECIMAL(10,2) NULL,
  price_source VARCHAR(32) NULL,
  automation_enabled INTEGER NOT NULL DEFAULT 0,
  conversation_paused INTEGER NOT NULL DEFAULT 0,
  decision VARCHAR(32) NOT NULL,
  queue_job_id INTEGER NULL,
  outgoing_message_id INTEGER NULL,
  processing_ms INTEGER NULL,
  error_code VARCHAR(64) NULL,
  error_message TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS whatsapp_automation_log_phone_idx ON whatsapp_automation_log ("phone");
CREATE INDEX IF NOT EXISTS whatsapp_automation_log_provider_idx ON whatsapp_automation_log ("provider_message_id");
CREATE INDEX IF NOT EXISTS whatsapp_automation_log_created_idx ON whatsapp_automation_log ("created_at");
