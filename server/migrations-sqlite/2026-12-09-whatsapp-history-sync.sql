-- WhatsApp history sync (2026-12-09): link-time sync of the phone's chats
-- and messages (Baileys `messaging-history.set`, like WhatsApp Web).
-- - whatsapp_contacts.unread_count: per-chat unread from the sync payload
--   (chat.unreadCount); live inbound inserts increment it by 1; opening a
--   thread zeroes it via POST /api/whatsapp/conversations/:phone/read.
-- - whatsapp_messages.source: 'live' (default, every row written before
--   this migration) or 'history' (rows from a history-sync batch). The
--   fresh-message fetches filter source='live', so synced rows can never
--   toast or desktop-notify — while the badge total still counts all
--   inbound, so synced unread correctly raises the badge.
-- Idempotent: re-running a duplicate-column error is ignored by migrate.js
-- (message match).
ALTER TABLE whatsapp_contacts ADD COLUMN unread_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_messages ADD COLUMN source VARCHAR(16) NOT NULL DEFAULT 'live';
