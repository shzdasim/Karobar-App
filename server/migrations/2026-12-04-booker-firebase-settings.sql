-- Stage 2 Firebase (per-shop mailbox): metadata for the Firebase project a
-- shop configures on the Bookers page. Single row (id = 1).
--
-- The service-account JSON itself is NEVER stored here: it lives as a file
-- on the shop PC (server/src/storage/booker-firebase-service-account.json,
-- 0600, gitignored). This table holds only metadata the desk may display:
-- project_id, client_email, and the PUBLIC Firebase web config (apiKey etc.
-- are client identifiers, safe to embed in the pairing QR). last_test_*
-- records the most recent Test connection result.
CREATE TABLE IF NOT EXISTS booker_firebase_settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  project_id VARCHAR(255) NOT NULL,
  client_email VARCHAR(255) NOT NULL,
  web_config TEXT NULL,
  last_tested_at DATETIME NULL,
  last_test_ok TINYINT(1) NULL,
  last_test_error TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);
