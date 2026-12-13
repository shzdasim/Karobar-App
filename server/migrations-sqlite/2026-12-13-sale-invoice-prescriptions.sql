-- Prescription attachments on sale invoices (retail + wholesale):
-- staff drag a prescription image/PDF from WhatsApp (or the OS) onto the
-- invoice create/show page. Files live on disk under
-- <storage>/prescriptions/; this table is the metadata + invoice link.
-- sale_invoice_id NULL = staged upload from the create page (attached in
-- the create transaction; swept after 24h if the create is abandoned).
-- SQLite twin of migrations/2026-12-13-sale-invoice-prescriptions.sql.
CREATE TABLE IF NOT EXISTS sale_invoice_prescriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  sale_invoice_id INTEGER NULL,
  staged_by INTEGER NULL,
  original_name VARCHAR(255) NOT NULL,
  stored_path VARCHAR(500) NOT NULL,
  mime_type VARCHAR(100) NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  source VARCHAR(20) NOT NULL DEFAULT 'upload',
  whatsapp_message_id INTEGER NULL,
  uploaded_by INTEGER NULL,
  attached_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_rx_invoice ON sale_invoice_prescriptions (sale_invoice_id);
CREATE INDEX IF NOT EXISTS idx_rx_staged ON sale_invoice_prescriptions (sale_invoice_id, created_at);
