-- Purchase-invoice OCR (2026-12-23): setting default OFF + supplier alias
-- learning table. OCR endpoints 403 while purchase_ocr_enabled = 0.
ALTER TABLE settings ADD COLUMN purchase_ocr_enabled INTEGER NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS ocr_product_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  invoice_name_raw VARCHAR(255) NOT NULL,
  normalized VARCHAR(255) NOT NULL,
  product_id INTEGER NOT NULL,
  times_used INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ocr_alias_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
  CONSTRAINT ocr_alias_product_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ocr_product_aliases_supplier_normalized_unique ON ocr_product_aliases ("supplier_id", "normalized");
