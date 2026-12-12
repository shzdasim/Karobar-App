-- WhatsApp unread badge fix (2026-12-12): per-chat read watermark.
-- Opening a thread stamps last_read_at (unix seconds) +
-- last_read_message_id (newest inbound row id at read time) so a later
-- phone-side chat-state / history-sync carrying the phone's stale unread
-- count can never resurrect a badge the user already cleared, and a
-- late-delivered inbound older than the watermark never re-increments.
-- Idempotent: duplicate-column errors are ignored by migrate.js.
ALTER TABLE whatsapp_contacts ADD COLUMN last_read_at INTEGER NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN last_read_message_id INTEGER NULL;
