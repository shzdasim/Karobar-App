-- Distribution Module 1 (2026-12-27, Malik-approved design): paid add-on
-- module, Business Mode, towns/areas/salesmen/companies, customer
-- licence/NTN identity + documents, invoice snapshot. Additive only.
-- Legacy shops already on wholesale / retail+wholesale are grandfathered
-- (distribution without the add-on); fresh installs seed an explicit
-- business_mode with grandfathered = 0.

CREATE TABLE IF NOT EXISTS distribution_salesmen (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL, mobile VARCHAR(60) NULL,
      role VARCHAR(32) NOT NULL DEFAULT 'salesman',
      commission_percent DECIMAL(5,2) NULL,
      user_id BIGINT UNSIGNED NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_salesmen_user (user_id),
      CONSTRAINT dist_salesmen_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_towns (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
      supply_days VARCHAR(255) NULL, default_salesman_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_towns_salesman (default_salesman_id),
      CONSTRAINT dist_towns_salesman_fk FOREIGN KEY (default_salesman_id)
        REFERENCES distribution_salesmen (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_areas (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      town_id BIGINT UNSIGNED NOT NULL, name VARCHAR(255) NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_areas_unique (town_id, name),
      CONSTRAINT dist_areas_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_salesman_towns (
      salesman_id BIGINT UNSIGNED NOT NULL, town_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (salesman_id, town_id),
      KEY idx_dist_st_town (town_id),
      CONSTRAINT dist_st_salesman_fk FOREIGN KEY (salesman_id) REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
      CONSTRAINT dist_st_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_companies (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
      default_supplier_id BIGINT UNSIGNED NULL, claim_contact VARCHAR(255) NULL,
      expiry_claim_policy TEXT NULL, notes TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_companies_supplier (default_supplier_id),
      CONSTRAINT dist_companies_supplier_fk FOREIGN KEY (default_supplier_id)
        REFERENCES suppliers (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_company_brands (
      company_id BIGINT UNSIGNED NOT NULL, brand_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (company_id, brand_id),
      KEY idx_dist_cb_brand (brand_id),
      CONSTRAINT dist_cb_company_fk FOREIGN KEY (company_id) REFERENCES distribution_companies (id) ON DELETE CASCADE,
      CONSTRAINT dist_cb_brand_fk FOREIGN KEY (brand_id) REFERENCES brands (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS customer_documents (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      customer_id BIGINT UNSIGNED NOT NULL, slot VARCHAR(32) NOT NULL,
      original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
      mime_type VARCHAR(100) NOT NULL, size_bytes BIGINT NOT NULL DEFAULT 0,
      uploaded_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY cust_docs_unique (customer_id, slot),
      CONSTRAINT cust_docs_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE customers ADD COLUMN `distribution_customer_type` VARCHAR(100) NULL;
ALTER TABLE customers ADD COLUMN `proprietor_name` VARCHAR(255) NULL;
ALTER TABLE customers ADD COLUMN `landmark` VARCHAR(255) NULL;
ALTER TABLE customers ADD COLUMN `mobile` VARCHAR(60) NULL;
ALTER TABLE customers ADD COLUMN `contact_person` VARCHAR(255) NULL;
ALTER TABLE customers ADD COLUMN `contact_mobile` VARCHAR(60) NULL;
ALTER TABLE customers ADD COLUMN `town_id` BIGINT UNSIGNED NULL;
ALTER TABLE customers ADD COLUMN `area_id` BIGINT UNSIGNED NULL;
ALTER TABLE customers ADD COLUMN `area_name` VARCHAR(255) NULL;
ALTER TABLE customers ADD COLUMN `distribution_salesman_id` BIGINT UNSIGNED NULL;
ALTER TABLE customers ADD COLUMN `supply_day` VARCHAR(32) NULL;
ALTER TABLE customers ADD COLUMN `price_list` VARCHAR(100) NULL;
ALTER TABLE customers ADD COLUMN `drug_licence_no` VARCHAR(100) NULL;
ALTER TABLE customers ADD COLUMN `drug_licence_category` VARCHAR(100) NULL;
ALTER TABLE customers ADD COLUMN `drug_licence_expiry` DATE NULL;
ALTER TABLE customers ADD COLUMN `registration_no` VARCHAR(100) NULL;
ALTER TABLE customers ADD COLUMN `registration_expiry` DATE NULL;
ALTER TABLE customers ADD COLUMN `strn` VARCHAR(100) NULL;
ALTER TABLE customers ADD COLUMN `cnic` VARCHAR(50) NULL;
ALTER TABLE customers ADD COLUMN `specialisation` VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_town_id` BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_area_id` BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_salesman_id` BIGINT UNSIGNED NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_town_name` VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_area_name` VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN `distribution_salesman_name` VARCHAR(255) NULL;
ALTER TABLE sale_invoices ADD COLUMN `customer_licence_no` VARCHAR(100) NULL;
ALTER TABLE sale_invoices ADD COLUMN `customer_licence_expiry` DATE NULL;
ALTER TABLE sale_invoices ADD COLUMN `customer_ntn` VARCHAR(100) NULL;
ALTER TABLE settings ADD COLUMN `business_mode` VARCHAR(32) NULL;
ALTER TABLE settings ADD COLUMN `distribution_licence_mode` VARCHAR(16) NOT NULL DEFAULT 'warn';
ALTER TABLE settings ADD COLUMN `distribution_licence_warn_days` INT NOT NULL DEFAULT 30;
ALTER TABLE settings ADD COLUMN `distribution_customer_types` TEXT NULL;
ALTER TABLE settings ADD COLUMN `distribution_doctor_label` VARCHAR(255) NULL DEFAULT 'PMDC Registration';
ALTER TABLE settings ADD COLUMN `distribution_print_licence_ntn` TINYINT(1) NOT NULL DEFAULT 1;
ALTER TABLE settings ADD COLUMN `distribution_grandfathered` TINYINT(1) NOT NULL DEFAULT 0;

CREATE INDEX idx_customers_town ON customers (town_id);
CREATE INDEX idx_customers_dist_salesman ON customers (distribution_salesman_id);
CREATE INDEX idx_sale_inv_dist_town ON sale_invoices (distribution_town_id);
CREATE INDEX idx_sale_inv_dist_salesman ON sale_invoices (distribution_salesman_id);

UPDATE settings SET
  business_mode = CASE sale_system
    WHEN 'retail' THEN 'retail'
    WHEN 'wholesale' THEN 'distribution'
    ELSE 'both' END,
  distribution_grandfathered = CASE
    WHEN sale_system IN ('wholesale', 'retail_wholesale') THEN 1
    ELSE distribution_grandfathered END
WHERE business_mode IS NULL;

INSERT IGNORE INTO permissions (name, guard_name) VALUES ('distribution.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('distribution.manage', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('distribution.documents.view', 'sanctum');
INSERT IGNORE INTO permissions (name, guard_name) VALUES ('distribution.documents.manage', 'sanctum');
INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.name = 'Admin' AND r.guard_name = 'sanctum'
     AND p.name IN ('distribution.view', 'distribution.manage', 'distribution.documents.view', 'distribution.documents.manage');
