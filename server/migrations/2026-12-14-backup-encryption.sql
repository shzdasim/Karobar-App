-- Backup encryption Phase 1 (2026-12-14): opt-in AES-256-GCM encrypted
-- backups. Singleton config row; master key wrapped by password,
-- recovery key and machine key. Default: no row = encryption OFF,
-- plain backups exactly as before. MySQL twin.
CREATE TABLE IF NOT EXISTS backup_encryption (
  id INTEGER PRIMARY KEY AUTO_INCREMENT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,
  key_id VARCHAR(64) NULL,
  mk_by_password TEXT NULL,
  mk_by_recovery TEXT NULL,
  mk_by_machine TEXT NULL,
  password_set_at TEXT NULL,
  recovery_created_at TEXT NULL,
  confirmed_at TEXT NULL,
  last_encrypted_backup_at TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
);
