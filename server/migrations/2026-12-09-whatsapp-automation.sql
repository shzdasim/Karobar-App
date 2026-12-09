-- WhatsApp product-inquiry automation, Phase A (2026-12-09):
-- deterministic engine store — durable queue + audit log +
-- per-conversation pause + global enable flag. NO AI here: matching,
-- pricing and replying are a later worker's job; this file is DDL only.
-- - whatsapp_contacts.automation_paused / automation_paused_at: staff
--   pause for one conversation (manual reply pauses immediately; resume
--   is explicit only).
-- - settings.whatsapp_automation_enabled: global flag, default OFF (0).
-- - whatsapp_automation_queue: durable job queue (atomic claims via
--   lease_token, leases, crash recovery by a later worker).
-- - whatsapp_automation_log: one audit row per processed inquiry.
-- Idempotent: re-running ignores duplicate table/column/key errors
-- (1050/1060/1061) in migrate.js.
ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused INT NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN automation_paused_at DATETIME NULL;
ALTER TABLE settings ADD COLUMN whatsapp_automation_enabled INT NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS whatsapp_automation_queue (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id INT NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  message_id INT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NULL,
  lease_token VARCHAR(64) NULL,
  claimed_at DATETIME NULL,
  worker_id VARCHAR(64) NULL,
  error TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_automation_queue_shop_provider_unique (shop_id, provider_message_id),
  KEY whatsapp_automation_queue_status_next_idx (status, next_attempt_at),
  KEY whatsapp_automation_queue_phone_idx (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS whatsapp_automation_log (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id INT NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NULL,
  phone VARCHAR(32) NOT NULL,
  incoming_message_id INT NULL,
  intent VARCHAR(32) NULL,
  normalized_inquiry TEXT NULL,
  matching_method VARCHAR(32) NULL,
  candidate_product_ids TEXT NULL,
  selected_product_id INT NULL,
  match_decision VARCHAR(32) NULL,
  available_units INT NULL,
  available_packs INT NULL,
  requested_quantity INT NULL,
  requested_packs INT NULL,
  pack_size INT NULL,
  retail_unit_price DECIMAL(10,2) NULL,
  retail_pack_price DECIMAL(10,2) NULL,
  price_source VARCHAR(32) NULL,
  automation_enabled INT NOT NULL DEFAULT 0,
  conversation_paused INT NOT NULL DEFAULT 0,
  decision VARCHAR(32) NOT NULL,
  queue_job_id INT NULL,
  outgoing_message_id INT NULL,
  processing_ms INT NULL,
  error_code VARCHAR(64) NULL,
  error_message TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY whatsapp_automation_log_phone_idx (phone),
  KEY whatsapp_automation_log_provider_idx (provider_message_id),
  KEY whatsapp_automation_log_created_idx (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
