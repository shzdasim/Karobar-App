-- Purchase-invoice OCR Phase 3 (2026-12-23): supplier layout templates
-- + correction learning. Learned only from human-confirmed reviews.
CREATE TABLE IF NOT EXISTS ocr_supplier_templates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  format VARCHAR(32) NOT NULL,
  supplier_name_key VARCHAR(255) NULL,
  profile_json TEXT NULL,
  times_confirmed INT NOT NULL DEFAULT 0,
  last_invoice_number VARCHAR(64) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY ocr_supplier_templates_supplier_format_unique (supplier_id, format),
  KEY ocr_supplier_templates_name_key_index (supplier_name_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS ocr_corrections (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  normalized VARCHAR(255) NOT NULL,
  field VARCHAR(32) NOT NULL,
  scanned_value VARCHAR(255) NULL,
  corrected_value VARCHAR(255) NULL,
  times_seen INT NOT NULL DEFAULT 1,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY ocr_corrections_unique (supplier_id, normalized, field, scanned_value)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
