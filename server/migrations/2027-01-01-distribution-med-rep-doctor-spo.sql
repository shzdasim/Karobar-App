-- Med Rep / Doctor / SPO (Missing-features Module 3, 2027-01-01).
-- Masters/links/visits/sample placeholders/SPO orders post no money and
-- move no stock; stock+money move once on SPO conversion to a sale
-- invoice. Samples stay pending_link (no stock) until Module 12.
-- Runtime ensure in services/distributionMedRep.js is the backstop.
CREATE TABLE IF NOT EXISTS distribution_med_reps (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
      phone VARCHAR(60) NULL, company_id BIGINT UNSIGNED NULL, territory VARCHAR(255) NULL,
      zone_id BIGINT UNSIGNED NULL, block_id BIGINT UNSIGNED NULL, town_id BIGINT UNSIGNED NULL,
      commission_percent DECIMAL(5,2) NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1, notes TEXT NULL, created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT dist_medrep_company_fk FOREIGN KEY (company_id) REFERENCES distribution_companies (id) ON DELETE SET NULL,
      CONSTRAINT dist_medrep_zone_fk FOREIGN KEY (zone_id) REFERENCES distribution_zones (id) ON DELETE SET NULL,
      CONSTRAINT dist_medrep_block_fk FOREIGN KEY (block_id) REFERENCES distribution_blocks (id) ON DELETE SET NULL,
      CONSTRAINT dist_medrep_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_doctors (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(255) NOT NULL, clinic VARCHAR(255) NULL,
      phone VARCHAR(60) NULL, pmdc_no VARCHAR(100) NULL,
      town_id BIGINT UNSIGNED NULL, zone_id BIGINT UNSIGNED NULL, block_id BIGINT UNSIGNED NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1, notes TEXT NULL, created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT dist_doctor_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE SET NULL,
      CONSTRAINT dist_doctor_zone_fk FOREIGN KEY (zone_id) REFERENCES distribution_zones (id) ON DELETE SET NULL,
      CONSTRAINT dist_doctor_block_fk FOREIGN KEY (block_id) REFERENCES distribution_blocks (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_doctor_customers (
      doctor_id BIGINT UNSIGNED NOT NULL, customer_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (doctor_id, customer_id),
      CONSTRAINT dist_dc_doctor_fk FOREIGN KEY (doctor_id) REFERENCES distribution_doctors (id) ON DELETE CASCADE,
      CONSTRAINT dist_dc_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_doctor_companies (
      doctor_id BIGINT UNSIGNED NOT NULL, company_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (doctor_id, company_id),
      CONSTRAINT dist_dco_doctor_fk FOREIGN KEY (doctor_id) REFERENCES distribution_doctors (id) ON DELETE CASCADE,
      CONSTRAINT dist_dco_company_fk FOREIGN KEY (company_id) REFERENCES distribution_companies (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_doctor_reps (
      doctor_id BIGINT UNSIGNED NOT NULL, med_rep_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (doctor_id, med_rep_id),
      CONSTRAINT dist_dr_doctor_fk FOREIGN KEY (doctor_id) REFERENCES distribution_doctors (id) ON DELETE CASCADE,
      CONSTRAINT dist_dr_rep_fk FOREIGN KEY (med_rep_id) REFERENCES distribution_med_reps (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_med_visits (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, visit_date DATE NULL, med_rep_id BIGINT UNSIGNED NULL, doctor_id BIGINT UNSIGNED NULL,
      customer_id BIGINT UNSIGNED NULL, purpose VARCHAR(255) NULL, outcome TEXT NULL,
      next_visit_date DATE NULL, notes TEXT NULL, created_by BIGINT UNSIGNED NULL, created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT dist_visit_rep_fk FOREIGN KEY (med_rep_id) REFERENCES distribution_med_reps (id) ON DELETE SET NULL,
      CONSTRAINT dist_visit_doctor_fk FOREIGN KEY (doctor_id) REFERENCES distribution_doctors (id) ON DELETE SET NULL,
      CONSTRAINT dist_visit_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_visit_samples (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, visit_id BIGINT UNSIGNED NOT NULL, product_id BIGINT UNSIGNED NULL,
      product_name VARCHAR(255) NOT NULL, qty DECIMAL(12,3) NOT NULL DEFAULT 0,
      batch_number VARCHAR(100) NULL, expiry_date DATE NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'pending_link', notes TEXT NULL, created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT dist_sample_visit_fk FOREIGN KEY (visit_id) REFERENCES distribution_med_visits (id) ON DELETE CASCADE,
      CONSTRAINT dist_sample_product_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_spo_orders (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, spo_number VARCHAR(32) NULL, order_date DATE NULL,
      customer_id BIGINT UNSIGNED NOT NULL, doctor_id BIGINT UNSIGNED NULL, med_rep_id BIGINT UNSIGNED NULL,
      company_id BIGINT UNSIGNED NULL, status VARCHAR(16) NOT NULL DEFAULT 'draft',
      subtotal DECIMAL(14,2) NOT NULL DEFAULT 0,
      discount_total DECIMAL(14,2) NOT NULL DEFAULT 0,
      total DECIMAL(14,2) NOT NULL DEFAULT 0, notes TEXT NULL,
      sale_invoice_id BIGINT UNSIGNED NULL, converted_at DATETIME NULL,
      converted_by BIGINT UNSIGNED NULL, created_by BIGINT UNSIGNED NULL, created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_spo_number_unique (spo_number),
      CONSTRAINT dist_spo_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE RESTRICT,
      CONSTRAINT dist_spo_doctor_fk FOREIGN KEY (doctor_id) REFERENCES distribution_doctors (id) ON DELETE SET NULL,
      CONSTRAINT dist_spo_rep_fk FOREIGN KEY (med_rep_id) REFERENCES distribution_med_reps (id) ON DELETE SET NULL,
      CONSTRAINT dist_spo_company_fk FOREIGN KEY (company_id) REFERENCES distribution_companies (id) ON DELETE SET NULL,
      CONSTRAINT dist_spo_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_spo_lines (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, spo_id BIGINT UNSIGNED NOT NULL, product_id BIGINT UNSIGNED NOT NULL,
      product_name VARCHAR(255) NOT NULL,
      pack_size INT NOT NULL DEFAULT 1,
      qty_packs DECIMAL(12,3) NOT NULL DEFAULT 0,
      bonus_packs DECIMAL(12,3) NOT NULL DEFAULT 0,
      rate_pack DECIMAL(14,2) NOT NULL DEFAULT 0,
      discount_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
      batch_number VARCHAR(100) NULL, expiry_date DATE NULL,
      gross DECIMAL(14,2) NOT NULL DEFAULT 0,
      discount_amount DECIMAL(14,2) NOT NULL DEFAULT 0,
      net DECIMAL(14,2) NOT NULL DEFAULT 0, created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      CONSTRAINT dist_spoline_spo_fk FOREIGN KEY (spo_id) REFERENCES distribution_spo_orders (id) ON DELETE CASCADE,
      CONSTRAINT dist_spoline_product_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS distribution_medrep_audit (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, entity_type VARCHAR(40) NOT NULL, entity_id BIGINT UNSIGNED NULL,
      action VARCHAR(40) NOT NULL, detail_json TEXT NULL, user_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE sale_invoices ADD COLUMN `distribution_med_rep_id` BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_med_rep_name` VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_doctor_id` BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_doctor_name` VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_spo_id` BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_spo_number` VARCHAR(32) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_company_id` BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_company_name` VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_commission_percent` DECIMAL(5,2) NULL;
ALTER TABLE settings ADD COLUMN `distribution_medrep_commission_percent` DECIMAL(5,2) NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN `distribution_require_medrep_mode` VARCHAR(16) NOT NULL DEFAULT 'off';
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('distribution.medrep', 'sanctum'), ('distribution.medrep.view', 'sanctum'), ('distribution.medrep.manage', 'sanctum'), ('distribution.medrep.convert', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin')
     AND p.name IN ('distribution.medrep', 'distribution.medrep.view', 'distribution.medrep.manage', 'distribution.medrep.convert');
