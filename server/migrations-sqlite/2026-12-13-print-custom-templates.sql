-- Custom print templates (2026-12-13 print popup redesign).
-- JSON array of {id:'custom:<slug>',name,base,options}; thermal_template /
-- a4_template may store a custom id. Idempotent: duplicate-column errors
-- ignored by migrate.js.
ALTER TABLE settings ADD COLUMN print_custom_templates_json TEXT NULL;
