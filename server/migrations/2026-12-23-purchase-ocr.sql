-- Purchase-invoice OCR (2026-12-23): setting default OFF + supplier alias
-- learning table. OCR endpoints 403 while purchase_ocr_enabled = 0.
ALTER TABLE settings ADD COLUMN purchase_ocr_enabled TINYINT(1) NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS ocr_product_aliases (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  invoice_name_raw VARCHAR(255) NOT NULL,
  normalized VARCHAR(255) NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  times_used INT NOT NULL DEFAULT 0,
  last_used_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY ocr_product_aliases_supplier_normalized_unique (supplier_id, normalized),
  KEY ocr_product_aliases_product_id_index (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
