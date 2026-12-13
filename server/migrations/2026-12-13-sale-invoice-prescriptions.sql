-- Prescription attachments on sale invoices (retail + wholesale):
-- staff drag a prescription image/PDF from WhatsApp (or the OS) onto the
-- invoice create/show page. Files live on disk under
-- <storage>/prescriptions/; this table is the metadata + invoice link.
-- sale_invoice_id NULL = staged upload from the create page (attached in
-- the create transaction; swept after 24h if the create is abandoned).
-- MySQL twin of migrations-sqlite/2026-12-13-sale-invoice-prescriptions.sql.
CREATE TABLE IF NOT EXISTS sale_invoice_prescriptions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  sale_invoice_id BIGINT UNSIGNED NULL,
  staged_by BIGINT UNSIGNED NULL,
  original_name VARCHAR(255) NOT NULL,
  stored_path VARCHAR(500) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes BIGINT NOT NULL DEFAULT 0,
  source VARCHAR(20) NOT NULL DEFAULT 'upload',
  whatsapp_message_id BIGINT UNSIGNED NULL,
  uploaded_by BIGINT UNSIGNED NULL,
  attached_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_rx_invoice (sale_invoice_id),
  KEY idx_rx_staged (sale_invoice_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
