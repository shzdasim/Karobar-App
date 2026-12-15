-- Image Finder Google-only (Malik, 2026-12-15): DuckDuckGo/Bing removed.
-- Google Custom Search needs API key (image_finder_api_key) + Programmable
-- Search Engine ID (image_finder_google_cx). Pending non-Google candidates
-- are retired so they are never shown/applied. Idempotent-ish: duplicate
-- column errors ignored by migrate.js; UPDATE is safe to re-run.
ALTER TABLE settings ADD COLUMN image_finder_google_cx VARCHAR(255) NULL;
UPDATE settings SET image_finder_provider = 'google';
UPDATE image_finder_candidates SET status = 'skipped' WHERE status = 'pending' AND provider <> 'google';
