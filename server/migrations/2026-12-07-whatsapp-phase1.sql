-- WhatsApp CRM Phase 1 (2026-12-07): minimal store for inbound/outbound
-- messages + permissions. Idempotent: re-running ignores duplicate
-- table/column/key errors (1050/1060/1061).
--
-- whatsapp_provider default: the schema said 'whapi_cloud' while the
-- Settings UI defaults to 'local_agent' — and the live settings row on the
-- test DB already reads 'local_agent' with whatsapp_enabled=1. The default
-- is corrected to 'local_agent' here; NO existing row is rewritten (a stored
-- provider value is a shop choice, not a default).
ALTER TABLE settings ALTER COLUMN whatsapp_provider SET DEFAULT 'local_agent';

-- Media retention (days) for customer media files on the shop PC.
-- 0 = keep forever. Configurable in Settings -> WhatsApp.
ALTER TABLE settings ADD COLUMN whatsapp_media_retention_days INT NOT NULL DEFAULT 90;

-- The linked shop number(s). One row per connected account (single-shop
-- installs have exactly one); shop_id is carried from day one so a future
-- multi-shop/hosted mode needs no rewrite.
CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'connected',
  connected_at TIMESTAMP NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_accounts_shop_phone_unique (shop_id, phone),
  KEY whatsapp_accounts_shop_idx (shop_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- One row per customer phone number seen on WhatsApp. linked_customer_id is
-- the manual/explicit link to the shop's customers table (Phase 4 fills it
-- in; Phase 1 only records the phone).
CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  linked_customer_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_contacts_shop_phone_unique (shop_id, phone),
  KEY whatsapp_contacts_shop_idx (shop_id),
  KEY whatsapp_contacts_customer_idx (linked_customer_id),
  CONSTRAINT whatsapp_contacts_customer_fk FOREIGN KEY (linked_customer_id) REFERENCES customers (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Minimal message store (Phase 1: persistence + read path only, no inbox).
-- provider_message_id is UNIQUE: duplicate deliveries of the same event
-- return 200 {stored:false, duplicate:true} and insert no second row.
CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NULL,
  remote_jid VARCHAR(128) NOT NULL,
  phone VARCHAR(32) NOT NULL DEFAULT '',
  direction VARCHAR(16) NOT NULL DEFAULT 'inbound',
  message_type VARCHAR(32) NOT NULL DEFAULT 'text',
  body TEXT NULL,
  media_path VARCHAR(512) NULL,
  media_mime VARCHAR(128) NULL,
  media_size BIGINT UNSIGNED NULL,
  message_timestamp BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'received',
  error VARCHAR(500) NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_messages_provider_id_unique (provider_message_id),
  KEY whatsapp_messages_shop_idx (shop_id),
  KEY whatsapp_messages_phone_ts_idx (phone, message_timestamp),
  KEY whatsapp_messages_remote_jid_idx (remote_jid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- WhatsApp permissions (desk-side web feature; the Booker role does NOT get
-- these). Seeded for fresh installs by seed.js; granted to Admin here
-- because existing installs never re-run the seeder.
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('whatsapp.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('whatsapp.manage', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name IN ('whatsapp.view', 'whatsapp.manage') AND p.guard_name = 'sanctum'
    AND r.name = 'Admin' AND r.guard_name = 'sanctum';
