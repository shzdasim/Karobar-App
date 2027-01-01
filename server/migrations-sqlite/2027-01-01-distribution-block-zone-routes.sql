-- Block & Zone Routes (Missing-features Module 2, 2027-01-01).
-- Zone -> Block -> Town -> Area -> Customer; every level optional,
-- unassigned is a valid bucket, no money posts, retail never blocked.
-- Runtime ensure in services/distributionRoutes.js is the backstop.
CREATE TABLE IF NOT EXISTS distribution_zones (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
        route_days VARCHAR(255) NULL, route_sequence INTEGER NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE IF NOT EXISTS distribution_blocks (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        zone_id INTEGER NULL,
        name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
        route_days VARCHAR(255) NULL, route_sequence INTEGER NULL,
        default_salesman_id INTEGER NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_blocks_zone_fk FOREIGN KEY (zone_id)
          REFERENCES distribution_zones (id) ON DELETE SET NULL,
        CONSTRAINT dist_blocks_salesman_fk FOREIGN KEY (default_salesman_id)
          REFERENCES distribution_salesmen (id) ON DELETE SET NULL);

CREATE TABLE IF NOT EXISTS distribution_salesman_zones (
        salesman_id INTEGER NOT NULL, zone_id INTEGER NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (salesman_id, zone_id),
        CONSTRAINT dist_sz_salesman_fk FOREIGN KEY (salesman_id)
          REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
        CONSTRAINT dist_sz_zone_fk FOREIGN KEY (zone_id)
          REFERENCES distribution_zones (id) ON DELETE CASCADE);

CREATE TABLE IF NOT EXISTS distribution_salesman_blocks (
        salesman_id INTEGER NOT NULL, block_id INTEGER NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (salesman_id, block_id),
        CONSTRAINT dist_sb_salesman_fk FOREIGN KEY (salesman_id)
          REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
        CONSTRAINT dist_sb_block_fk FOREIGN KEY (block_id)
          REFERENCES distribution_blocks (id) ON DELETE CASCADE);

CREATE TABLE IF NOT EXISTS distribution_route_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        entity_type VARCHAR(40) NOT NULL, entity_id INTEGER NULL,
        action VARCHAR(40) NOT NULL, reason TEXT NULL,
        before_json TEXT NULL, after_json TEXT NULL,
        user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);

CREATE INDEX IF NOT EXISTS idx_dist_blocks_zone ON distribution_blocks (zone_id);

CREATE INDEX IF NOT EXISTS idx_dist_route_audit_entity ON distribution_route_audit (entity_type, entity_id, id);


ALTER TABLE distribution_towns ADD COLUMN `zone_id` INTEGER NULL;
ALTER TABLE distribution_towns ADD COLUMN `block_id` INTEGER NULL;
ALTER TABLE distribution_towns ADD COLUMN `route_sequence` INT NULL;
ALTER TABLE customers ADD COLUMN `route_sequence` INT NULL;
ALTER TABLE customers ADD COLUMN `route_day` VARCHAR(32) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_zone_id` INTEGER NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_block_id` INTEGER NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_zone_name` VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_block_name` VARCHAR(255) NULL;
ALTER TABLE distribution_gatepasses ADD COLUMN `zone_id` INTEGER NULL;
ALTER TABLE distribution_gatepasses ADD COLUMN `block_id` INTEGER NULL;
ALTER TABLE distribution_gatepasses ADD COLUMN `zone_name` VARCHAR(255) NULL;
ALTER TABLE distribution_gatepasses ADD COLUMN `block_name` VARCHAR(255) NULL;
ALTER TABLE settings ADD COLUMN `distribution_require_route_mode` VARCHAR(16) NOT NULL DEFAULT 'off';
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('distribution.routes', 'sanctum'), ('distribution.routes.view', 'sanctum'), ('distribution.routes.manage', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin')
     AND p.name IN ('distribution.routes', 'distribution.routes.view', 'distribution.routes.manage');
