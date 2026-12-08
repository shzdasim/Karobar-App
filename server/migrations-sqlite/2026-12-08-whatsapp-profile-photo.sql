-- WhatsApp contact profile photos (2026-12-08): one column on
-- whatsapp_contacts holding the sidecar-downloaded picture's relative path
-- (media/profiles/<phone>.<ext>), served via the authenticated
-- GET /api/whatsapp/contacts/:phone/photo route. Idempotent: re-running a
-- duplicate-column error is ignored by migrate.js (message match).
ALTER TABLE whatsapp_contacts ADD COLUMN profile_photo_path VARCHAR(255) NULL;
