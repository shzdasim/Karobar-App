-- WhatsApp conversation follow-up context, Phase B1 (2026-12-09):
-- deterministic engine store — one durable row per (shop_id, phone)
-- holding the last UNAMBIGUOUSLY identified product for that contact,
-- so follow-up questions ("One pack price?", "2 packs price?",
-- "1 pack kitne ka hai?") are answered about THAT product instead of
-- being re-matched as new product inquiries. NO AI here: the recogniser
-- is a closed-vocabulary token check (see
-- server/src/services/whatsappConversationContext.js).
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
-- Idempotent: re-running ignores duplicate table/column/key errors
-- (1050/1060/1061) in migrate.js.
CREATE TABLE IF NOT EXISTS whatsapp_conversation_context (
  shop_id INT NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  product_id INT NOT NULL,
  product_name VARCHAR(255) NOT NULL,
  last_inquiry_at INT NOT NULL,
  expires_at INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (shop_id, phone),
  KEY whatsapp_conversation_context_expires_idx (expires_at),
  KEY whatsapp_conversation_context_product_idx (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
