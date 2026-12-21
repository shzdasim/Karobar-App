-- Perf Batch 4 lane C (2026-12-21): catalogue publish hash-skip.
-- Persisted publish state (JSON: relay identity, manifest content
-- hash, per-chunk content hashes, chunk count) on the single
-- customer_app_settings row, so a republish writes only changed
-- chunks and deletes stale chunk ids by count instead of
-- downloading the whole catalogue back from Firestore to find them.
-- NULL = no state yet (first publish after upgrade): full write,
-- previous chunk count recovered from customer_app_publish_log.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE customer_app_settings ADD COLUMN last_published_state_json TEXT NULL;
