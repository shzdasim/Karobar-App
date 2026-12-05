-- Grant the Routes & Areas desk permissions to the Admin role.
-- (The 2026-12-05-booker-routes migration creates the permission rows, and
-- seed.js gives Admin every permission on a fresh install — but existing
-- installs never re-run the seeder, so Admin would 403 on /bookers/routes
-- and on the desk routes API without this grant.)
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
  WHERE p.name IN ('booker.routes.view', 'booker.routes.manage') AND p.guard_name = 'sanctum'
    AND r.name = 'Admin' AND r.guard_name = 'sanctum';
