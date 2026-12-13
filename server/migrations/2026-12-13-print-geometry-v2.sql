-- Print geometry schema v2 (2026-12-13 print-system port). MySQL twin of
-- migrations-sqlite/2026-12-13-print-geometry-v2.sql. Idempotent:
-- duplicate-column errors are ignored by the migrator.
ALTER TABLE settings ADD COLUMN print_paper_size_mm INT NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN print_left_offset_mm DECIMAL(5,2) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN print_geometry_version INT NOT NULL DEFAULT 2;
ALTER TABLE settings ADD COLUMN print_printer_device VARCHAR(255) NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN print_calibration_json JSON NULL;
