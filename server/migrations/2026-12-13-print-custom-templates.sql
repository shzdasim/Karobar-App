-- Custom print templates (2026-12-13 print popup redesign). MySQL twin of
-- migrations-sqlite/2026-12-13-print-custom-templates.sql. Idempotent:
-- duplicate-column errors are ignored by the migrator.
ALTER TABLE settings ADD COLUMN print_custom_templates_json JSON NULL;
