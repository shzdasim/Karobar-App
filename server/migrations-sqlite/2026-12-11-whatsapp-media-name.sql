-- WhatsApp media filename (2026-12-11): the sender's original document
-- filename (price lists, invoices) so the thread can show it on the
-- download card and /media/:id can serve it with a real filename.
-- Idempotent: re-running a duplicate-column error is ignored by migrate.js
-- (message match).
ALTER TABLE whatsapp_messages ADD COLUMN media_name VARCHAR(255) NULL;
