-- Shop PC live 24/7 (Malik 2026-12-19, instead of Oracle cloud):
-- Electron auto-start + prevent-sleep toggles and the WhatsApp
-- new-order alert to Malik. Idempotent: duplicate-column errors are
-- ignored by migrate.js.
ALTER TABLE customer_app_settings ADD COLUMN keep_shop_pc_on_24_7 TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE customer_app_settings ADD COLUMN order_alert_whatsapp_enabled TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE customer_app_settings ADD COLUMN order_alert_whatsapp_phone VARCHAR(32) NULL;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_sent_at DATETIME NULL;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_claimed_at DATETIME NULL;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_last_attempt_at DATETIME NULL;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE order_requests ADD COLUMN whatsapp_alert_error VARCHAR(500) NULL;
