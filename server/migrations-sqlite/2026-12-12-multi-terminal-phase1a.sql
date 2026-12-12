-- Multi-terminal Phase 1A (2026-12-12): terminal registry + seats +
-- server mode + idempotency tombstones.
--
-- terminals: the real registry replacing the Phase 0 contract stub.
-- Canonical statuses ONLY: pending / authorized / blocked / revoked
-- (any Phase 0-era 'active' row converts to 'authorized' below).
-- kind='server' + server_key='server' (unique) is the shop server PC's
-- own first-class row: seat 1, never blockable/revocable via API/UI.
-- credential_hash = sha256(secret); the secret itself is never stored.
-- Seat counting is derived (authorized + blocked), never a stored
-- counter that can drift. printer_config / whatsapp_toast / fbr_pos_id
-- are reserved columns for Phase 1D/FBR verification.
-- The server also self-creates this table at runtime (live shop DB is
-- not migrated at boot); this migration covers fresh/migrated DBs.
--
-- settings.server_mode: default off; enabling is licence/driver gated
-- in services/terminals.js (Platinum server_terminals; refused on
-- MySQL). Standalone behaviour unchanged while off.
--
-- idempotency_records tombstone columns: after the 72h response-body
-- expiry the compact tombstone (scope, key, payload fingerprint,
-- result entity reference, tombstoned_at) is kept permanently.
-- Idempotent: CREATE IF NOT EXISTS + duplicate-column tolerance in
-- migrate.js.

CREATE TABLE IF NOT EXISTS terminals (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  uuid VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'counter',
  server_key VARCHAR(16) NULL,
  credential_hash VARCHAR(64) NULL,
  credential_version INTEGER NOT NULL DEFAULT 1,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  hostname VARCHAR(255) NULL,
  shell_version VARCHAR(64) NULL,
  device_info TEXT NULL,
  printer_config TEXT NULL,
  whatsapp_toast INTEGER NOT NULL DEFAULT 0,
  fbr_pos_id VARCHAR(255) NULL,
  last_seen_at TEXT NULL,
  last_ip VARCHAR(45) NULL,
  authorized_at TEXT NULL,
  blocked_at TEXT NULL,
  revoked_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
-- Legacy adoption: real shop DBs may already carry the .NET-era
-- terminals table (terminal_uid/mode/is_authorized, no uuid/status).
-- CREATE above no-ops there, so add every Phase 1A column explicitly
-- (duplicate-column tolerated) BEFORE creating indexes. Legacy rows
-- land as pending counters with a synthetic uuid; an admin
-- re-authorizes them, which issues their first credential. Runtime
-- ensure (services/terminals.js) additionally maps a legacy
-- mode='server' row to the server registry row when present.
ALTER TABLE terminals ADD COLUMN uuid VARCHAR(64) NULL;
ALTER TABLE terminals ADD COLUMN kind VARCHAR(16) NOT NULL DEFAULT 'counter';
ALTER TABLE terminals ADD COLUMN server_key VARCHAR(16) NULL;
ALTER TABLE terminals ADD COLUMN credential_hash VARCHAR(64) NULL;
ALTER TABLE terminals ADD COLUMN credential_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE terminals ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'pending';
ALTER TABLE terminals ADD COLUMN shell_version VARCHAR(64) NULL;
ALTER TABLE terminals ADD COLUMN device_info TEXT NULL;
ALTER TABLE terminals ADD COLUMN printer_config TEXT NULL;
ALTER TABLE terminals ADD COLUMN whatsapp_toast INTEGER NOT NULL DEFAULT 0;
ALTER TABLE terminals ADD COLUMN fbr_pos_id VARCHAR(255) NULL;
ALTER TABLE terminals ADD COLUMN last_ip VARCHAR(45) NULL;
ALTER TABLE terminals ADD COLUMN authorized_at TEXT NULL;
ALTER TABLE terminals ADD COLUMN blocked_at TEXT NULL;
ALTER TABLE terminals ADD COLUMN revoked_at TEXT NULL;
UPDATE terminals SET uuid = 'legacy-' || id WHERE uuid IS NULL OR uuid = '';
CREATE UNIQUE INDEX IF NOT EXISTS terminals_uuid_unique ON terminals (uuid);
CREATE UNIQUE INDEX IF NOT EXISTS terminals_server_key_unique ON terminals (server_key);
CREATE INDEX IF NOT EXISTS idx_terminals_status ON terminals (status);
UPDATE terminals SET status = 'authorized' WHERE status = 'active';
ALTER TABLE settings ADD COLUMN server_mode INTEGER NOT NULL DEFAULT 0;
ALTER TABLE idempotency_records ADD COLUMN result_entity_type VARCHAR(160) NULL;
ALTER TABLE idempotency_records ADD COLUMN result_entity_id INTEGER NULL;
ALTER TABLE idempotency_records ADD COLUMN tombstoned_at BIGINT NULL;
-- Correction 3 (ChatGPT Phase 1A review): pending terminals hold NO
-- permanent credential. Rows created before the fix may carry a hash
-- issued at creation; those credentials were never legitimately
-- issued — null them so they can never authenticate. Authorization
-- always mints a fresh secret.
UPDATE terminals SET credential_hash = NULL WHERE status = 'pending' AND credential_hash IS NOT NULL;
