-- Distribution Module 4 (2026-12-27, Malik-approved design + decisions):
-- Period Close/Lock + Principal Excel Pack + Urdu print data.
-- Additive only. Close posts nothing (snapshot + lock); lock policy
-- Off by default; unlock = manager PIN + reason, audited. Excel pack
-- recovery sheet off by default, auto-send OFF (reminder only).

CREATE TABLE IF NOT EXISTS distribution_periods (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      period VARCHAR(7) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'open',
      closed_by BIGINT UNSIGNED NULL,
      closed_at DATETIME NULL,
      reopened_by BIGINT UNSIGNED NULL,
      reopened_at DATETIME NULL,
      unlock_authorized_by BIGINT UNSIGNED NULL,
      unlock_reason TEXT NULL,
      close_count INT NOT NULL DEFAULT 0,
      unlock_count INT NOT NULL DEFAULT 0,
      receivable_total DECIMAL(15,2) NOT NULL DEFAULT 0,
      payable_total DECIMAL(15,2) NOT NULL DEFAULT 0,
      stock_value_total DECIMAL(15,2) NOT NULL DEFAULT 0,
      cash_bank_total DECIMAL(15,2) NOT NULL DEFAULT 0,
      claims_waiting_total DECIMAL(15,2) NOT NULL DEFAULT 0,
      opening_snapshot TEXT NULL,
      backup_ref VARCHAR(255) NULL,
      notes TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_period_unique (period),
      KEY idx_dist_period_status (status, period)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_period_events (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      period VARCHAR(7) NOT NULL,
      event VARCHAR(40) NOT NULL,
      user_id BIGINT UNSIGNED NULL,
      authorizer_id BIGINT UNSIGNED NULL,
      reason TEXT NULL,
      before_snapshot TEXT NULL,
      after_snapshot TEXT NULL,
      detail TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_period_events_period (period, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_year_closes (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      year INT NOT NULL,
      closed_by BIGINT UNSIGNED NULL,
      closed_at DATETIME NULL,
      opening_snapshot TEXT NULL,
      notes TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_year_close_unique (year)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_excel_pack_logs (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      company_id BIGINT UNSIGNED NULL,
      company_name VARCHAR(255) NULL,
      period_from DATE NULL,
      period_to DATE NULL,
      sheets VARCHAR(255) NULL,
      channel VARCHAR(20) NOT NULL DEFAULT 'download',
      recipient VARCHAR(255) NULL,
      totals TEXT NULL,
      generated_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_excel_pack_company (company_id, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE settings ADD COLUMN `distribution_period_lock_policy` VARCHAR(16) NOT NULL DEFAULT 'off';
ALTER TABLE settings ADD COLUMN `distribution_period_stock_count_required` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_period_close_reminder` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_period_backup_max_age_days` INT NOT NULL DEFAULT 7;
ALTER TABLE settings ADD COLUMN `distribution_excel_reminder_enabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_excel_auto_send_enabled` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_excel_recovery_sheet_default` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_print_language` VARCHAR(16) NOT NULL DEFAULT 'english';
ALTER TABLE settings ADD COLUMN `distribution_urdu_font_size` INT NOT NULL DEFAULT 100;
ALTER TABLE settings ADD COLUMN `distribution_print_previous_balance` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE customers ADD COLUMN `urdu_name` VARCHAR(255) NULL;
ALTER TABLE customers ADD COLUMN `urdu_address` TEXT NULL;
ALTER TABLE customers ADD COLUMN `print_language` VARCHAR(16) NULL;
ALTER TABLE distribution_companies ADD COLUMN `email` VARCHAR(255) NULL;
ALTER TABLE distribution_companies ADD COLUMN `whatsapp` VARCHAR(60) NULL;
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('period.view', 'sanctum'), ('period.close', 'sanctum'), ('period.unlock', 'sanctum'), ('excel_pack.view', 'sanctum'), ('excel_pack.generate', 'sanctum'), ('excel_pack.share', 'sanctum'), ('urdu_print.view', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('period.view', 'period.close', 'period.unlock', 'excel_pack.view', 'excel_pack.generate', 'excel_pack.share', 'urdu_print.view');
