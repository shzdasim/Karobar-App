-- Phase 3 Operations schema fragment (Karobar-App Node.js backend).
-- Idempotent: CREATE TABLE IF NOT EXISTS throughout. Apply with:
--   mysql -uroot --socket=/var/run/mysqld/mysqld.sock karobar < server/schema-p3-ops.sql
-- Column-for-column port of the Laravel migrations:
--   2026_10_23_000006_create_cash_drawer_tables
--   2026_10_25_000001_create_stocktake_sessions_table
--   2026_10_25_000002_create_stocktake_items_table
--   2026_10_25_000004_create_stock_disposals_tables
--   2026_10_24_153900_create_barcode_templates_table (incl. its 7 seeded presets)
--   2026_10_23_000003_create_document_histories_and_invoice_reversals (document_histories only)
--   2026_01_29_061647_create_backup_logs_table (+ 2026_10_24_071429 offsite fields)
--   2026_10_24_071423_create_backup_schedules_table (+ 2026_10_24_090929 custom_backup_path)
--
-- NOTES / deliberate deviations from Laravel:
-- * Laravel's backup table is `backup_logs` (not `backups`); this file creates
--   `backup_logs` + `backup_schedules` under those real names.
-- * No FOREIGN KEY on stock_disposals.expense_id: the `expenses` table does not
--   exist in the Node MySQL DB yet (Phase 3 accounting is a separate module).
--   All other FKs point at tables that exist here.

-- ---------- Cash drawer ----------
CREATE TABLE IF NOT EXISTS cash_drawer_sessions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  opened_at DATETIME NOT NULL,
  closed_at DATETIME NULL,
  status ENUM('open','closed') NOT NULL DEFAULT 'open',
  opening_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
  closing_balance_expected DECIMAL(15,2) NOT NULL DEFAULT 0,
  closing_balance_actual DECIMAL(15,2) NULL,
  difference DECIMAL(15,2) NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_cash_drawer_sessions_user_id (user_id),
  KEY idx_cash_drawer_sessions_opened_at (opened_at),
  KEY idx_cash_drawer_sessions_closed_at (closed_at),
  KEY idx_cash_drawer_sessions_status (status),
  CONSTRAINT fk_cash_drawer_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cash_drawer_transactions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  session_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NULL,
  type VARCHAR(50) NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  reference_type VARCHAR(100) NULL,
  reference_id BIGINT UNSIGNED NULL,
  notes VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_cash_drawer_txns_session_id (session_id),
  KEY idx_cash_drawer_txns_user_id (user_id),
  KEY idx_cash_drawer_txns_type (type),
  KEY idx_cash_drawer_txns_reference_id (reference_id),
  KEY idx_cash_drawer_txns_session_type (session_id, type),
  CONSTRAINT fk_cash_drawer_txns_session FOREIGN KEY (session_id) REFERENCES cash_drawer_sessions (id) ON DELETE CASCADE,
  CONSTRAINT fk_cash_drawer_txns_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Stocktake ----------
