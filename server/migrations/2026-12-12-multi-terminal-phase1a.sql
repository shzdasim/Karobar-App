-- Multi-terminal Phase 1A (2026-12-12): terminal registry + seats +
-- server mode + idempotency tombstones. MySQL twin of the SQLite
-- migration; note server mode itself is REFUSED on the MySQL driver
-- until independently tested — the schema lands so a future tested
-- MySQL path needs no catch-up migration, and registry reads work.
--
-- Canonical statuses ONLY: pending / authorized / blocked / revoked
-- (any Phase 0-era 'active' row converts to 'authorized' below).
-- kind='server' + server_key='server' (unique) is the shop server
-- PC's own first-class row: seat 1, never blockable/revocable.
-- credential_hash = sha256(secret); the secret is never stored.
-- Seat counting is derived (authorized + blocked).
-- Idempotent: re-running ignores duplicate table/column/key errors
-- (1050/1060/1061 in migrate.js).

CREATE TABLE IF NOT EXISTS terminals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'counter',
  server_key VARCHAR(16) NULL,
  credential_hash VARCHAR(64) NULL,
  credential_version INT NOT NULL DEFAULT 1,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  hostname VARCHAR(255) NULL,
  shell_version VARCHAR(64) NULL,
  device_info TEXT NULL,
  printer_config TEXT NULL,
  whatsapp_toast TINYINT(1) NOT NULL DEFAULT 0,
  fbr_pos_id VARCHAR(255) NULL,
  last_seen_at DATETIME NULL,
  last_ip VARCHAR(45) NULL,
  authorized_at DATETIME NULL,
  blocked_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY terminals_uuid_unique (uuid),
  UNIQUE KEY terminals_server_key_unique (server_key),
  KEY idx_terminals_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
-- Legacy adoption (see SQLite twin): add Phase 1A columns to a
-- pre-existing .NET-era terminals table; legacy rows land pending.
ALTER TABLE terminals ADD COLUMN uuid VARCHAR(64) NULL;
ALTER TABLE terminals ADD COLUMN kind VARCHAR(16) NOT NULL DEFAULT 'counter';
ALTER TABLE terminals ADD COLUMN server_key VARCHAR(16) NULL;
ALTER TABLE terminals ADD COLUMN credential_hash VARCHAR(64) NULL;
ALTER TABLE terminals ADD COLUMN credential_version INT NOT NULL DEFAULT 1;
ALTER TABLE terminals ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'pending';
ALTER TABLE terminals ADD COLUMN shell_version VARCHAR(64) NULL;
ALTER TABLE terminals ADD COLUMN device_info TEXT NULL;
ALTER TABLE terminals ADD COLUMN printer_config TEXT NULL;
ALTER TABLE terminals ADD COLUMN whatsapp_toast TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE terminals ADD COLUMN fbr_pos_id VARCHAR(255) NULL;
ALTER TABLE terminals ADD COLUMN last_ip VARCHAR(45) NULL;
ALTER TABLE terminals ADD COLUMN authorized_at DATETIME NULL;
ALTER TABLE terminals ADD COLUMN blocked_at DATETIME NULL;
ALTER TABLE terminals ADD COLUMN revoked_at DATETIME NULL;
UPDATE terminals SET uuid = CONCAT('legacy-', id) WHERE uuid IS NULL OR uuid = '';
ALTER TABLE terminals ADD UNIQUE KEY terminals_uuid_unique (uuid);
ALTER TABLE terminals ADD UNIQUE KEY terminals_server_key_unique (server_key);
ALTER TABLE terminals ADD KEY idx_terminals_status (status);
UPDATE terminals SET status = 'authorized' WHERE status = 'active';
ALTER TABLE settings ADD COLUMN server_mode TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE idempotency_records ADD COLUMN result_entity_type VARCHAR(160) NULL;
ALTER TABLE idempotency_records ADD COLUMN result_entity_id BIGINT UNSIGNED NULL;
ALTER TABLE idempotency_records ADD COLUMN tombstoned_at BIGINT NULL;
-- Correction 3 (ChatGPT Phase 1A review): pending terminals hold NO
-- permanent credential. Rows created before the fix may carry a hash
-- issued at creation; those credentials were never legitimately
-- issued — null them so they can never authenticate. Authorization
-- always mints a fresh secret.
UPDATE terminals SET credential_hash = NULL WHERE status = 'pending' AND credential_hash IS NOT NULL;
