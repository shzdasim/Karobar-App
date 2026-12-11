-- WhatsApp sync completeness (2026-12-11, Lane B): app-state chat flags
-- (archived / pinned / muted, synced from the phone) on contacts, and
-- reaction / edited / deleted-for-everyone markers on messages.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE whatsapp_contacts ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN pinned_at INTEGER NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN mute_end_time INTEGER NULL;
ALTER TABLE whatsapp_messages ADD COLUMN reaction VARCHAR(64) NULL;
ALTER TABLE whatsapp_messages ADD COLUMN edited_at INTEGER NULL;
ALTER TABLE whatsapp_messages ADD COLUMN deleted_at INTEGER NULL;