CREATE TABLE IF NOT EXISTS stocktake_sessions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  reference_no VARCHAR(255) NOT NULL,
  session_type ENUM('full','cycle') NOT NULL DEFAULT 'full',
  is_blind TINYINT(1) NOT NULL DEFAULT 1,
  status ENUM('draft','in_progress','pending_review','finalized','cancelled') NOT NULL DEFAULT 'draft',
  scope_type VARCHAR(255) NULL,
  scope_id BIGINT UNSIGNED NULL,
  notes TEXT NULL,
  user_id BIGINT UNSIGNED NULL,
  stock_adjustment_id BIGINT UNSIGNED NULL,
  started_at TIMESTAMP NULL,
  completed_at TIMESTAMP NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_stocktake_sessions_reference_no (reference_no),
  KEY idx_stocktake_sessions_status (status),
  KEY idx_stocktake_sessions_user_id (user_id),
  KEY idx_stocktake_sessions_stock_adjustment_id (stock_adjustment_id),
  KEY idx_stocktake_sessions_scope (scope_type, scope_id),
  CONSTRAINT fk_stocktake_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_stocktake_sessions_adj FOREIGN KEY (stock_adjustment_id) REFERENCES stock_adjustments (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stocktake_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  stocktake_session_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  batch_number VARCHAR(255) NULL,
  expiry_date DATE NULL,
  system_qty DECIMAL(18,3) NOT NULL DEFAULT 0,
  counted_qty DECIMAL(18,3) NULL,
  variance_qty DECIMAL(18,3) NOT NULL DEFAULT 0,
  variance_value DECIMAL(18,2) NOT NULL DEFAULT 0,
  unit_purchase_price DECIMAL(18,4) NOT NULL DEFAULT 0,
  status ENUM('pending','counted') NOT NULL DEFAULT 'pending',
  discrepancy_reason TEXT NULL,
  counted_by BIGINT UNSIGNED NULL,
  counted_at TIMESTAMP NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_stocktake_items_session_id (stocktake_session_id),
  KEY idx_stocktake_items_product_batch (product_id, batch_number),
  KEY idx_stocktake_items_product_id (product_id),
  KEY idx_stocktake_items_counted_by (counted_by),
  CONSTRAINT fk_stocktake_items_session FOREIGN KEY (stocktake_session_id) REFERENCES stocktake_sessions (id) ON DELETE CASCADE,
  CONSTRAINT fk_stocktake_items_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT,
  CONSTRAINT fk_stocktake_items_counter FOREIGN KEY (counted_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Stock disposals ----------
CREATE TABLE IF NOT EXISTS stock_disposals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  disposal_number VARCHAR(50) NOT NULL,
  disposal_date DATE NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'quarantined',
  cause VARCHAR(50) NOT NULL,
  disposal_method VARCHAR(50) NOT NULL DEFAULT 'quarantine_holding',
  reference_no VARCHAR(100) NULL,
  witness_name VARCHAR(191) NULL,
  witness_designation VARCHAR(191) NULL,
  notes TEXT NULL,
  total_qty DECIMAL(12,2) NOT NULL DEFAULT 0,
  total_cost_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_retail_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  has_narcotics TINYINT(1) NOT NULL DEFAULT 0,
  record_expense TINYINT(1) NOT NULL DEFAULT 1,
  stock_adjustment_id BIGINT UNSIGNED NULL,
  expense_id BIGINT UNSIGNED NULL,
  created_by BIGINT UNSIGNED NULL,
  disposed_by BIGINT UNSIGNED NULL,
  disposed_at TIMESTAMP NULL,
  restored_by BIGINT UNSIGNED NULL,
  restored_at TIMESTAMP NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_stock_disposals_number (disposal_number),
  KEY idx_stock_disposals_number (disposal_number),
  KEY idx_stock_disposals_date (disposal_date),
  KEY idx_stock_disposals_status (status),
  KEY idx_stock_disposals_cause (cause),
  KEY idx_stock_disposals_created_by (created_by),
  KEY idx_stock_disposals_stock_adjustment_id (stock_adjustment_id),
  CONSTRAINT fk_stock_disposals_adj FOREIGN KEY (stock_adjustment_id) REFERENCES stock_adjustments (id) ON DELETE SET NULL,
  CONSTRAINT fk_stock_disposals_creator FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_stock_disposals_disposer FOREIGN KEY (disposed_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_stock_disposals_restorer FOREIGN KEY (restored_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stock_disposal_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  stock_disposal_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  batch_id BIGINT UNSIGNED NULL,
  batch_number VARCHAR(191) NULL,
  expiry_date DATE NULL,
  pack_size INT UNSIGNED NOT NULL DEFAULT 1,
  previous_qty DECIMAL(12,2) NOT NULL DEFAULT 0,
  dispose_qty DECIMAL(12,2) NOT NULL DEFAULT 0,
  remaining_qty DECIMAL(12,2) NOT NULL DEFAULT 0,
  unit_purchase_price DECIMAL(15,2) NOT NULL DEFAULT 0,
  unit_sale_price DECIMAL(15,2) NOT NULL DEFAULT 0,
  cost_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  retail_value DECIMAL(15,2) NOT NULL DEFAULT 0,
  item_note VARCHAR(500) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_stock_disposal_items_disposal_id (stock_disposal_id),
  KEY idx_stock_disposal_items_product_id (product_id),
  KEY idx_stock_disposal_items_batch_id (batch_id),
  CONSTRAINT fk_stock_disposal_items_disposal FOREIGN KEY (stock_disposal_id) REFERENCES stock_disposals (id) ON DELETE CASCADE,
  CONSTRAINT fk_stock_disposal_items_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT fk_stock_disposal_items_batch FOREIGN KEY (batch_id) REFERENCES batches (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Backups (Laravel table names: backup_logs / backup_schedules) ----------
CREATE TABLE IF NOT EXISTS backup_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  filename VARCHAR(255) NOT NULL,
  type VARCHAR(255) NOT NULL COMMENT 'full, database, settings',
  size BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'file size in bytes',
  path VARCHAR(255) NOT NULL COMMENT 'relative path to backup file',
  metadata JSON NULL,
  created_by VARCHAR(255) NULL,
  is_automated TINYINT(1) NOT NULL DEFAULT 0,
  storage_destination VARCHAR(30) NOT NULL DEFAULT 'local',
  remote_path VARCHAR(255) NULL,
  remote_file_id VARCHAR(255) NULL,
  remote_status ENUM('pending','success','failed','skipped') NOT NULL DEFAULT 'skipped',
  remote_error TEXT NULL,
  status ENUM('pending','completed','failed','restored') NOT NULL DEFAULT 'pending',
  error_message TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_backup_logs_filename (filename),
  KEY idx_backup_logs_status_created (status, created_at),
  KEY idx_backup_logs_type_created (type, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS backup_schedules (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  is_automated TINYINT(1) NOT NULL DEFAULT 0,
  frequency VARCHAR(20) NOT NULL DEFAULT 'daily',
  time_of_day VARCHAR(10) NOT NULL DEFAULT '02:00',
  day_of_week TINYINT UNSIGNED NULL DEFAULT 0,
  day_of_month TINYINT UNSIGNED NULL DEFAULT 1,
  backup_type VARCHAR(20) NOT NULL DEFAULT 'full',
  retention_days INT UNSIGNED NOT NULL DEFAULT 30,
  max_backups_keep INT UNSIGNED NOT NULL DEFAULT 10,
  custom_backup_path VARCHAR(500) NULL,
  storage_destination VARCHAR(30) NOT NULL DEFAULT 'local',
  destination_config JSON NULL,
  notify_on_failure TINYINT(1) NOT NULL DEFAULT 1,
  notification_email VARCHAR(255) NULL,
  last_run_at TIMESTAMP NULL,
  last_run_status VARCHAR(20) NOT NULL DEFAULT 'none',
  last_error_message TEXT NULL,
  next_run_at DATETIME NULL,
  offsite_path VARCHAR(500) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Barcode templates (with Laravel's 7 seeded presets, inserted only when empty) ----------
CREATE TABLE IF NOT EXISTS barcode_templates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  name VARCHAR(255) NOT NULL,
  paper_type VARCHAR(255) NOT NULL DEFAULT 'roll',
  width_mm DECIMAL(6,2) NOT NULL,
  height_mm DECIMAL(6,2) NOT NULL,
  orientation VARCHAR(255) NOT NULL DEFAULT 'landscape',
  `columns` INT UNSIGNED NOT NULL DEFAULT 1,
  `rows` INT UNSIGNED NOT NULL DEFAULT 1,
  gap_x_mm DECIMAL(6,2) NOT NULL DEFAULT 0,
  gap_y_mm DECIMAL(6,2) NOT NULL DEFAULT 0,
  margin_top_mm DECIMAL(6,2) NOT NULL DEFAULT 0,
  margin_left_mm DECIMAL(6,2) NOT NULL DEFAULT 0,
  margin_right_mm DECIMAL(6,2) NOT NULL DEFAULT 0,
  margin_bottom_mm DECIMAL(6,2) NOT NULL DEFAULT 0,
  layout_options JSON NULL,
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_barcode_templates_is_default (is_default)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT INTO barcode_templates
  (name, paper_type, width_mm, height_mm, orientation, `columns`, `rows`, gap_x_mm, gap_y_mm,
   margin_top_mm, margin_left_mm, margin_right_mm, margin_bottom_mm, layout_options, is_default)
SELECT * FROM (
  SELECT 'Thermal Roll 50x25mm (Standard Retail)' AS name, 'roll' AS paper_type, 50.00 AS width_mm, 25.00 AS height_mm, 'landscape' AS orientation, 1 AS `columns`, 1 AS `rows`, 0 AS gap_x_mm, 3.00 AS gap_y_mm, 1.00 AS margin_top_mm, 1.00 AS margin_left_mm, 1.00 AS margin_right_mm, 1.00 AS margin_bottom_mm, '{"show_store_name":true,"show_product_name":true,"show_product_code":false,"show_barcode":true,"show_barcode_text":true,"show_price":true,"price_type":"retail","show_batch":true,"show_expiry":true,"expiry_format":"MM/YY","barcode_height":28,"font_scale":10}' AS layout_options, 1 AS is_default
  UNION ALL SELECT 'Thermal Roll 38x25mm (Pharmacy Compact)', 'roll', 38.00, 25.00, 'landscape', 1, 1, 0, 3.00, 1.00, 1.00, 1.00, 1.00, '{"show_store_name":false,"show_product_name":true,"show_product_code":false,"show_barcode":true,"show_barcode_text":true,"show_price":true,"price_type":"retail","show_batch":true,"show_expiry":true,"expiry_format":"MM/YY","barcode_height":24,"font_scale":9}', 0
  UNION ALL SELECT 'Thermal Roll 40x30mm (Detailed with Batch/Expiry)', 'roll', 40.00, 30.00, 'landscape', 1, 1, 0, 3.00, 1.50, 1.50, 1.50, 1.50, '{"show_store_name":true,"show_product_name":true,"show_product_code":false,"show_barcode":true,"show_barcode_text":true,"show_price":true,"price_type":"retail","show_batch":true,"show_expiry":true,"expiry_format":"MM/YY","barcode_height":30,"font_scale":10}', 0
  UNION ALL SELECT 'Thermal Roll 2-Up (2 across, 38x25mm each)', 'roll', 38.00, 25.00, 'landscape', 2, 1, 2.00, 3.00, 1.00, 1.00, 1.00, 1.00, '{"show_store_name":false,"show_product_name":true,"show_product_code":false,"show_barcode":true,"show_barcode_text":true,"show_price":true,"price_type":"retail","show_batch":true,"show_expiry":true,"expiry_format":"MM/YY","barcode_height":24,"font_scale":9}', 0
  UNION ALL SELECT 'Avery 5160 / 8160 Sheet (30 labels/page, 3x10)', 'sheet', 66.70, 25.40, 'portrait', 3, 10, 3.10, 0, 12.70, 4.80, 4.80, 12.70, '{"show_store_name":true,"show_product_name":true,"show_product_code":false,"show_barcode":true,"show_barcode_text":true,"show_price":true,"price_type":"retail","show_batch":true,"show_expiry":true,"expiry_format":"MM/YY","barcode_height":26,"font_scale":10}', 0
  UNION ALL SELECT 'Standard A4 Sheet 24-Up (3x8, 70x37mm)', 'sheet', 70.00, 37.00, 'portrait', 3, 8, 0, 0, 0, 0, 0, 0, '{"show_store_name":true,"show_product_name":true,"show_product_code":false,"show_barcode":true,"show_barcode_text":true,"show_price":true,"price_type":"retail","show_batch":true,"show_expiry":true,"expiry_format":"MM/YY","barcode_height":34,"font_scale":11}', 0
  UNION ALL SELECT 'Standard A4 Sheet 40-Up (4x10, 48.5x25.4mm)', 'sheet', 48.50, 25.40, 'portrait', 4, 10, 0, 0, 0, 0, 0, 0, '{"show_store_name":false,"show_product_name":true,"show_product_code":false,"show_barcode":true,"show_barcode_text":true,"show_price":true,"price_type":"retail","show_batch":true,"show_expiry":true,"expiry_format":"MM/YY","barcode_height":24,"font_scale":9}', 0
) AS presets
WHERE NOT EXISTS (SELECT 1 FROM barcode_templates);

-- ---------- Document histories (audit trail) ----------
CREATE TABLE IF NOT EXISTS document_histories (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NULL,
  entity_type VARCHAR(120) NOT NULL,
  entity_id BIGINT UNSIGNED NOT NULL,
  action VARCHAR(30) NOT NULL,
  reason TEXT NULL,
  before_payload JSON NULL,
  after_payload JSON NULL,
  diff JSON NULL,
  terminal_id BIGINT UNSIGNED NULL,
  summary TEXT NULL,
  prev_hash VARCHAR(80) NULL,
  entry_hash VARCHAR(80) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_document_histories_entity (entity_type, entity_id),
  KEY idx_document_histories_user_id (user_id),
  KEY idx_document_histories_action (action),
  CONSTRAINT fk_document_histories_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
