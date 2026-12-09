-- WhatsApp product-inquiry automation, Phase A corrective pass 2
-- (2026-12-09): persistent customer reply rate limit + per-phone
-- dispatch lock. DDL only. NO AI here.
-- - whatsapp_automation_rate_attempts: one row per automated reply
--   ATTEMPT (reserved at the dispatch gate, before send). The engine
--   allows at most 10 attempts per phone per rolling hour; older rows
--   are deleted by the reserve itself (rate-limit bookkeeping, not
--   business data). DB-persisted, so it survives restarts.
-- - whatsapp_automation_dispatch_lock: one row per phone while an
--   automated reply is being dispatched. Acquired atomically
--   (INSERT IGNORE, affectedRows === 1 wins) immediately before send
--   and released after send settles; stale locks (> 120 s) are deleted
--   first. A job that cannot acquire the lock never sends — it gets
--   exactly one bounded retry (see whatsappAutomationLimits.js).
-- Idempotent: re-running ignores duplicate table/key errors (1050/1060/
-- 1061) in migrate.js. SQLite port:
-- server/migrations-sqlite/2026-12-09-whatsapp-automation-pass2.sql.
CREATE TABLE IF NOT EXISTS whatsapp_automation_rate_attempts (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id INT NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  attempted_at DATETIME NOT NULL,
  queue_job_id INT NULL,
  provider_message_id VARCHAR(128) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY whatsapp_automation_rate_attempts_phone_at_idx (phone, attempted_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS whatsapp_automation_dispatch_lock (
  phone VARCHAR(32) NOT NULL PRIMARY KEY,
  token VARCHAR(64) NOT NULL,
  acquired_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
