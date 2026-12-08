-- WhatsApp CRM Phase 1 (2026-12-07): SQLite port of
-- migrations/2026-12-07-whatsapp-phase1.sql. Minimal store for
-- inbound/outbound messages + permissions.
--
-- NOTE on whatsapp_provider: the schema default is corrected to
-- 'local_agent' in schema.sqlite.sql (fresh installs). SQLite cannot change
-- a column default without a table rebuild, and the stored value on existing
-- installs is a shop choice — the live test DB row already reads
-- 'local_agent' — so this migration does NOT rewrite any existing row or
-- rebuild the settings table. Only the new retention column is added here.
ALTER TABLE settings ADD COLUMN whatsapp_media_retention_days INTEGER NOT NULL DEFAULT 90;

CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'connected',
  connected_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_accounts_shop_phone_unique ON whatsapp_accounts ("shop_id", "phone");
CREATE INDEX IF NOT EXISTS whatsapp_accounts_shop_idx ON whatsapp_accounts ("shop_id");

CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  linked_customer_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT whatsapp_contacts_customer_fk FOREIGN KEY (linked_customer_id) REFERENCES customers (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_contacts_shop_phone_unique ON whatsapp_contacts ("shop_id", "phone");
CREATE INDEX IF NOT EXISTS whatsapp_contacts_shop_idx ON whatsapp_contacts ("shop_id");
CREATE INDEX IF NOT EXISTS whatsapp_contacts_customer_idx ON whatsapp_contacts ("linked_customer_id");

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NULL,
  remote_jid VARCHAR(128) NOT NULL,
  phone VARCHAR(32) NOT NULL DEFAULT '',
  direction VARCHAR(16) NOT NULL DEFAULT 'inbound',
  message_type VARCHAR(32) NOT NULL DEFAULT 'text',
  body TEXT NULL,
  media_path VARCHAR(512) NULL,
  media_mime VARCHAR(128) NULL,
  media_size INTEGER NULL,
  message_timestamp INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'received',
  error VARCHAR(500) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_provider_id_unique ON whatsapp_messages ("provider_message_id");
CREATE INDEX IF NOT EXISTS whatsapp_messages_shop_idx ON whatsapp_messages ("shop_id");
CREATE INDEX IF NOT EXISTS whatsapp_messages_phone_ts_idx ON whatsapp_messages ("phone", "message_timestamp");
CREATE INDEX IF NOT EXISTS whatsapp_messages_remote_jid_idx ON whatsapp_messages ("remote_jid");

INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('whatsapp.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('whatsapp.manage', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name IN ('whatsapp.view', 'whatsapp.manage') AND p.guard_name = 'sanctum'
    AND r.name = 'Admin' AND r.guard_name = 'sanctum';
