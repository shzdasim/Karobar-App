-- Smart OCR help (2026-12-25): optional MiniCPM exception reader, default OFF.
ALTER TABLE settings ADD COLUMN smart_ocr_enabled TINYINT(1) NOT NULL DEFAULT 0;
