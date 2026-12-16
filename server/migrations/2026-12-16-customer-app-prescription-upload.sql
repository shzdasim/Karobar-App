-- City Pharmacy customer app prescription uploads (2026-12-16):
-- the Android app uploads prescription files to Firebase Storage
-- (prescriptions/{uid}/..., server/storage.rules) and the order doc
-- carries metadata only. The shop PC downloads the bytes via the
-- Admin SDK into local storage; the desk views/downloads through an
-- authenticated audited endpoint.
--
-- order_requests columns:
--   prescription_files          JSON metadata array
--                               [{storage_path, file_name, content_type,
--                                 size_bytes, uploaded_at,
--                                 download_status, local_path, ...}]
--   prescription_status         none | pending_review | accepted |
--                               rejected | reference_only
--                               (reference_only = legacy text-reference
--                               path, no uploaded file)
--   prescription_viewed_by/at   last desk view of an uploaded file
--                               (accept requires the acceptor viewed)
--   prescription_reviewed_by/at pharmacist accept/reject stamp
--   prescription_reject_reason  why the prescription was rejected
--                               (order returns to narcotic hold)
-- Idempotent: duplicate column errors (1060) are ignored by migrate.js.
ALTER TABLE order_requests ADD COLUMN prescription_files TEXT NULL;
ALTER TABLE order_requests ADD COLUMN prescription_status VARCHAR(20) NOT NULL DEFAULT 'none';
ALTER TABLE order_requests ADD COLUMN prescription_viewed_by BIGINT UNSIGNED NULL;
ALTER TABLE order_requests ADD COLUMN prescription_viewed_at DATETIME NULL;
ALTER TABLE order_requests ADD COLUMN prescription_reviewed_by BIGINT UNSIGNED NULL;
ALTER TABLE order_requests ADD COLUMN prescription_reviewed_at DATETIME NULL;
ALTER TABLE order_requests ADD COLUMN prescription_reject_reason TEXT NULL;
