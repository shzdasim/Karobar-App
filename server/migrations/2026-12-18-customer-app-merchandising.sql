-- Customer app home-screen merchandising (DVAGO-matching Phase 1,
-- 2026-12-18): banners, promise line and category tile order as one
-- JSON document on the single customer_app_settings row. NULL = safe
-- empty defaults (no banners, no promise, natural category order).
-- Shape/validation live in services/customerAppSettings.js; the
-- publisher copies it into the profile + manifest as `merchandising`.
ALTER TABLE customer_app_settings ADD COLUMN merchandising_json TEXT NULL;
