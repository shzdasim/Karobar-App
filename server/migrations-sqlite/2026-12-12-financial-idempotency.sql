-- Multi-terminal Phase 0.5 (2026-12-12): financial idempotency records.
-- One row per completed keyed financial mutation, scoped to
-- (user_id, terminal_id, operation, idempotency_key); terminal_id 0 =
-- server/standalone (no validated terminal credential). The record is
-- inserted in the same transaction as the mutation (outer transaction in
-- services/idempotency.js), so a lost response + retry replays the stored
-- result instead of double-posting money. Keys expire after 72h
-- (expires_at, epoch ms) and are cleaned up opportunistically; the same
-- cleanup releases sale/payment entity-column keys past the window.
-- Sale create / payment create / PO receive / booker orders keep their
-- existing entity-column mechanisms and do not write rows here.
-- The server also self-creates this table at runtime (the live shop DB
-- is not migrated at boot); this migration covers fresh/migrated DBs.
-- Idempotent: CREATE TABLE/INDEX IF NOT EXISTS.

CREATE TABLE IF NOT EXISTS idempotency_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  terminal_id INTEGER NOT NULL DEFAULT 0,
  operation VARCHAR(160) NOT NULL,
  idempotency_key VARCHAR(191) NOT NULL,
  payload_hash VARCHAR(64) NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  UNIQUE (user_id, terminal_id, operation, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idempotency_records_expires_idx ON idempotency_records (expires_at);
