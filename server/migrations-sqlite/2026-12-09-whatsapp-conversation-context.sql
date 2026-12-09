-- WhatsApp conversation follow-up context, Phase B1 (2026-12-09):
-- SQLite port of migrations/2026-12-09-whatsapp-conversation-context.sql.
-- One durable row per (shop_id, phone): the last UNAMBIGUOUSLY
-- identified product for that contact, so follow-up questions
-- ("One pack price?", "2 packs price?", "1 pack kitne ka hai?") are
-- answered about THAT product instead of being re-matched as new
-- product inquiries. NO AI here: the recogniser is a closed-vocabulary
-- token check (see server/src/services/whatsappConversationContext.js).
-- - product_id / product_name: the identified product (name is a
--   snapshot for audit; pricing/stock always re-read the live row).
-- - last_inquiry_at / expires_at: EPOCH SECONDS (INTEGER), never
--   DATETIME strings — an epoch comparison cannot disagree about
--   timezones the way CURDATE() vs UTC does on MySQL. Expiry is a
--   sliding 30-minute inactivity window (CONTEXT_TTL_SECONDS).
-- - Context is established only after an unambiguous match, replaced
--   when a new product is identified, and deleted lazily when expired
--   or when the stored product no longer exists. It is isolated per
--   phone and never shared between customers.
-- Idempotent: re-running a duplicate-table/column error is ignored by
-- migrate.js (message match); tables/indexes use IF NOT EXISTS.
CREATE TABLE IF NOT EXISTS whatsapp_conversation_context (
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  product_id INTEGER NOT NULL,
  product_name VARCHAR(255) NOT NULL,
  last_inquiry_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("shop_id", "phone")
);
CREATE INDEX IF NOT EXISTS whatsapp_conversation_context_expires_idx ON whatsapp_conversation_context ("expires_at");
CREATE INDEX IF NOT EXISTS whatsapp_conversation_context_product_idx ON whatsapp_conversation_context ("product_id");
