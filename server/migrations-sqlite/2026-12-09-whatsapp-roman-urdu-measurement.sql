-- WhatsApp B2.2-RU Phase 4 — privacy-safe unknown-token measurement
-- (2026-12-09): SQLite port of
-- migrations/2026-12-09-whatsapp-roman-urdu-measurement.sql.
-- Aggregate-only counts, DISABLED by default. NEVER stores message
-- text, phone numbers, customer IDs, message IDs, token sequences or
-- sentence structure. One row per (token, week) — no per-message, no
-- per-customer rows. Retention ~30 days (the service prunes older
-- weekly buckets); a token reaches human review only after the
-- minimum frequency threshold (default 5).
-- - settings.whatsapp_ru_measurement_enabled: global flag, default OFF (0).
-- - settings.whatsapp_ru_measurement_min_count: review threshold, default 5.
-- - whatsapp_roman_urdu_unknown_tokens: weekly aggregate counts.
-- - whatsapp_roman_urdu_token_reviews: human approve/reject decisions
--   (+ suggested canonical meaning). Review NEVER modifies the lexicon.
-- Idempotent: re-running a duplicate-column error is ignored by migrate.js
-- (message match); tables/indexes use IF NOT EXISTS.
ALTER TABLE settings ADD COLUMN whatsapp_ru_measurement_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN whatsapp_ru_measurement_min_count INTEGER NOT NULL DEFAULT 5;

CREATE TABLE IF NOT EXISTS whatsapp_roman_urdu_unknown_tokens (
  shop_id INTEGER NOT NULL DEFAULT 1,
  token VARCHAR(64) NOT NULL,
  period_start DATE NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (shop_id, token, period_start)
);

CREATE TABLE IF NOT EXISTS whatsapp_roman_urdu_token_reviews (
  token VARCHAR(64) NOT NULL PRIMARY KEY,
  review_status VARCHAR(16) NOT NULL DEFAULT 'new',
  suggested_canonical VARCHAR(64) NULL,
  review_note VARCHAR(255) NULL,
  reviewed_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
