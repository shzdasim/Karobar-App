-- Multi-terminal Phase 1B (pairing + TLS), SQLite.
-- Pairing codes/requests + credential rotation confirm-transition
-- columns. The server TLS identity itself is NOT in the database
-- (0600 files next to it) so imports/restores can never carry it.
ALTER TABLE terminals ADD COLUMN pending_credential_hash VARCHAR(64) NULL;
ALTER TABLE terminals ADD COLUMN pending_credential_expires_at TEXT NULL;

CREATE TABLE IF NOT EXISTS terminal_pairing_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  code_hash VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  used_at TEXT NULL
);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_status ON terminal_pairing_codes (status);

CREATE TABLE IF NOT EXISTS terminal_pairing_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  terminal_id INTEGER NULL,
  device_uuid VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  hostname VARCHAR(255) NULL,
  shell_version VARCHAR(64) NULL,
  pairing_secret_hash VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  previously_revoked INTEGER NOT NULL DEFAULT 0,
  ip VARCHAR(45) NULL,
  expires_at TEXT NOT NULL,
  approved_at TEXT NULL,
  rejected_at TEXT NULL,
  delivered_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_pairing_requests_status ON terminal_pairing_requests (status);
