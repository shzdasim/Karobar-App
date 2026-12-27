-- Phone Upload hub (2026-12-27, Malik-approved design): persistent
-- paired-phone uploads into a desktop Upload Inbox. Additive only.

CREATE TABLE IF NOT EXISTS phone_upload_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        client_upload_id VARCHAR(80) NOT NULL,
        section VARCHAR(40) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'receiving',
        customer_id INTEGER NULL, supplier_id INTEGER NULL,
        target_label VARCHAR(255) NULL, note TEXT NULL,
        phone_id VARCHAR(80) NULL, phone_name VARCHAR(120) NULL,
        paired_by INTEGER NULL,
        file_count INTEGER NOT NULL DEFAULT 0,
        combined_sha256 VARCHAR(80) NULL, duplicate_of_id INTEGER NULL,
        direct_saved TINYINT(1) NOT NULL DEFAULT 0,
        reject_reason TEXT NULL, ocr_result TEXT NULL, ocr_error TEXT NULL,
        decided_by INTEGER NULL, decided_at TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT phone_upload_client_unique UNIQUE (client_upload_id));
CREATE TABLE IF NOT EXISTS phone_upload_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        inbox_id INTEGER NOT NULL, page_no INTEGER NOT NULL DEFAULT 1,
        original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
        mime_type VARCHAR(100) NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 VARCHAR(80) NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT phone_upload_file_inbox_fk FOREIGN KEY (inbox_id)
          REFERENCES phone_upload_inbox (id) ON DELETE CASCADE,
        CONSTRAINT phone_upload_file_page_unique UNIQUE (inbox_id, page_no));
CREATE INDEX IF NOT EXISTS idx_phone_upload_status ON phone_upload_inbox (status);

ALTER TABLE settings ADD COLUMN phone_upload_enabled TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN phone_upload_document_approval VARCHAR(16) NOT NULL DEFAULT 'approval';
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('phone_upload.view', 'sanctum'), ('phone_upload.manage', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND p.name = 'phone_upload.manage'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND p.name = 'phone_upload.view'
     AND (r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
       OR r.id IN (SELECT rhp.role_id FROM role_has_permissions rhp
                   JOIN permissions pp ON pp.id = rhp.permission_id
                   WHERE pp.name IN ('purchase-invoice.create',
                     'distribution.documents.view',
                     'distribution.documents.manage')));
