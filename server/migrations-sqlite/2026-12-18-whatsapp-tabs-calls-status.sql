-- WhatsApp tabs (2026-12-18): Calls history + Status author (SQLite).
ALTER TABLE whatsapp_messages ADD COLUMN participant_phone VARCHAR(32) NULL;
ALTER TABLE whatsapp_messages ADD COLUMN participant_jid VARCHAR(128) NULL;
ALTER TABLE whatsapp_messages ADD COLUMN sender_name VARCHAR(255) NULL;
CREATE TABLE IF NOT EXISTS whatsapp_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  call_id VARCHAR(128) NOT NULL,
  from_jid VARCHAR(128) NULL, phone VARCHAR(32) NULL,
  direction VARCHAR(16) NOT NULL DEFAULT 'incoming',
  is_video INTEGER NOT NULL DEFAULT 0, is_group INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'offer',
  started_at INTEGER NOT NULL DEFAULT 0, ended_at INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_calls_call_id_unique ON whatsapp_calls (call_id);
