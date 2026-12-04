-- License activation migration — SQLite port of server/migrations/2026-12-01-license.sql
-- Ported 2026-12-04 by the schema-port agent.
--
-- What changed vs the MySQL original:
-- * AFTER valid / AFTER reason dropped: SQLite has no column positioning
--   (new columns always append). Column order is irrelevant to the app.
-- * TINYINT(1) -> INTEGER; VARCHAR kept as declared.
-- * SQLite has NO ADD COLUMN IF NOT EXISTS, so the two ALTER TABLE
--   statements raise "duplicate column name: <col>" (code
--   ERR_SQLITE_ERROR, errcode 1) on a second run. migrate.js must catch
--   and ignore exactly that error (the MySQL runner ignores errno 1060
--   "Duplicate column name" the same way).
-- * The three UPDATEs are verbatim — LIKE works identically in SQLite
--   for these ASCII patterns ('KRBL.%').
--
-- NOTE: a fresh DB built from server/schema.sqlite.sql already contains
-- status + verified_via on licenses, so on a fresh DB both ALTERs raise
-- "duplicate column name" and are skipped by the runner, and the UPDATEs
-- run against the (empty) licenses table. These statements exist for DBs
-- created from a pre-license schema.

ALTER TABLE licenses ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'pending';
ALTER TABLE licenses ADD COLUMN verified_via VARCHAR(30) NULL;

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
