-- WhatsApp AI intelligent auto-reply bot Phase 1 (2026-12-25).
-- Default OFF, draft-approve mode, every per-intent auto-send OFF,
-- optional local Qwen model OFF. Additive only.
ALTER TABLE settings ADD COLUMN wa_bot_enabled TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_kill_switch TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_mode VARCHAR(16) NOT NULL DEFAULT 'draft';
ALTER TABLE settings ADD COLUMN wa_bot_model_enabled TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_auto_shop_info TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_auto_app_offer TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_auto_product TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_auto_order_status TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_prescription_enabled TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_auto_prescription TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_auto_delivery TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN wa_bot_disclosure_enabled TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN wa_bot_disclosure_text TEXT NULL;
ALTER TABLE settings ADD COLUMN wa_bot_handoff_behavior VARCHAR(24) NOT NULL DEFAULT 'draft_notice';
ALTER TABLE settings ADD COLUMN wa_bot_rate_per_contact_hour INT NOT NULL DEFAULT 10;
ALTER TABLE settings ADD COLUMN wa_bot_rate_global_hour INT NOT NULL DEFAULT 60;
ALTER TABLE settings ADD COLUMN wa_bot_shop_hours TEXT NULL;
ALTER TABLE settings ADD COLUMN wa_bot_app_download_url VARCHAR(1024) NULL;
ALTER TABLE settings ADD COLUMN wa_bot_app_offer_text TEXT NULL;
ALTER TABLE settings ADD COLUMN wa_bot_delivery_info TEXT NULL;
CREATE TABLE IF NOT EXISTS whatsapp_bot_drafts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id INT NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(160) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  incoming_message_id BIGINT NULL,
  incoming_text TEXT NULL,
  intent VARCHAR(32) NOT NULL DEFAULT 'unknown',
  language VARCHAR(16) NOT NULL DEFAULT 'en',
  confidence DECIMAL(4,2) NOT NULL DEFAULT 0,
  reason VARCHAR(255) NULL,
  facts_json TEXT NULL,
  draft_text TEXT NULL,
  final_text TEXT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending',
  source VARCHAR(24) NOT NULL DEFAULT 'template',
  model_name VARCHAR(80) NULL,
  simulated TINYINT(1) NOT NULL DEFAULT 0,
  decided_by BIGINT NULL,
  decided_at DATETIME NULL,
  sent_message_id BIGINT NULL,
  error TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_bot_drafts_provider_unique (provider_message_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS whatsapp_bot_audit (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  draft_id BIGINT NULL,
  phone VARCHAR(32) NULL,
  provider_message_id VARCHAR(160) NULL,
  event VARCHAR(40) NOT NULL,
  intent VARCHAR(32) NULL,
  language VARCHAR(16) NULL,
  facts_json TEXT NULL,
  detail_json TEXT NULL,
  actor_user_id BIGINT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS whatsapp_bot_conversations (
  phone VARCHAR(32) NOT NULL PRIMARY KEY,
  human_takeover TINYINT(1) NOT NULL DEFAULT 0,
  takeover_by BIGINT NULL,
  takeover_at DATETIME NULL,
  resumed_by BIGINT NULL,
  resumed_at DATETIME NULL,
  context_json TEXT NULL,
  context_updated_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
