-- WhatsApp tabs (2026-12-18): Calls history + Status author.
-- Status rows share phone='status', so participant_* + sender_name on
-- the message row identify whose update it is. whatsapp_calls records
-- call signalling only (Baileys has no call-media API: history + reject,
-- never answer/place). Idempotent: duplicate errors ignored by migrate.
ALTER TABLE whatsapp_messages ADD COLUMN participant_phone VARCHAR(32) NULL;
ALTER TABLE whatsapp_messages ADD COLUMN participant_jid VARCHAR(128) NULL;
ALTER TABLE whatsapp_messages ADD COLUMN sender_name VARCHAR(255) NULL;
CREATE TABLE IF NOT EXISTS whatsapp_calls (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
  call_id VARCHAR(128) NOT NULL,
  from_jid VARCHAR(128) NULL, phone VARCHAR(32) NULL,
  direction VARCHAR(16) NOT NULL DEFAULT 'incoming',
  is_video TINYINT(1) NOT NULL DEFAULT 0, is_group TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'offer',
  started_at BIGINT NOT NULL DEFAULT 0, ended_at BIGINT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_calls_call_id_unique (call_id),
  KEY whatsapp_calls_started_idx (started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
