-- Image Finder optional Google provider (2026-12-15, superseded same day
-- by 2026-12-15-image-finder-no-api-chain.sql): the Programmable Search
-- Engine ID column for the OPTIONAL Google Custom Search provider.
-- The earlier google-only UPDATEs (force provider='google', retire pending
-- non-Google candidates) are REMOVED: Malik ordered a no-API-key chain as
-- the default, and pending candidates must never be retired for coming
-- from a non-Google provider. Duplicate-column errors ignored by migrate.js.
ALTER TABLE settings ADD COLUMN image_finder_google_cx VARCHAR(255) NULL;
