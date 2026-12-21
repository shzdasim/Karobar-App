-- Lane D 2026-12-21: permissions used by routes/UI but missing from seed,
-- so non-admin delegation could not even grant them. Admin gets them;
-- existing custom roles are untouched (grant deliberately in Roles).
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('backup.create', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('backup.delete', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('backup.download', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('backup.restore', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('backup.upload', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('backup.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('brand.create', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('brand.delete', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('brand.update', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('brand.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('category.create', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('category.delete', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('category.update', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('category.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('product.export', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('purchase-return.create', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('purchase-return.delete', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('purchase-return.update', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('purchase-return.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('sale-return.create', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('sale-return.delete', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('sale-return.update', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('sale-return.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('setting.update', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('setting.view', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('stock-adjustment.update', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('supplier.import', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('supplier.view', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.name = 'Admin' AND r.guard_name = 'sanctum'
     AND p.name IN ('backup.create', 'backup.delete', 'backup.download', 'backup.restore', 'backup.upload', 'backup.view', 'brand.create', 'brand.delete', 'brand.update', 'brand.view', 'category.create', 'category.delete', 'category.update', 'category.view', 'product.export', 'purchase-return.create', 'purchase-return.delete', 'purchase-return.update', 'purchase-return.view', 'sale-return.create', 'sale-return.delete', 'sale-return.update', 'sale-return.view', 'setting.update', 'setting.view', 'stock-adjustment.update', 'supplier.import', 'supplier.view');
