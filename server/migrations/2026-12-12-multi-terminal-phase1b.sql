-- Multi-terminal Phase 1B (pairing + TLS), MySQL.
-- Written to convention; NOT run against live MySQL (server mode is
-- refused on MySQL until independently tested — Phase 1A gate).
-- The server TLS identity itself is NOT in the database (0600 files),
-- so imports/restores can never carry it.
ALTER TABLE terminals ADD COLUMN pending_credential_hash VARCHAR(64) NULL;
ALTER TABLE terminals ADD COLUMN pending_credential_expires_at DATETIME NULL;

CREATE TABLE IF NOT EXISTS terminal_pairing_codes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code_hash VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  attempts INT NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  used_at DATETIME NULL,
  PRIMARY KEY (id),
  KEY idx_pairing_codes_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS terminal_pairing_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  terminal_id BIGINT UNSIGNED NULL,
  device_uuid VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  hostname VARCHAR(255) NULL,
  shell_version VARCHAR(64) NULL,
  pairing_secret_hash VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  previously_revoked TINYINT(1) NOT NULL DEFAULT 0,
  ip VARCHAR(45) NULL,
  expires_at DATETIME NOT NULL,
  approved_at DATETIME NULL,
  rejected_at DATETIME NULL,
  delivered_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_pairing_requests_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
