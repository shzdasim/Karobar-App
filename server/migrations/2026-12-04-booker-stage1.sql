-- Stage 1 (Order Booker): pairing codes, pairings, shop assignments, audit log,
-- customer coordinates (D6), Booker role + permissions (D2).
-- Idempotent: re-running ignores duplicate table/column/key errors (1050/1060/1061).

-- Short-lived single-use pairing codes (D5: 10 minutes). Codes are stored
-- hashed (sha256) — the plaintext code is shown to the desk once, at
-- generation time, and never stored. claimed_at NULL = unclaimed.
CREATE TABLE IF NOT EXISTS booker_pairing_codes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code_hash VARCHAR(255) NOT NULL,
  manual_code_hash VARCHAR(255) NOT NULL,
  booker_user_id BIGINT UNSIGNED NOT NULL,
  business_name VARCHAR(255) NOT NULL,
  expires_at DATETIME NOT NULL,
  claimed_at DATETIME NULL,
  created_by_user_id BIGINT UNSIGNED NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY booker_pairing_codes_code_hash_unique (code_hash),
  UNIQUE KEY booker_pairing_codes_manual_code_hash_unique (manual_code_hash),
  KEY booker_pairing_codes_booker_idx (booker_user_id)
);

-- One row per paired phone. revoked_at NULL = active. MySQL has no partial
-- unique indexes, so one-active-pairing-per-device is enforced by the claim
-- service (bookerPairing.js), not by the schema.
CREATE TABLE IF NOT EXISTS booker_pairings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  device_id VARCHAR(255) NOT NULL,
  booker_user_id BIGINT UNSIGNED NOT NULL,
  device_token_id BIGINT UNSIGNED NULL,
  paired_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME NULL,
  revoked_at DATETIME NULL,
  revoked_by_user_id BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY booker_pairings_device_idx (device_id),
  KEY booker_pairings_booker_idx (booker_user_id),
  KEY booker_pairings_token_idx (device_token_id)
);

-- Fixed route (Q1) + one shop, one booker (D7): customer_id is unique.
CREATE TABLE IF NOT EXISTS booker_shop_assignments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  booker_user_id BIGINT UNSIGNED NOT NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  assigned_by_user_id BIGINT UNSIGNED NOT NULL,
  assigned_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY booker_shop_assignments_customer_unique (customer_id),
  KEY booker_shop_assignments_booker_idx (booker_user_id)
);

-- Audit trail for pairing/auth events (generate/claim/disconnect/revoke/pin).
CREATE TABLE IF NOT EXISTS booker_audit_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  event VARCHAR(64) NOT NULL,
  booker_user_id BIGINT UNSIGNED NULL,
  device_id VARCHAR(255) NULL,
  actor_user_id BIGINT UNSIGNED NULL,
  detail TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  KEY booker_audit_log_event_idx (event),
  KEY booker_audit_log_booker_idx (booker_user_id)
);

-- Customer coordinates (D6) — nullable; no existing row is touched.
ALTER TABLE customers ADD COLUMN latitude DECIMAL(10,7) NULL;
ALTER TABLE customers ADD COLUMN longitude DECIMAL(10,7) NULL;

-- Booker role (D2) + booker permissions. The Booker role gets booker.view
-- only; the desk permissions are for staff/admin and are granted to Admin
-- by the seeder (seed.js assigns every permission to Admin).
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('booker.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('booker.manage', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('booker.pairing.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('booker.pairing.manage', 'sanctum');
INSERT IGNORE INTO roles (name, guard_name) VALUES ('Booker', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name = 'booker.view' AND p.guard_name = 'sanctum'
    AND r.name = 'Booker' AND r.guard_name = 'sanctum';
