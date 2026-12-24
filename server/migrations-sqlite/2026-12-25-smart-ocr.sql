-- Smart OCR help (2026-12-25): optional MiniCPM exception reader, default OFF.
ALTER TABLE settings ADD COLUMN smart_ocr_enabled INTEGER NOT NULL DEFAULT 0;
