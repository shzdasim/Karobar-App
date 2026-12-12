-- Multi-terminal Phase 1E (live billing window), MySQL.
-- Written to convention; NOT run against live MySQL (server mode is
-- refused on MySQL until independently tested — Phase 1A gate).
-- Transactional outbox: billing events inserted in the SAME
-- transaction as the sale/return/void/cancel, published afterwards.
CREATE TABLE IF NOT EXISTS live_billing_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_type VARCHAR(40) NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  entity_id BIGINT UNSIGNED NULL,
  posted_number VARCHAR(255) NULL,
  user_id BIGINT UNSIGNED NULL,
  terminal_id BIGINT UNSIGNED NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  payment_method VARCHAR(60) NULL,
  item_count INT NULL,
  discount_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  discount_percentage NUMERIC(15,2) NOT NULL DEFAULT 0,
  detail JSON NULL,
  published_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_live_billing_unpublished (published_at, id),
  KEY idx_live_billing_created_at (created_at),
  KEY idx_live_billing_terminal (terminal_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO permissions (name, guard_name) VALUES ('live-billing.view', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name = 'live-billing.view' AND p.guard_name = 'sanctum'
    AND r.name = 'Admin' AND r.guard_name = 'sanctum';
