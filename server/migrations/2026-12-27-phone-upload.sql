-- Phone Upload hub (2026-12-27, Malik-approved design): persistent
-- paired-phone uploads into a desktop Upload Inbox. Additive only.
-- Pairing itself is in-memory (restart = new QR); the inbox tables
-- below survive restarts so received uploads can still be approved.

CREATE TABLE IF NOT EXISTS phone_upload_inbox (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      client_upload_id VARCHAR(80) NOT NULL,
      section VARCHAR(40) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'receiving',
      customer_id BIGINT UNSIGNED NULL, supplier_id BIGINT UNSIGNED NULL,
      target_label VARCHAR(255) NULL, note TEXT NULL,
      phone_id VARCHAR(80) NULL, phone_name VARCHAR(120) NULL,
      paired_by BIGINT UNSIGNED NULL,
      file_count INT NOT NULL DEFAULT 0,
      combined_sha256 VARCHAR(80) NULL, duplicate_of_id BIGINT UNSIGNED NULL,
      direct_saved TINYINT(1) NOT NULL DEFAULT 0,
      reject_reason TEXT NULL, ocr_result MEDIUMTEXT NULL, ocr_error TEXT NULL,
      decided_by BIGINT UNSIGNED NULL, decided_at DATETIME NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY phone_upload_client_unique (client_upload_id),
      KEY idx_phone_upload_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS phone_upload_files (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      inbox_id BIGINT UNSIGNED NOT NULL, page_no INT NOT NULL DEFAULT 1,
      original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
      mime_type VARCHAR(100) NOT NULL, size_bytes BIGINT NOT NULL DEFAULT 0,
      sha256 VARCHAR(80) NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY phone_upload_file_page_unique (inbox_id, page_no),
      CONSTRAINT phone_upload_file_inbox_fk FOREIGN KEY (inbox_id)
        REFERENCES phone_upload_inbox (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE settings ADD COLUMN `phone_upload_enabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `phone_upload_document_approval` VARCHAR(16) NOT NULL DEFAULT 'approval';
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('phone_upload.view', 'sanctum'), ('phone_upload.manage', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND p.name = 'phone_upload.manage'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND p.name = 'phone_upload.view'
     AND (r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
       OR r.id IN (SELECT rhp.role_id FROM role_has_permissions rhp
                   JOIN permissions pp ON pp.id = rhp.permission_id
                   WHERE pp.name IN ('purchase-invoice.create',
                     'distribution.documents.view',
                     'distribution.documents.manage')));
