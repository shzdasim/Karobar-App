-- Stage 1 (Order Booker): pairing codes, pairings, shop assignments, audit log,
-- customer coordinates (D6), Booker role + permissions (D2).
-- Idempotent: re-running ignores "already exists" / "duplicate column name".

-- Short-lived single-use pairing codes (D5: 10 minutes). Codes are stored
-- hashed (sha256) — the plaintext code is shown to the desk once, at
-- generation time, and never stored. claimed_at NULL = unclaimed.
CREATE TABLE IF NOT EXISTS booker_pairing_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  code_hash VARCHAR(255) NOT NULL,
  manual_code_hash VARCHAR(255) NOT NULL,
  booker_user_id INTEGER NOT NULL,
  business_name VARCHAR(255) NOT NULL,
  expires_at TEXT NOT NULL,
  claimed_at TEXT NULL,
  created_by_user_id INTEGER NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS booker_pairing_codes_code_hash_unique ON booker_pairing_codes ("code_hash");
CREATE UNIQUE INDEX IF NOT EXISTS booker_pairing_codes_manual_code_hash_unique ON booker_pairing_codes ("manual_code_hash");
CREATE INDEX IF NOT EXISTS booker_pairing_codes_booker_idx ON booker_pairing_codes ("booker_user_id");

-- One row per paired phone. revoked_at NULL = active. One active pairing
-- per device is enforced by the partial unique index + the claim service
-- (MySQL has no partial indexes, so the service check is the enforcement
-- there — see bookerPairing.js).
CREATE TABLE IF NOT EXISTS booker_pairings (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  device_id VARCHAR(255) NOT NULL,
  booker_user_id INTEGER NOT NULL,
  device_token_id INTEGER NULL,
  paired_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TEXT NULL,
  revoked_at TEXT NULL,
  revoked_by_user_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS booker_pairings_device_active_unique ON booker_pairings ("device_id") WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS booker_pairings_booker_idx ON booker_pairings ("booker_user_id");
CREATE INDEX IF NOT EXISTS booker_pairings_token_idx ON booker_pairings ("device_token_id");

-- Fixed route (Q1) + one shop, one booker (D7): customer_id is unique.
CREATE TABLE IF NOT EXISTS booker_shop_assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  booker_user_id INTEGER NOT NULL,
  customer_id INTEGER NOT NULL,
  assigned_by_user_id INTEGER NOT NULL,
  assigned_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS booker_shop_assignments_customer_unique ON booker_shop_assignments ("customer_id");
CREATE INDEX IF NOT EXISTS booker_shop_assignments_booker_idx ON booker_shop_assignments ("booker_user_id");

-- Audit trail for pairing/auth events (generate/claim/disconnect/revoke/pin).
CREATE TABLE IF NOT EXISTS booker_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  event VARCHAR(64) NOT NULL,
  booker_user_id INTEGER NULL,
  device_id VARCHAR(255) NULL,
  actor_user_id INTEGER NULL,
  detail TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS booker_audit_log_event_idx ON booker_audit_log ("event");
CREATE INDEX IF NOT EXISTS booker_audit_log_booker_idx ON booker_audit_log ("booker_user_id");

-- Customer coordinates (D6) — nullable; no existing row is touched.
ALTER TABLE customers ADD COLUMN latitude NUMERIC(10,7) NULL;
ALTER TABLE customers ADD COLUMN longitude NUMERIC(10,7) NULL;

-- Booker role (D2) + booker permissions. The Booker role gets booker.view
-- only; the desk permissions are for staff/admin and are granted to Admin
-- by the seeder (seed.js assigns every permission to Admin).
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('booker.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('booker.manage', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('booker.pairing.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('booker.pairing.manage', 'sanctum');
INSERT OR IGNORE INTO roles (name, guard_name) VALUES ('Booker', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name = 'booker.view' AND p.guard_name = 'sanctum'
    AND r.name = 'Booker' AND r.guard_name = 'sanctum';
