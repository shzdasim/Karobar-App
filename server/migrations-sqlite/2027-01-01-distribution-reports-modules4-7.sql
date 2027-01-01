-- Missing-features Modules 4-7 (Sales Matrix, Bonus & Hidden Discount
-- true cost, Period Comparison, Retail vs Wholesale): read-only
-- reports over existing tables, so no new tables/columns. Only the
-- four report permissions, granted to Admin/Manager like Group
-- Reports. Existing distribution.reports.view also opens them.
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('reports.matrix', 'sanctum'), ('reports.scheme_cost', 'sanctum'), ('reports.compare', 'sanctum'), ('reports.mode_picture', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('reports.matrix', 'reports.scheme_cost', 'reports.compare', 'reports.mode_picture');
