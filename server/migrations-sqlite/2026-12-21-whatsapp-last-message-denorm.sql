-- WhatsApp last-message denormalization (Perf Batch 4, audit M10,
-- 2026-12-21): GET /conversations ran 8 correlated subqueries (last
-- body/type/direction/status/timestamp/id + message/inbound counts)
-- plus an EXISTS for EVERY contact before LIMIT 500. The same values
-- now live on the contact row, recomputed for the one affected contact
-- after every message mutation (see services/whatsappLastMessage.js).
-- Semantics identical to the old query: "last" = newest non-reaction
-- row by (message_timestamp, id); message_count excludes reactions,
-- inbound_count includes them; has_messages = any row (reaction-only
-- chats still list). Backfill below is the old query run once.
-- Idempotent: duplicate-column errors are ignored by migrate.js; the
-- backfill is a pure recompute, safe to re-run.
ALTER TABLE whatsapp_contacts ADD COLUMN last_body TEXT NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN last_message_type VARCHAR(32) NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN last_direction VARCHAR(16) NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN last_status VARCHAR(32) NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN last_message_timestamp INTEGER NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN last_message_id INTEGER NULL;
ALTER TABLE whatsapp_contacts ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN inbound_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE whatsapp_contacts ADD COLUMN has_messages INTEGER NOT NULL DEFAULT 0;
UPDATE whatsapp_contacts SET
  last_body = (SELECT m.body FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1),
  last_message_type = (SELECT m.message_type FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1),
  last_direction = (SELECT m.direction FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1),
  last_status = (SELECT m.status FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1),
  last_message_timestamp = (SELECT m.message_timestamp FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1),
  last_message_id = (SELECT m.id FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction' ORDER BY m.message_timestamp DESC, m.id DESC LIMIT 1),
  message_count = (SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.message_type <> 'reaction'),
  inbound_count = (SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone AND m.direction = 'inbound'),
  has_messages = CASE WHEN EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.phone = whatsapp_contacts.phone) THEN 1 ELSE 0 END;
