-- Distribution Module 5 (2026-12-27, Malik-approved design): licence
-- packaging + 30-day start-empty trial (customer's own data only,
-- never ship sample data) + setup wizard/help state.
-- Additive settings columns only. No seed/sample rows. No price is
-- stored or hardcoded; WhatsApp request number/message start blank.
ALTER TABLE settings ADD COLUMN `distribution_trial_started_at` TEXT NULL;
ALTER TABLE settings ADD COLUMN `distribution_trial_ends_at` TEXT NULL;
ALTER TABLE settings ADD COLUMN `distribution_trial_used` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_setup_state` TEXT NULL;
ALTER TABLE settings ADD COLUMN `distribution_request_whatsapp_number` VARCHAR(60) NULL;
ALTER TABLE settings ADD COLUMN `distribution_request_whatsapp_message` TEXT NULL;
ALTER TABLE settings ADD COLUMN `distribution_help_language` VARCHAR(16) NOT NULL DEFAULT 'english';
