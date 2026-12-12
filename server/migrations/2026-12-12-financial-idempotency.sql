-- Multi-terminal Phase 0.5 (2026-12-12): financial idempotency records.
-- One row per completed keyed financial mutation, scoped to
-- (user_id, terminal_id, operation, idempotency_key); terminal_id 0 =
-- server/standalone (no validated terminal credential). Keys expire
-- after 72h (expires_at, epoch ms) with opportunistic cleanup in
-- services/idempotency.js, which also releases sale/payment
-- entity-column keys past the window. Sale create / payment create /
-- PO receive / booker orders keep their existing entity-column
-- mechanisms and do not write rows here.
-- Idempotent: CREATE TABLE IF NOT EXISTS (re-running ignores
-- duplicate table/key errors in migrate.js).

CREATE TABLE IF NOT EXISTS idempotency_records (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  terminal_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  operation VARCHAR(160) NOT NULL,
  idempotency_key VARCHAR(191) NOT NULL,
  payload_hash VARCHAR(64) NOT NULL,
  response_status INT NOT NULL,
  response_body MEDIUMTEXT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY idempotency_records_scope_unique (user_id, terminal_id, operation, idempotency_key),
  KEY idempotency_records_expires_idx (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
