-- WhatsApp sync completeness (2026-12-11, Lane B): app-state chat flags
-- (archived / pinned / muted, synced from the phone) on contacts, and
-- reaction / edited / deleted-for-everyone markers on messages.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE whatsapp_contacts ADD COLUMN archived INT NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN pinned_at BIGINT NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN mute_end_time BIGINT NULL;
ALTER TABLE whatsapp_messages ADD COLUMN reaction VARCHAR(64) NULL;
ALTER TABLE whatsapp_messages ADD COLUMN edited_at BIGINT NULL;
ALTER TABLE whatsapp_messages ADD COLUMN deleted_at BIGINT NULL;
