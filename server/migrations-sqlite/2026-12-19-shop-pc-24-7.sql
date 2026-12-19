-- Shop PC live 24/7 (Malik 2026-12-19): SQLite twin of
-- migrations/2026-12-19-shop-pc-24-7.sql. Idempotent.
ALTER TABLE customer_app_settings ADD COLUMN keep_shop_pc_on_24_7 INTEGER NOT NULL DEFAULT 1;
ALTER TABLE customer_app_settings ADD COLUMN order_alert_whatsapp_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE customer_app_settings ADD COLUMN order_alert_whatsapp_phone VARCHAR(32) NULL;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_sent_at TEXT NULL;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_claimed_at TEXT NULL;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_last_attempt_at TEXT NULL;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_error VARCHAR(500) NULL;
