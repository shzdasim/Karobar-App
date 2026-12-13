-- Print geometry schema v2 (2026-12-13 print-system port).
-- print_paper_width_mm keeps its name but is now explicitly the
-- printable/content width (0=Auto); physical paper, calibration offset,
-- preferred device and per-printer calibration get their own columns.
-- Legacy width values are reinterpreted by resolvePrintGeometry, never
-- discarded. Idempotent: duplicate-column errors ignored by migrate.js.
ALTER TABLE settings ADD COLUMN print_paper_size_mm INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN print_left_offset_mm REAL NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN print_geometry_version INTEGER NOT NULL DEFAULT 2;
ALTER TABLE settings ADD COLUMN print_printer_device TEXT NOT NULL DEFAULT '';
ALTER TABLE settings ADD COLUMN print_calibration_json TEXT NULL;
