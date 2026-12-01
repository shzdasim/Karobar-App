-- License activation migration — 2026-12-01
-- Real key-activation flow for the Node.js backend (Phase C feature 12).
-- Mirrors .NET LicenseService / LicenseController (offline Ed25519-signed
-- KRBL. keys with tiers + modules) plus the Node-only "pending verification"
-- state for keys that could not be verified (no license server configured
-- or server unreachable).
--
-- RUN ONCE against an existing DB:
--   mysql -uroot karobar < server/migrations/2026-12-01-license.sql
-- (Also append the matching column lines to server/schema.sql so a fresh
-- install gets them; schema.sql itself is not touched by this file.)
--
-- NOTES
-- * `status` is the source of truth: 'valid' | 'pending' | 'invalid' |
--   'expired'. `valid` is kept for backwards compatibility with the old
--   dev-mode stubs and is always kept in sync with status ('valid' <=> 1).
-- * `verified_via`: 'offline-signature' | 'license-server' | 'pending' | NULL.
-- * Backfill honesty: the only pre-existing row is the development
--   placeholder ('node-dev-license', valid = 1) seeded by server/src/seed.js.
--   That key was NEVER verified, so it is demoted to pending — it must never
--   be reported as valid. Genuine KRBL. rows that were stored valid keep
--   their status; the new backend re-verifies their signature on status
--   reads anyway.
-- * No hardware / machine-ID binding is copied from .NET: machine_hash is
--   left NULL by the new backend and is never used to gate validity.
-- * No license-server URL is invented here. Activation against a server
--   only happens when LICENSE_SERVER_URL is set in server/.env (see
--   server/src/routes/license.js); with no URL configured, unsigned keys
--   are recorded as pending, never as valid.

ALTER TABLE licenses
  ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'pending' AFTER valid,
  ADD COLUMN verified_via VARCHAR(30) NULL AFTER reason;

-- Genuine signed keys that were stored valid keep 'valid' status.
UPDATE licenses
  SET status = 'valid', verified_via = 'offline-signature'
  WHERE valid = 1 AND license_key LIKE 'KRBL.%';

-- Anything stored valid that is NOT a signed KRBL. key was never verified
-- (this catches the 'node-dev-license' development placeholder): demote it.
UPDATE licenses
  SET valid = 0,
      status = 'pending',
      verified_via = 'pending',
      reason = 'Pending verification — this key was never verified against a license server or signature'
  WHERE valid = 1 AND license_key NOT LIKE 'KRBL.%';

-- Rows already stored invalid stay invalid.
UPDATE licenses
  SET status = 'invalid'
  WHERE valid = 0 AND status = 'pending'
    AND reason IS NOT NULL AND reason NOT LIKE 'Pending verification%';
