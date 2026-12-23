-- Purchase-invoice OCR Phase 3 (2026-12-23): supplier layout templates
-- + correction learning. Learned only from human-confirmed reviews.
CREATE TABLE IF NOT EXISTS ocr_supplier_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  format VARCHAR(32) NOT NULL,
  supplier_name_key VARCHAR(255) NULL,
  profile_json TEXT NULL,
  times_confirmed INTEGER NOT NULL DEFAULT 0,
  last_invoice_number VARCHAR(64) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ocr_template_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ocr_supplier_templates_supplier_format_unique ON ocr_supplier_templates ("supplier_id", "format");
CREATE INDEX IF NOT EXISTS ocr_supplier_templates_name_key_index ON ocr_supplier_templates ("supplier_name_key");
CREATE TABLE IF NOT EXISTS ocr_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  normalized VARCHAR(255) NOT NULL,
  field VARCHAR(32) NOT NULL,
  scanned_value VARCHAR(255) NULL,
  corrected_value VARCHAR(255) NULL,
  times_seen INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ocr_correction_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ocr_corrections_unique ON ocr_corrections ("supplier_id", "normalized", "field", "scanned_value");
