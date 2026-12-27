-- Fix A-05 (2026-12-27): permissions referenced by imports/Cube AI
-- but never seeded, so non-admins could never be granted them.
-- Admin gets them; custom roles untouched (grant in Roles).
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('brand.import', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('category.import', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('customer.import', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('product.import', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('supplier.create', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('supplier.update', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('storage-location.create', 'sanctum');
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('expense-category.create', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.name = 'Admin' AND r.guard_name = 'sanctum'
     AND p.name IN ('brand.import', 'category.import', 'customer.import', 'product.import', 'supplier.create', 'supplier.update', 'storage-location.create', 'expense-category.create');
