-- Multi-terminal Phase 1E (live billing window), SQLite.
-- Transactional outbox: billing events inserted in the SAME
-- transaction as the sale/return/void/cancel, published to the
-- admin window afterwards (crash-safe, dedupe by id = seq).
CREATE TABLE IF NOT EXISTS live_billing_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  event_type VARCHAR(40) NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  entity_id INTEGER NULL,
  posted_number VARCHAR(255) NULL,
  user_id INTEGER NULL,
  terminal_id INTEGER NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  payment_method VARCHAR(60) NULL,
  item_count INTEGER NULL,
  discount_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  discount_percentage NUMERIC(15,2) NOT NULL DEFAULT 0,
  detail TEXT NULL,
  published_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_live_billing_unpublished ON live_billing_events (published_at, id);
CREATE INDEX IF NOT EXISTS idx_live_billing_created_at ON live_billing_events (created_at);
CREATE INDEX IF NOT EXISTS idx_live_billing_terminal ON live_billing_events (terminal_id);

-- live-billing.view permission, granted to Admin by default. Owner
-- can grant to a manager role; cashiers do not get it by default
-- (it is oversight of them — events carry amounts).
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('live-billing.view', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name = 'live-billing.view' AND p.guard_name = 'sanctum'
    AND r.name = 'Admin' AND r.guard_name = 'sanctum';
