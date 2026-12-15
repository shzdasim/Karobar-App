-- Image Finder no-API chain (Malik, 2026-12-15): default provider is the
-- keyless chain (approved cache -> barcode DBs -> Wikimedia logos ->
-- Pakistani pharmacy adapters -> DuckDuckGo). Google Custom Search is
-- optional only. Legacy provider values migrate to 'chain'; a forced
-- 'google' with no key+cx configured also falls back to 'chain', while a
-- genuinely configured Google setup is left untouched. Pending candidates
-- are NOT retired. Safe to re-run (migrations re-apply on stamp change).
UPDATE settings SET image_finder_provider = 'chain'
 WHERE image_finder_provider NOT IN ('chain', 'google')
    OR (image_finder_provider = 'google'
        AND (image_finder_api_key IS NULL OR image_finder_api_key = ''
             OR image_finder_google_cx IS NULL OR image_finder_google_cx = ''));
