-- Distribution Module 3 (2026-12-27, Malik-approved design + decisions):
-- Gatepass / Supply + Schemes & Rates. Additive only. Stock deducts on
-- the distribution invoice; a gatepass never deducts stock again.
-- Scheme bonus units deduct stock at Rs 0 on the invoice; rest-bonus
-- updates only on invoice save and reverses exactly on cancel/return.

CREATE TABLE IF NOT EXISTS distribution_gatepasses (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      gatepass_number VARCHAR(40) NOT NULL,
      customer_id BIGINT UNSIGNED NOT NULL,
      town_id BIGINT UNSIGNED NULL,
      area_id BIGINT UNSIGNED NULL,
      salesman_id BIGINT UNSIGNED NULL,
      vehicle_no VARCHAR(50) NULL,
      driver_name VARCHAR(255) NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'booked',
      supply_date DATE NOT NULL,
      packed_at DATETIME NULL,
      issued_at DATETIME NULL,
      out_at DATETIME NULL,
      closed_at DATETIME NULL,
      cancelled_at DATETIME NULL,
      cartons INT NOT NULL DEFAULT 0,
      goods_value DECIMAL(15,2) NOT NULL DEFAULT 0,
      to_collect DECIMAL(15,2) NOT NULL DEFAULT 0,
      collected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      advance_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      short_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      transporter VARCHAR(255) NULL,
      builty_no VARCHAR(100) NULL,
      freight_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      freight_bearer VARCHAR(20) NOT NULL DEFAULT 'customer',
      freight_paid TINYINT(1) NOT NULL DEFAULT 0,
      freight_expense_id BIGINT UNSIGNED NULL,
      builty_document_id BIGINT UNSIGNED NULL,
      builty_document_name VARCHAR(255) NULL,
      notes TEXT NULL,
      cancel_reason VARCHAR(255) NULL,
      created_by BIGINT UNSIGNED NULL,
      closed_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_gatepass_number_unique (gatepass_number),
      KEY idx_dist_gatepass_status_date (status, supply_date),
      KEY idx_dist_gatepass_customer (customer_id, supply_date)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_gatepass_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      gatepass_id BIGINT UNSIGNED NOT NULL,
      invoice_id BIGINT UNSIGNED NOT NULL,
      invoice_item_id BIGINT UNSIGNED NULL,
      product_id BIGINT UNSIGNED NULL,
      product_name VARCHAR(255) NULL,
      batch_number VARCHAR(255) NULL,
      expiry DATE NULL,
      qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      bonus_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      packed_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      carton_no VARCHAR(50) NULL,
      packed TINYINT(1) NOT NULL DEFAULT 0,
      short_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      short_reason VARCHAR(255) NULL,
      delivered_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      returned_good_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      returned_damaged_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      backorder_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      unit_price DECIMAL(15,2) NOT NULL DEFAULT 0,
      line_value DECIMAL(15,2) NOT NULL DEFAULT 0,
      sale_return_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_gp_items_gatepass (gatepass_id),
      KEY idx_dist_gp_items_invoice_item (invoice_item_id),
      CONSTRAINT distribution_gatepass_items_gatepass_id_fk FOREIGN KEY (gatepass_id) REFERENCES distribution_gatepasses (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_gatepass_events (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      gatepass_id BIGINT UNSIGNED NOT NULL,
      event VARCHAR(40) NOT NULL,
      from_status VARCHAR(20) NULL,
      to_status VARCHAR(20) NULL,
      amount DECIMAL(15,2) NULL,
      note TEXT NULL,
      user_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_gp_events_gatepass (gatepass_id),
      CONSTRAINT distribution_gatepass_events_gatepass_id_fk FOREIGN KEY (gatepass_id) REFERENCES distribution_gatepasses (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_backorders (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      customer_id BIGINT UNSIGNED NOT NULL,
      gatepass_id BIGINT UNSIGNED NULL,
      gatepass_item_id BIGINT UNSIGNED NULL,
      invoice_id BIGINT UNSIGNED NULL,
      product_id BIGINT UNSIGNED NULL,
      product_name VARCHAR(255) NULL,
      qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      fulfilled_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT 'open',
      reason VARCHAR(255) NULL,
      created_by BIGINT UNSIGNED NULL,
      cancelled_by BIGINT UNSIGNED NULL,
      cancelled_at DATETIME NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_backorder_customer (customer_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_quarantine_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      gatepass_id BIGINT UNSIGNED NULL,
      gatepass_item_id BIGINT UNSIGNED NULL,
      product_id BIGINT UNSIGNED NULL,
      product_name VARCHAR(255) NULL,
      batch_number VARCHAR(255) NULL,
      expiry DATE NULL,
      qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      reason VARCHAR(255) NULL,
      status VARCHAR(24) NOT NULL DEFAULT 'quarantined',
      created_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_quarantine_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_scheme_declarations (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      scheme_number VARCHAR(40) NOT NULL,
      name VARCHAR(255) NOT NULL,
      company_id BIGINT UNSIGNED NULL,
      applies_scope VARCHAR(20) NOT NULL DEFAULT 'product',
      applies_id BIGINT UNSIGNED NULL,
      customer_type VARCHAR(100) NULL,
      customer_id BIGINT UNSIGNED NULL,
      kind VARCHAR(20) NOT NULL DEFAULT 'bonus',
      buy_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      get_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      percent DECIMAL(7,2) NOT NULL DEFAULT 0,
      rs_off DECIMAL(15,2) NOT NULL DEFAULT 0,
      special_rate DECIMAL(15,2) NOT NULL DEFAULT 0,
      valid_from DATE NULL,
      valid_to DATE NULL,
      approval_status VARCHAR(20) NOT NULL DEFAULT 'approved',
      combinable TINYINT(1) NOT NULL DEFAULT 0,
      rest_end_rule VARCHAR(24) NOT NULL DEFAULT 'carry_forward',
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      notes TEXT NULL,
      created_by BIGINT UNSIGNED NULL,
      approved_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_scheme_number_unique (scheme_number),
      KEY idx_dist_scheme_active (is_active, approval_status, kind)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_rest_bonus_balances (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      customer_id BIGINT UNSIGNED NOT NULL,
      product_id BIGINT UNSIGNED NOT NULL,
      scheme_id BIGINT UNSIGNED NOT NULL,
      progress_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      owed_units DECIMAL(15,3) NOT NULL DEFAULT 0,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_rest_bonus_unique (customer_id, product_id, scheme_id),
      KEY idx_dist_rest_customer (customer_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_scheme_applications (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      invoice_id BIGINT UNSIGNED NOT NULL,
      invoice_item_id BIGINT UNSIGNED NULL,
      customer_id BIGINT UNSIGNED NULL,
      product_id BIGINT UNSIGNED NULL,
      scheme_id BIGINT UNSIGNED NULL,
      kind VARCHAR(20) NOT NULL,
      rate_source VARCHAR(20) NOT NULL DEFAULT 'default',
      paid_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      bonus_units DECIMAL(15,3) NOT NULL DEFAULT 0,
      bonus_clawed DECIMAL(15,3) NOT NULL DEFAULT 0,
      discount_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      bonus_value DECIMAL(15,2) NOT NULL DEFAULT 0,
      rest_before DECIMAL(15,3) NOT NULL DEFAULT 0,
      rest_after DECIMAL(15,3) NOT NULL DEFAULT 0,
      last_progress DECIMAL(15,3) NOT NULL DEFAULT 0,
      returned_qty DECIMAL(15,3) NOT NULL DEFAULT 0,
      status VARCHAR(24) NOT NULL DEFAULT 'applied',
      manual_override TINYINT(1) NOT NULL DEFAULT 0,
      created_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_scheme_app_invoice (invoice_id),
      KEY idx_dist_scheme_app_scheme (scheme_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_scheme_audit (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      invoice_id BIGINT UNSIGNED NULL,
      customer_id BIGINT UNSIGNED NULL,
      product_id BIGINT UNSIGNED NULL,
      scheme_id BIGINT UNSIGNED NULL,
      event VARCHAR(40) NOT NULL,
      detail TEXT NULL,
      user_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_scheme_audit_invoice (invoice_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_late_discounts (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      document_number VARCHAR(40) NOT NULL,
      customer_id BIGINT UNSIGNED NOT NULL,
      company_id BIGINT UNSIGNED NULL,
      scheme_id BIGINT UNSIGNED NULL,
      discount_date DATE NOT NULL,
      kind VARCHAR(20) NOT NULL DEFAULT 'percent',
      percent DECIMAL(7,2) NOT NULL DEFAULT 0,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      bonus_units DECIMAL(15,3) NOT NULL DEFAULT 0,
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      payment_id BIGINT UNSIGNED NULL,
      claim_id BIGINT UNSIGNED NULL,
      notes TEXT NULL,
      created_by BIGINT UNSIGNED NULL,
      approved_by BIGINT UNSIGNED NULL,
      posted_at DATETIME NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_late_discount_number_unique (document_number),
      KEY idx_dist_late_customer (customer_id, status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_late_discount_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      late_discount_id BIGINT UNSIGNED NOT NULL,
      invoice_id BIGINT UNSIGNED NULL,
      product_id BIGINT UNSIGNED NULL,
      base_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      bonus_units DECIMAL(15,3) NOT NULL DEFAULT 0,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_late_items_doc (late_discount_id),
      CONSTRAINT distribution_late_discount_items_late_discount_id_fk FOREIGN KEY (late_discount_id) REFERENCES distribution_late_discounts (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE settings ADD COLUMN `distribution_gatepass_enabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_gatepass_cartons_mode` VARCHAR(16) NOT NULL DEFAULT 'warn';
ALTER TABLE settings ADD COLUMN `distribution_gatepass_freight_mode` VARCHAR(16) NOT NULL DEFAULT 'warn';
ALTER TABLE settings ADD COLUMN `distribution_gatepass_number_prefix` VARCHAR(16) NOT NULL DEFAULT 'GP';
ALTER TABLE settings ADD COLUMN `distribution_gatepass_number_next` INT NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_gatepass_print_a4_copies` INT NOT NULL DEFAULT 2;
ALTER TABLE settings ADD COLUMN `distribution_gatepass_print_thermal_copies` INT NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_schemes_enabled` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_scheme_auto_apply` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_scheme_approval_required` TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_scheme_manual_override_permission` VARCHAR(100) NOT NULL DEFAULT 'schemes.manual-override';
ALTER TABLE settings ADD COLUMN `distribution_scheme_rest_end_rule` VARCHAR(24) NOT NULL DEFAULT 'carry_forward';
ALTER TABLE settings ADD COLUMN `distribution_late_discount_approval_required` TINYINT(1) NOT NULL DEFAULT 1;
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('gatepass.view', 'sanctum'), ('gatepass.create', 'sanctum'), ('gatepass.pack', 'sanctum'), ('gatepass.issue', 'sanctum'), ('gatepass.close', 'sanctum'), ('gatepass.collect', 'sanctum'), ('gatepass.cancel', 'sanctum'), ('schemes.view', 'sanctum'), ('schemes.declare', 'sanctum'), ('schemes.approve', 'sanctum'), ('schemes.manual-override', 'sanctum'), ('rates.declare', 'sanctum'), ('late_discount.view', 'sanctum'), ('late_discount.create', 'sanctum'), ('late_discount.approve', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('gatepass.view', 'gatepass.create', 'gatepass.pack', 'gatepass.issue', 'gatepass.close', 'gatepass.collect', 'gatepass.cancel', 'schemes.view', 'schemes.declare', 'schemes.approve', 'schemes.manual-override', 'rates.declare', 'late_discount.view', 'late_discount.create', 'late_discount.approve');
