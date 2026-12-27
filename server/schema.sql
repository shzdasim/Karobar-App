-- Karobar-App Phase 1 MySQL schema (converted from Laravel migrations / SQLite).
-- Engine InnoDB, charset utf8mb4. Indexes mirror the Laravel ones, plus the
-- speed-fix indexes (products.name, FKs, date columns).
SET NAMES utf8mb4;
SET time_zone = '+00:00';

-- ============================ Users & RBAC ============================
CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'active',
  email_verified_at DATETIME NULL,
  password VARCHAR(255) NOT NULL,
  remember_token VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  remember_token_expires_at DATETIME NULL,
  preferences TEXT NULL,
  UNIQUE KEY users_email_unique (email)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS personal_access_tokens (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tokenable_type VARCHAR(255) NOT NULL,
  tokenable_id BIGINT UNSIGNED NOT NULL,
  name TEXT NOT NULL,
  token VARCHAR(255) NOT NULL,
  abilities TEXT NULL,
  last_used_at DATETIME NULL,
  expires_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  terminal_id BIGINT UNSIGNED NULL,
  device_label VARCHAR(255) NULL,
  last_ip VARCHAR(45) NULL,
  KEY idx_pat_terminal_id (terminal_id),
  UNIQUE KEY personal_access_tokens_token_unique (token),
  KEY personal_access_tokens_tokenable_type_tokenable_id_index (tokenable_type, tokenable_id),
  KEY personal_access_tokens_expires_at_index (expires_at),
  KEY idx_pat_created_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS roles (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  guard_name VARCHAR(255) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY roles_name_guard_name_unique (name, guard_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS permissions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  guard_name VARCHAR(255) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY permissions_name_guard_name_unique (name, guard_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS model_has_roles (
  role_id BIGINT UNSIGNED NOT NULL,
  model_type VARCHAR(255) NOT NULL,
  model_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (role_id, model_id, model_type),
  KEY model_has_roles_model_id_model_type_index (model_id, model_type),
  CONSTRAINT model_has_roles_role_id_fk FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS model_has_permissions (
  permission_id BIGINT UNSIGNED NOT NULL,
  model_type VARCHAR(255) NOT NULL,
  model_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (permission_id, model_id, model_type),
  KEY model_has_permissions_model_id_model_type_index (model_id, model_type),
  CONSTRAINT model_has_permissions_permission_id_fk FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS role_has_permissions (
  permission_id BIGINT UNSIGNED NOT NULL,
  role_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (permission_id, role_id),
  CONSTRAINT role_has_permissions_permission_id_fk FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE,
  CONSTRAINT role_has_permissions_role_id_fk FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================ Master data ============================
CREATE TABLE IF NOT EXISTS brands (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  image VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  expiry_return_policy VARCHAR(255) NOT NULL DEFAULT 'before_expiry',
  expiry_return_months INT NULL DEFAULT 3,
  expiry_return_days INT NULL DEFAULT 90,
  expiry_return_notes VARCHAR(255) NULL,
  UNIQUE KEY brands_name_unique (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS categories (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY categories_name_unique (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(255) NULL,
  address VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  credit_limit DECIMAL(15,2) NULL,
  credit_days INT NULL DEFAULT 30,
  credit_status VARCHAR(255) NOT NULL DEFAULT 'active',
  tax_number VARCHAR(255) NULL,
  tax_status VARCHAR(255) NOT NULL DEFAULT 'unregistered',
  is_regular TINYINT(1) NOT NULL DEFAULT 0,
  refill_cycle VARCHAR(255) NULL DEFAULT 'monthly',
  refill_custom_days INT NULL,
  reminder_lead_days INT NOT NULL DEFAULT 2,
  next_refill_date DATE NULL,
  last_refill_reminded_at DATETIME NULL,
  last_refill_collected_at DATETIME NULL,
  reminder_language VARCHAR(255) NOT NULL DEFAULT 'english',
  regular_notes TEXT NULL,
  eligible_for_schemes TINYINT(1) NOT NULL DEFAULT 1,
  loyalty_points_balance INT NOT NULL DEFAULT 0,
  date_of_birth DATE NULL,
  pregnancy_status VARCHAR(32) NULL DEFAULT 'unknown',
  customer_type VARCHAR(20) NOT NULL DEFAULT 'both',
  retail_credit_limit NUMERIC(15,2) NULL,
  retail_credit_days INTEGER NULL,
  wholesale_credit_limit NUMERIC(15,2) NULL,
  wholesale_credit_days INTEGER NULL,
  atl_status VARCHAR(16) NOT NULL DEFAULT 'unknown',
  atl_verified_at DATETIME NULL,
  distribution_customer_type VARCHAR(100) NULL,
  proprietor_name VARCHAR(255) NULL,
  landmark VARCHAR(255) NULL,
  mobile VARCHAR(60) NULL,
  contact_person VARCHAR(255) NULL,
  contact_mobile VARCHAR(60) NULL,
  town_id BIGINT UNSIGNED NULL,
  area_id BIGINT UNSIGNED NULL,
  area_name VARCHAR(255) NULL,
  distribution_salesman_id BIGINT UNSIGNED NULL,
  supply_day VARCHAR(32) NULL,
  price_list VARCHAR(100) NULL,
  drug_licence_no VARCHAR(100) NULL,
  drug_licence_category VARCHAR(100) NULL,
  drug_licence_expiry DATE NULL,
  registration_no VARCHAR(100) NULL,
  registration_expiry DATE NULL,
  strn VARCHAR(100) NULL,
  cnic VARCHAR(50) NULL,
  specialisation VARCHAR(255) NULL,
  urdu_name VARCHAR(255) NULL,
  urdu_address TEXT NULL,
  print_language VARCHAR(16) NULL,
  KEY idx_customers_town (town_id),
  KEY idx_customers_dist_salesman (distribution_salesman_id),
  UNIQUE KEY customers_name_unique (name),
  UNIQUE KEY customers_email_unique (email),
  KEY idx_customers_name (name),
  KEY idx_customers_phone (phone),
  KEY customers_is_regular_index (is_regular),
  KEY customers_next_refill_date_index (next_refill_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS suppliers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  address VARCHAR(255) NULL,
  phone VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  credit_limit DECIMAL(15,2) NULL,
  credit_days INT NULL DEFAULT 30,
  email VARCHAR(255) NULL,
  tax_number VARCHAR(255) NULL,
  tax_status VARCHAR(255) NOT NULL DEFAULT 'registered',
  expiry_return_policy VARCHAR(255) NOT NULL DEFAULT 'before_expiry',
  expiry_return_months INT NULL DEFAULT 3,
  expiry_return_days INT NULL DEFAULT 90,
  expiry_return_notes VARCHAR(255) NULL,
  atl_status VARCHAR(16) NOT NULL DEFAULT 'unknown',
  atl_verified_at DATETIME NULL,
  UNIQUE KEY suppliers_name_unique (name),
  KEY idx_suppliers_name (name),
  KEY idx_suppliers_phone (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS storage_locations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(255) NOT NULL,
  name VARCHAR(255) NOT NULL,
  type VARCHAR(255) NOT NULL DEFAULT 'shop',
  default_rack VARCHAR(255) NULL,
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  notes VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY storage_locations_code_unique (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS formulations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  normalized_name VARCHAR(255) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY formulations_normalized_name_unique (normalized_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================ Products & stock ============================
CREATE TABLE IF NOT EXISTS products (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  product_code VARCHAR(255) NOT NULL,
  name VARCHAR(255) NOT NULL,
  image VARCHAR(255) NULL,
  formulation VARCHAR(255) NULL,
  description TEXT NULL,
  pack_size INT NOT NULL,
  quantity INT NULL,
  pack_purchase_price DECIMAL(15,2) NULL,
  pack_sale_price DECIMAL(15,2) NULL,
  unit_purchase_price DECIMAL(15,2) NULL,
  unit_sale_price DECIMAL(15,2) NULL,
  avg_price DECIMAL(15,2) NULL,
  margin DECIMAL(15,2) NULL,
  narcotic VARCHAR(255) NOT NULL DEFAULT 'no',
  drug_schedule VARCHAR(255) NULL DEFAULT 'otc',
  default_dosage VARCHAR(255) NULL,
  requires_cold_chain TINYINT(1) NOT NULL DEFAULT 0,
  max_discount INT NULL,
  category_id BIGINT UNSIGNED NOT NULL,
  brand_id BIGINT UNSIGNED NOT NULL,
  supplier_id BIGINT UNSIGNED NULL,
  rack VARCHAR(255) NULL,
  barcode VARCHAR(255) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  whole_sale_pack_price DECIMAL(15,2) NULL,
  whole_sale_unit_price DECIMAL(15,2) NULL,
  whole_sale_margin DECIMAL(15,2) NULL,
  expiry_warning_days INT NULL,
  storage_location_id BIGINT UNSIGNED NULL,
  hs_code VARCHAR(50) NULL,
  fbr_sale_type VARCHAR(255) NULL,
  fbr_rate VARCHAR(50) NULL,
  fbr_uom VARCHAR(100) NULL,
  drug_class VARCHAR(255) NULL,
  pregnancy_warning VARCHAR(255) NULL,
  min_age_years DECIMAL(5,2) NULL,
  max_age_years DECIMAL(5,2) NULL,
  tax_gst_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  tax_further_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  tax_adv_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  tax_fed_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  tax_wht_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  tax_gst_claimable TINYINT(1) NOT NULL DEFAULT 0,
  UNIQUE KEY products_product_code_unique (product_code),
  UNIQUE KEY products_barcode_unique (barcode),
  KEY products_storage_location_id_index (storage_location_id),
  KEY idx_products_brand_id (brand_id),
  KEY idx_products_category_id (category_id),
  KEY idx_products_supplier_id (supplier_id),
  KEY idx_products_name (name),
  KEY idx_products_rack (rack),
  CONSTRAINT products_brand_id_fk FOREIGN KEY (brand_id) REFERENCES brands (id) ON DELETE CASCADE,
  CONSTRAINT products_category_id_fk FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE CASCADE,
  CONSTRAINT products_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS batches (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  batch_number VARCHAR(255) NOT NULL,
  expiry_date DATE NOT NULL,
  quantity INT NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  pack_purchase_price DECIMAL(15,2) NULL,
  unit_purchase_price DECIMAL(15,2) NULL,
  pack_sale_price DECIMAL(15,2) NULL,
  unit_sale_price DECIMAL(15,2) NULL,
  whole_sale_pack_price DECIMAL(15,2) NULL,
  whole_sale_unit_price DECIMAL(15,2) NULL,
  storage_location_id BIGINT UNSIGNED NULL,
  rack VARCHAR(255) NULL,
  KEY batches_storage_location_id_index (storage_location_id),
  KEY batches_prod_batch_loc_idx (product_id, batch_number, storage_location_id),
  KEY idx_batches_expiry_date (expiry_date),
  KEY idx_batches_prod_expiry (product_id, expiry_date),
  KEY idx_batches_prod_qty (product_id, quantity),
  KEY idx_batches_qty_expiry (quantity, expiry_date),
  CONSTRAINT batches_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS product_suppliers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NOT NULL,
  supplier_id BIGINT UNSIGNED NOT NULL,
  supplier_sku VARCHAR(255) NULL,
  last_purchase_price DECIMAL(15,2) NULL,
  lead_time_days INT NULL,
  min_order_qty INT NOT NULL DEFAULT 1,
  is_preferred TINYINT(1) NOT NULL DEFAULT 0,
  notes VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY product_suppliers_product_id_supplier_id_unique (product_id, supplier_id),
  CONSTRAINT product_suppliers_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT product_suppliers_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================ Settings / license / theme ============================
CREATE TABLE IF NOT EXISTS settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  store_name VARCHAR(255) NULL,
  logo_path VARCHAR(255) NULL,
  phone_number VARCHAR(255) NULL,
  address VARCHAR(255) NULL,
  license_number VARCHAR(255) NULL,
  note TEXT NULL,
  printer_type VARCHAR(255) NOT NULL DEFAULT 'thermal',
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  thermal_template VARCHAR(255) NOT NULL DEFAULT 'standard',
  navigation_style VARCHAR(255) NOT NULL DEFAULT 'sidebar',
  sale_system VARCHAR(255) NOT NULL DEFAULT 'retail_wholesale',
  business_mode VARCHAR(32) NULL,
  distribution_licence_mode VARCHAR(16) NOT NULL DEFAULT 'warn',
  distribution_licence_warn_days INT NOT NULL DEFAULT 30,
  distribution_customer_types TEXT NULL,
  distribution_doctor_label VARCHAR(255) NULL DEFAULT 'PMDC Registration',
  distribution_print_licence_ntn TINYINT(1) NOT NULL DEFAULT 1,
  distribution_grandfathered TINYINT(1) NOT NULL DEFAULT 0,
  phone_upload_enabled TINYINT(1) NOT NULL DEFAULT 1,
  phone_upload_document_approval VARCHAR(16) NOT NULL DEFAULT 'approval',
  distribution_claims_enabled TINYINT(1) NOT NULL DEFAULT 1,
  distribution_claim_approval_required TINYINT(1) NOT NULL DEFAULT 0,
  distribution_claim_types TEXT NULL,
  distribution_claim_expiry_window_days INT NOT NULL DEFAULT 90,
  distribution_claim_settlement_default VARCHAR(32) NOT NULL DEFAULT 'credit_note',
  distribution_recovery_print_default VARCHAR(16) NOT NULL DEFAULT 'a4',
  distribution_recovery_urdu_headings TINYINT(1) NOT NULL DEFAULT 0,
  distribution_recovery_show_zero_balance TINYINT(1) NOT NULL DEFAULT 0,
  distribution_collection_allocation_default VARCHAR(16) NOT NULL DEFAULT 'oldest_first',
  distribution_dead_stock_days INT NOT NULL DEFAULT 90,
  distribution_report_compare_default VARCHAR(32) NOT NULL DEFAULT 'previous_month',
  distribution_gatepass_enabled TINYINT(1) NOT NULL DEFAULT 1,
  distribution_gatepass_cartons_mode VARCHAR(16) NOT NULL DEFAULT 'warn',
  distribution_gatepass_freight_mode VARCHAR(16) NOT NULL DEFAULT 'warn',
  distribution_gatepass_number_prefix VARCHAR(16) NOT NULL DEFAULT 'GP',
  distribution_gatepass_number_next INT NOT NULL DEFAULT 1,
  distribution_gatepass_print_a4_copies INT NOT NULL DEFAULT 2,
  distribution_gatepass_print_thermal_copies INT NOT NULL DEFAULT 1,
  distribution_schemes_enabled TINYINT(1) NOT NULL DEFAULT 1,
  distribution_scheme_auto_apply TINYINT(1) NOT NULL DEFAULT 1,
  distribution_scheme_approval_required TINYINT(1) NOT NULL DEFAULT 0,
  distribution_scheme_manual_override_permission VARCHAR(100) NOT NULL DEFAULT 'schemes.manual-override',
  distribution_scheme_rest_end_rule VARCHAR(24) NOT NULL DEFAULT 'carry_forward',
  distribution_late_discount_approval_required TINYINT(1) NOT NULL DEFAULT 1,
  distribution_period_lock_policy VARCHAR(16) NOT NULL DEFAULT 'off',
  distribution_period_stock_count_required TINYINT(1) NOT NULL DEFAULT 0,
  distribution_period_close_reminder TINYINT(1) NOT NULL DEFAULT 1,
  distribution_period_backup_max_age_days INT NOT NULL DEFAULT 7,
  distribution_excel_reminder_enabled TINYINT(1) NOT NULL DEFAULT 1,
  distribution_excel_auto_send_enabled TINYINT(1) NOT NULL DEFAULT 0,
  distribution_excel_recovery_sheet_default TINYINT(1) NOT NULL DEFAULT 0,
  distribution_print_language VARCHAR(16) NOT NULL DEFAULT 'english',
  distribution_urdu_font_size INT NOT NULL DEFAULT 100,
  distribution_print_previous_balance TINYINT(1) NOT NULL DEFAULT 1,
  distribution_trial_started_at TEXT NULL,
  distribution_trial_ends_at TEXT NULL,
  distribution_trial_used TINYINT(1) NOT NULL DEFAULT 0,
  distribution_setup_state TEXT NULL,
  distribution_request_whatsapp_number VARCHAR(60) NULL,
  distribution_request_whatsapp_message TEXT NULL,
  distribution_help_language VARCHAR(16) NOT NULL DEFAULT 'english',
  a4_template VARCHAR(255) NULL DEFAULT 'standard',
  shop_type VARCHAR(255) NOT NULL DEFAULT 'pharmacy',
  currency_code VARCHAR(255) NOT NULL DEFAULT 'PKR',
  currency_symbol VARCHAR(255) NOT NULL DEFAULT 'Rs.',
  currency_position VARCHAR(255) NOT NULL DEFAULT 'before',
  currency_decimal_places INT NOT NULL DEFAULT 2,
  expiry_warning_days INT NOT NULL DEFAULT 90,
  smtp_enabled TINYINT(1) NOT NULL DEFAULT 0,
  smtp_host VARCHAR(255) NULL,
  smtp_port INT NULL DEFAULT 587,
  smtp_username VARCHAR(255) NULL,
  smtp_password TEXT NULL,
  smtp_encryption VARCHAR(255) NULL DEFAULT 'tls',
  smtp_from_address VARCHAR(255) NULL,
  smtp_from_name VARCHAR(255) NULL,
  cube_ai_enabled TINYINT(1) NOT NULL DEFAULT 1,
  cube_groq_enabled TINYINT(1) NOT NULL DEFAULT 1,
  cube_groq_api_key TEXT NULL,
  cube_groq_model VARCHAR(255) NULL DEFAULT 'llama-3.3-70b-versatile',
  cube_groq_daily_limit INT NULL DEFAULT 250,
  cube_gemini_enabled TINYINT(1) NOT NULL DEFAULT 1,
  cube_gemini_api_key TEXT NULL,
  cube_gemini_model VARCHAR(255) NULL DEFAULT 'gemini-3.8-flash',
  cube_gemini_daily_limit INT NULL DEFAULT 250,
  whatsapp_enabled TINYINT(1) NOT NULL DEFAULT 0,
  whatsapp_automation_enabled INT NOT NULL DEFAULT 0,
  whatsapp_ru_measurement_enabled INT NOT NULL DEFAULT 0,
  whatsapp_ru_measurement_min_count INT NOT NULL DEFAULT 5,
  whatsapp_provider VARCHAR(255) NULL DEFAULT 'local_agent',
  whatsapp_access_token TEXT NULL,
  whatsapp_phone_number_id VARCHAR(255) NULL,
  whatsapp_business_account_id VARCHAR(255) NULL,
  whatsapp_api_version VARCHAR(255) NULL DEFAULT 'v21.0',
  whatsapp_api_url VARCHAR(255) NULL,
  whatsapp_default_country_code VARCHAR(255) NULL DEFAULT '92',
  whatsapp_template_name VARCHAR(255) NULL,
  whatsapp_template_language VARCHAR(255) NULL DEFAULT 'en_US',
  whatsapp_auto_fallback TINYINT(1) NOT NULL DEFAULT 1,
  whatsapp_media_retention_days INT NOT NULL DEFAULT 90,
  note_en TEXT NULL,
  note_ur TEXT NULL,
  whatsapp_message_en TEXT NULL,
  whatsapp_message_ur TEXT NULL,
  share_paper_size VARCHAR(255) NOT NULL DEFAULT 'a4',
  share_show_logo TINYINT(1) NOT NULL DEFAULT 1,
  is_setup_completed TINYINT(1) NOT NULL DEFAULT 0,
  setup_completed_at DATETIME NULL,
  terms_accepted_at DATETIME NULL,
  privacy_accepted_at DATETIME NULL,
  legal_accepted_version VARCHAR(255) NULL,
  enable_dosage_stickers TINYINT(1) NOT NULL DEFAULT 1,
  enable_prescription_attachments TINYINT(1) NOT NULL DEFAULT 1,
  enable_drug_interaction_warnings TINYINT(1) NOT NULL DEFAULT 1,
  enable_cold_chain_log TINYINT(1) NOT NULL DEFAULT 1,
  rx_enforcement_mode VARCHAR(16) NOT NULL DEFAULT 'off',
  clinical_check_mode VARCHAR(16) NOT NULL DEFAULT 'off',
  dosage_sticker_config JSON NULL,
  require_operator_pin TINYINT(1) NOT NULL DEFAULT 0,
  operator_pin_auto_submit TINYINT(1) NOT NULL DEFAULT 1,
  operator_pin_modules JSON NULL,
  fbr_enabled TINYINT(1) NOT NULL DEFAULT 0,
  fbr_environment VARCHAR(255) NOT NULL DEFAULT 'sandbox',
  fbr_mode VARCHAR(255) NOT NULL DEFAULT 'digital_invoicing',
  fbr_bearer_token TEXT NULL,
  fbr_pos_id VARCHAR(255) NULL,
  fbr_seller_ntn VARCHAR(255) NULL,
  fbr_seller_strn VARCHAR(255) NULL,
  fbr_seller_province VARCHAR(255) NOT NULL DEFAULT 'Punjab',
  fbr_sandbox_url VARCHAR(255) NULL,
  fbr_production_url VARCHAR(255) NULL,
  fbr_default_hs_code VARCHAR(255) NOT NULL DEFAULT '3004.9099',
  fbr_scenario_id VARCHAR(255) NOT NULL DEFAULT 'SN001',
  fbr_pos_fee_enabled TINYINT(1) NOT NULL DEFAULT 0,
  fbr_pos_fee_amount DECIMAL(15,2) NOT NULL DEFAULT 1,
  fbr_auto_sync TINYINT(1) NOT NULL DEFAULT 1,
  fbr_default_sale_type VARCHAR(255) NOT NULL DEFAULT 'Goods at standard rate (default)',
  fbr_default_rate VARCHAR(50) NOT NULL DEFAULT '18%',
  fbr_default_uom VARCHAR(100) NOT NULL DEFAULT 'Numbers, pieces, units',
  fbr_default_buyer_province VARCHAR(255) NULL,
  fbr_default_buyer_registration_type VARCHAR(50) NULL,
  server_mode TINYINT(1) NOT NULL DEFAULT 0,
  loyalty_enabled TINYINT(1) NOT NULL DEFAULT 0,
  loyalty_earn_rs_per_point DECIMAL(15,2) NOT NULL DEFAULT 100,
  loyalty_point_value DECIMAL(15,2) NOT NULL DEFAULT 1,
  loyalty_expiry_months INT NOT NULL DEFAULT 12,
  loyalty_min_redeem_points INT NOT NULL DEFAULT 100,
  loyalty_max_redeem_percent DECIMAL(5,2) NOT NULL DEFAULT 50,
  loyalty_exclude_controlled TINYINT(1) NOT NULL DEFAULT 1,
  loyalty_excluded_category_ids JSON NULL,
  loyalty_whatsapp_template TEXT NULL,
  insurance_enabled TINYINT(1) NOT NULL DEFAULT 0,
  retail_license_number VARCHAR(255) NULL,
  wholesale_license_number VARCHAR(255) NULL,
  refill_enabled TINYINT(1) NOT NULL DEFAULT 0,
  refill_exclude_controlled TINYINT(1) NOT NULL DEFAULT 1,
  refill_exclude_antibiotics TINYINT(1) NOT NULL DEFAULT 1,
  refill_default_cycle_days INT NOT NULL DEFAULT 30,
  refill_reminder_lead_days INT NOT NULL DEFAULT 3,
  refill_whatsapp_template TEXT NULL,
  purchase_tax_fields_enabled TINYINT(1) NOT NULL DEFAULT 1,
  purchase_tax_gst_default TINYINT(1) NOT NULL DEFAULT 1,
  purchase_tax_further_default TINYINT(1) NOT NULL DEFAULT 1,
  purchase_tax_adv_default TINYINT(1) NOT NULL DEFAULT 1,
  purchase_tax_fed_default TINYINT(1) NOT NULL DEFAULT 1,
  purchase_tax_wht_default TINYINT(1) NOT NULL DEFAULT 1,
  purchase_ocr_enabled TINYINT(1) NOT NULL DEFAULT 0,
  advance_tax_enabled TINYINT(1) NOT NULL DEFAULT 0,
  advance_tax_shop_atl TINYINT(1) NOT NULL DEFAULT 0,
  advance_tax_atl_rate DECIMAL(5,2) NOT NULL DEFAULT 0.5,
  advance_tax_non_atl_rate DECIMAL(5,2) NOT NULL DEFAULT 2.5,
  advance_tax_wholesale_mode VARCHAR(16) NOT NULL DEFAULT 'charge',
  advance_tax_purchase_record TINYINT(1) NOT NULL DEFAULT 1,
  zakat_enabled TINYINT(1) NOT NULL DEFAULT 0,
  zakat_valuation_basis VARCHAR(16) NOT NULL DEFAULT 'retail',
  zakat_nisab_basis VARCHAR(16) NOT NULL DEFAULT 'silver',
  zakat_silver_price_per_tola DECIMAL(15,2) NOT NULL DEFAULT 0,
  zakat_gold_price_per_tola DECIMAL(15,2) NOT NULL DEFAULT 0,
  zakat_metal_price_date TEXT NULL,
  zakat_metal_price_source VARCHAR(255) NULL,
  zakat_doubtful_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
  zakat_liabilities_mode VARCHAR(16) NOT NULL DEFAULT 'due_12m',
  zakat_include_advance_tax TINYINT(1) NOT NULL DEFAULT 0,
  zakat_anniversary_type VARCHAR(16) NOT NULL DEFAULT 'hijri',
  zakat_anniversary_date TEXT NULL,
  image_finder_enabled TINYINT(1) NOT NULL DEFAULT 0,
  image_finder_provider VARCHAR(32) NOT NULL DEFAULT 'chain',
  image_finder_api_key TEXT NULL,
  image_finder_google_cx VARCHAR(255) NULL,
  image_finder_endpoint VARCHAR(1024) NULL,
  image_finder_max_results INT NOT NULL DEFAULT 12,
  image_finder_max_bytes INT NOT NULL DEFAULT 5242880,
  image_finder_trusted_domains TEXT NULL,
  wa_bot_enabled TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_kill_switch TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_mode VARCHAR(16) NOT NULL DEFAULT 'draft',
  wa_bot_model_enabled TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_auto_shop_info TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_auto_app_offer TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_auto_product TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_auto_order_status TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_auto_delivery TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_prescription_enabled TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_auto_prescription TINYINT(1) NOT NULL DEFAULT 0,
  wa_bot_disclosure_enabled TINYINT(1) NOT NULL DEFAULT 1,
  wa_bot_disclosure_text TEXT NULL,
  wa_bot_handoff_behavior VARCHAR(24) NOT NULL DEFAULT 'draft_notice',
  wa_bot_rate_per_contact_hour INT NOT NULL DEFAULT 10,
  wa_bot_rate_global_hour INT NOT NULL DEFAULT 60,
  wa_bot_shop_hours TEXT NULL,
  wa_bot_app_download_url VARCHAR(1024) NULL,
  wa_bot_app_offer_text TEXT NULL,
  wa_bot_delivery_info TEXT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS licenses (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  license_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  valid TINYINT(1) NOT NULL DEFAULT 0,
  reason VARCHAR(255) NULL,
  machine_hash VARCHAR(255) NULL,
  activated_at DATETIME NULL,
  expires_at DATETIME NULL,
  last_verified_at DATETIME NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  verified_via VARCHAR(30) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS theme_settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL DEFAULT 'Default Theme',
  theme_key VARCHAR(64) NOT NULL DEFAULT 'apothecary-slate',
  primary_color VARCHAR(255) NOT NULL DEFAULT '#3b82f6',
  primary_hover VARCHAR(255) NOT NULL DEFAULT '#2563eb',
  primary_light VARCHAR(255) NOT NULL DEFAULT '#dbeafe',
  secondary_color VARCHAR(255) NOT NULL DEFAULT '#8b5cf6',
  secondary_hover VARCHAR(255) NOT NULL DEFAULT '#7c3aed',
  secondary_light VARCHAR(255) NOT NULL DEFAULT '#ede9fe',
  tertiary_color VARCHAR(255) NOT NULL DEFAULT '#06b6d4',
  tertiary_hover VARCHAR(255) NOT NULL DEFAULT '#0891b2',
  tertiary_light VARCHAR(255) NOT NULL DEFAULT '#cffafe',
  background_color VARCHAR(255) NOT NULL DEFAULT '#f8fafc',
  surface_color VARCHAR(255) NOT NULL DEFAULT '#ffffff',
  text_primary VARCHAR(255) NOT NULL DEFAULT '#1e293b',
  text_secondary VARCHAR(255) NOT NULL DEFAULT '#64748b',
  success_color VARCHAR(255) NOT NULL DEFAULT '#10b981',
  warning_color VARCHAR(255) NOT NULL DEFAULT '#f59e0b',
  danger_color VARCHAR(255) NOT NULL DEFAULT '#ef4444',
  border_color VARCHAR(255) NOT NULL DEFAULT '#e2e8f0',
  shadow_color VARCHAR(255) NOT NULL DEFAULT '#1e293b',
  button_style VARCHAR(255) NOT NULL DEFAULT 'rounded',
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sidebar_template VARCHAR(255) NOT NULL DEFAULT 'classic',
  topbar_template VARCHAR(255) NOT NULL DEFAULT 'classic'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS user_demands (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  product_id BIGINT UNSIGNED NULL,
  requested_by BIGINT UNSIGNED NULL,
  requested_name VARCHAR(255) NOT NULL,
  requested_quantity INT NOT NULL DEFAULT 1,
  notes TEXT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'pending',
  last_notified_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  customer_id BIGINT UNSIGNED NULL,
  KEY user_demands_status_index (status),
  KEY user_demands_customer_id_index (customer_id),
  KEY idx_ud_product_status (product_id, status),
  CONSTRAINT user_demands_requested_by_fk FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT user_demands_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT user_demands_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stock_adjustments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  posted_number VARCHAR(255) NOT NULL,
  posted_date DATE NOT NULL,
  note TEXT NOT NULL,
  total_worth DECIMAL(15,2) NOT NULL DEFAULT 0,
  user_id BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  terminal_id BIGINT UNSIGNED NULL,
  KEY idx_stock_adjustments_terminal_id (terminal_id),
  UNIQUE KEY stock_adjustments_posted_number_unique (posted_number),
  KEY idx_sa_posted_date (posted_date),
  KEY idx_sa_user_id (user_id),
  CONSTRAINT stock_adjustments_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================ Invoices & returns ============================
CREATE TABLE IF NOT EXISTS purchase_orders (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  number VARCHAR(255) NULL,
  date DATE NOT NULL,
  supplier_id BIGINT UNSIGNED NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'ordered',
  reference VARCHAR(255) NULL,
  notes TEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  updated_by BIGINT UNSIGNED NULL,
  received_by BIGINT UNSIGNED NULL,
  received_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  expected_received_date DATE NULL,
  UNIQUE KEY purchase_orders_number_unique (number),
  KEY purchase_orders_status_index (status),
  KEY purchase_orders_expected_received_date_index (expected_received_date),
  KEY idx_po_supplier_id (supplier_id),
  KEY idx_po_date (date),
  CONSTRAINT purchase_orders_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE RESTRICT,
  CONSTRAINT purchase_orders_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT purchase_orders_updated_by_fk FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT purchase_orders_received_by_fk FOREIGN KEY (received_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_order_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  purchase_order_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  ordered_quantity INT NOT NULL,
  pack_size INT NOT NULL,
  unit_purchase_price DECIMAL(15,2) NOT NULL DEFAULT 0,
  item_discount_percentage DECIMAL(15,2) NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  unit_bonus INT NOT NULL DEFAULT 0,
  UNIQUE KEY purchase_order_items_purchase_order_id_product_id_unique (purchase_order_id, product_id),
  KEY idx_poi_product_id (product_id),
  CONSTRAINT purchase_order_items_purchase_order_id_fk FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders (id) ON DELETE CASCADE,
  CONSTRAINT purchase_order_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Phase A parity: Doctors ----------
CREATE TABLE IF NOT EXISTS doctors (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  pmdc_number VARCHAR(100) NULL,
  hospital_clinic VARCHAR(255) NULL,
  specialization VARCHAR(191) NULL,
  phone VARCHAR(60) NULL,
  address VARCHAR(500) NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_doctors_name (name),
  KEY idx_doctors_pmdc_number (pmdc_number),
  KEY idx_doctors_hospital_clinic (hospital_clinic),
  KEY idx_doctors_is_active (is_active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sale_invoices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  date DATE NOT NULL,
  remarks VARCHAR(255) NULL,
  doctor_name VARCHAR(255) NULL,
  doctor_id BIGINT UNSIGNED NULL,
  doctor_pmdc VARCHAR(100) NULL,
  doctor_hospital VARCHAR(255) NULL,
  prescription_image_path VARCHAR(255) NULL,
  prescription_no VARCHAR(255) NULL,
  patient_name VARCHAR(255) NULL,
  patient_cnic VARCHAR(50) NULL,
  patient_address VARCHAR(500) NULL,
  pharmacist_name VARCHAR(255) NULL,
  discount_percentage DECIMAL(15,2) NULL DEFAULT 0,
  discount_amount DECIMAL(15,2) NULL DEFAULT 0,
  tax_percentage DECIMAL(15,2) NULL DEFAULT 0,
  tax_amount DECIMAL(15,2) NULL DEFAULT 0,
  item_discount DECIMAL(15,2) NULL DEFAULT 0,
  gross_amount DECIMAL(15,2) NOT NULL,
  total DECIMAL(15,2) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  total_receive DECIMAL(15,2) NOT NULL DEFAULT 0,
  invoice_type VARCHAR(255) NOT NULL DEFAULT 'debit',
  sale_type VARCHAR(255) NOT NULL DEFAULT 'retail',
  wholesale_type VARCHAR(255) NOT NULL DEFAULT 'unit',
  status VARCHAR(255) NOT NULL DEFAULT 'posted',
  reversed_at DATETIME NULL,
  reversed_by_id BIGINT UNSIGNED NULL,
  reversal_reason TEXT NULL,
  payment_method VARCHAR(255) NOT NULL DEFAULT 'cash',
  due_date DATE NULL,
  account_id BIGINT UNSIGNED NULL,
  salesman_id BIGINT UNSIGNED NULL,
  idempotency_key VARCHAR(100) NULL,
  idempotency_payload_hash VARCHAR(64) NULL,
  terminal_id BIGINT UNSIGNED NULL,
  fbr_invoice_number VARCHAR(255) NULL,
  fbr_item_numbers TEXT NULL,
  fbr_status VARCHAR(50) NULL,
  fbr_error TEXT NULL,
  fbr_synced_at DATETIME NULL,
  fbr_response TEXT NULL,
  loyalty_points_earned INT NOT NULL DEFAULT 0,
  loyalty_points_redeemed INT NOT NULL DEFAULT 0,
  loyalty_redeem_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  insurance_policy_id BIGINT UNSIGNED NULL,
  insurance_payer_id BIGINT UNSIGNED NULL,
  insurance_patient_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  insurance_insurer_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  insurance_copay_percent DECIMAL(5,2) NULL,
  insurance_payer_name VARCHAR(255) NULL,
  insurance_member_no VARCHAR(100) NULL,
  insurance_pre_auth_no VARCHAR(100) NULL,
  insurance_claim_no VARCHAR(100) NULL,
  advance_tax_rate DECIMAL(5,2) NULL,
  advance_tax_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  advance_tax_section VARCHAR(16) NULL,
  advance_tax_mode VARCHAR(16) NULL,
  advance_tax_cpr_no VARCHAR(100) NULL,
  delivery_fee DECIMAL(15,2) NOT NULL DEFAULT 0,
  distribution_town_id BIGINT UNSIGNED NULL,
  distribution_area_id BIGINT UNSIGNED NULL,
  distribution_salesman_id BIGINT UNSIGNED NULL,
  distribution_town_name VARCHAR(255) NULL,
  distribution_area_name VARCHAR(255) NULL,
  distribution_salesman_name VARCHAR(255) NULL,
  customer_licence_no VARCHAR(100) NULL,
  customer_licence_expiry DATE NULL,
  customer_ntn VARCHAR(100) NULL,
  distribution_customer_type VARCHAR(100) NULL,
  KEY idx_sale_inv_dist_town (distribution_town_id),
  KEY idx_sale_inv_dist_salesman (distribution_salesman_id),
  KEY idx_sale_invoices_terminal_id (terminal_id),
  UNIQUE KEY sale_invoices_posted_number_unique (posted_number),
  UNIQUE KEY sale_invoices_idempotency_key_unique (idempotency_key),
  KEY sale_invoices_account_id_index (account_id),
  KEY idx_sale_inv_user_id (user_id),
  KEY idx_sale_inv_invoice_type (invoice_type),
  KEY idx_sale_inv_due_date (due_date),
  KEY idx_sale_inv_created_at (created_at),
  KEY idx_sale_inv_cust_type_date (customer_id, invoice_type, date),
  KEY idx_sale_invoices_customer_date (customer_id, date),
  KEY idx_sale_invoices_salesman_date (salesman_id, date),
  KEY idx_sale_invoices_status_date (status, date),
  KEY idx_sale_inv_doctor_id (doctor_id),
  CONSTRAINT sale_invoices_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT sale_invoices_doctor_id_fk FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE SET NULL,
  CONSTRAINT sale_invoices_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT sale_invoices_reversed_by_id_fk FOREIGN KEY (reversed_by_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sale_invoice_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sale_invoice_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  pack_size INT NOT NULL,
  batch_number VARCHAR(255) NULL,
  expiry DATE NULL,
  dosage_instruction VARCHAR(255) NULL,
  current_quantity INT NOT NULL DEFAULT 0,
  quantity INT NOT NULL,
  price DECIMAL(15,2) NOT NULL,
  item_discount_percentage DECIMAL(15,2) NULL DEFAULT 0,
  sub_total DECIMAL(15,2) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  sale_type VARCHAR(255) NOT NULL DEFAULT 'retail',
  is_custom_price TINYINT(1) NOT NULL DEFAULT 0,
  cost_price_snapshot DECIMAL(15,2) NULL,
  pack_quantity DECIMAL(15,2) NULL DEFAULT 0,
  unit_quantity INT NULL DEFAULT 0,
  bonus INT NULL DEFAULT 0,
  pack_price DECIMAL(15,2) NULL DEFAULT 0,
  pack_bonus DECIMAL(15,2) NULL DEFAULT 0,
  unit_bonus INT NULL DEFAULT 0,
  KEY idx_sii_batch_number (batch_number),
  KEY idx_sii_product_id (product_id),
  CONSTRAINT sale_invoice_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT sale_invoice_items_sale_invoice_id_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_invoices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  posted_date DATE NOT NULL,
  remarks TEXT NULL,
  invoice_number VARCHAR(255) NOT NULL,
  invoice_amount DECIMAL(15,2) NOT NULL,
  tax_percentage DECIMAL(15,2) NULL,
  tax_amount DECIMAL(15,2) NULL,
  discount_percentage DECIMAL(15,2) NULL,
  discount_amount DECIMAL(15,2) NULL,
  total_amount DECIMAL(15,2) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  total_paid DECIMAL(15,2) NOT NULL DEFAULT 0,
  invoice_type VARCHAR(255) NOT NULL DEFAULT 'debit',
  purchase_order_id BIGINT UNSIGNED NULL,
  receipt_key VARCHAR(255) NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'posted',
  reversed_at DATETIME NULL,
  reversed_by_id BIGINT UNSIGNED NULL,
  reversal_reason TEXT NULL,
  payment_method VARCHAR(255) NOT NULL DEFAULT 'cash',
  due_date DATE NULL,
  account_id BIGINT UNSIGNED NULL,
  terminal_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  advance_tax_rate DECIMAL(5,2) NULL,
  advance_tax_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  advance_tax_section VARCHAR(16) NULL,
  advance_tax_cpr_no VARCHAR(100) NULL,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_claimable_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  further_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  fed_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  wht_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  KEY idx_purchase_invoices_terminal_id (terminal_id),
  KEY idx_purchase_invoices_user_id (user_id),
  CONSTRAINT purchase_invoices_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE KEY purchase_invoices_receipt_key_unique (receipt_key),
  KEY purchase_invoices_purchase_order_id_index (purchase_order_id),
  KEY purchase_invoices_account_id_index (account_id),
  KEY idx_pur_inv_posted_date (posted_date),
  KEY idx_pur_inv_posted_number (posted_number),
  KEY idx_pur_inv_invoice_number (invoice_number),
  KEY idx_pur_inv_invoice_type (invoice_type),
  KEY idx_pur_inv_due_date (due_date),
  KEY idx_pur_inv_created_at (created_at),
  KEY idx_pur_inv_sup_type_date (supplier_id, invoice_type, posted_date),
  KEY idx_purchase_invoices_supplier_date (supplier_id, posted_date),
  KEY idx_purchase_invoices_status_date (status, posted_date),
  CONSTRAINT purchase_invoices_purchase_order_id_fk FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders (id) ON DELETE RESTRICT,
  CONSTRAINT purchase_invoices_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
  CONSTRAINT purchase_invoices_reversed_by_id_fk FOREIGN KEY (reversed_by_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_invoice_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  purchase_invoice_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  batch VARCHAR(255) NULL,
  expiry DATE NULL,
  pack_quantity INT NOT NULL,
  pack_size INT NULL,
  unit_quantity INT NOT NULL,
  pack_purchase_price DECIMAL(15,2) NOT NULL,
  unit_purchase_price DECIMAL(15,2) NOT NULL,
  pack_sale_price DECIMAL(15,2) NOT NULL,
  unit_sale_price DECIMAL(15,2) NOT NULL,
  pack_bonus INT NULL,
  unit_bonus INT NULL,
  item_discount_percentage DECIMAL(15,2) NULL,
  margin DECIMAL(15,2) NOT NULL,
  sub_total DECIMAL(15,2) NOT NULL,
  avg_price DECIMAL(15,2) NOT NULL,
  quantity INT NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  whole_sale_pack_price DECIMAL(15,2) NULL,
  whole_sale_unit_price DECIMAL(15,2) NULL,
  whole_sale_margin DECIMAL(15,2) NULL,
  purchase_order_item_id BIGINT UNSIGNED NULL,
  gst_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_claimable TINYINT(1) NOT NULL DEFAULT 0,
  further_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  further_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  adv_tax_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  adv_tax_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  fed_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  fed_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  wht_rate DECIMAL(7,4) NOT NULL DEFAULT 0,
  wht_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  KEY idx_pii_purchase_invoice_id (purchase_invoice_id),
  KEY idx_pii_product_id (product_id),
  KEY idx_pii_po_item_id (purchase_order_item_id),
  KEY idx_pii_batch (batch),
  CONSTRAINT purchase_invoice_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT purchase_invoice_items_purchase_invoice_id_fk FOREIGN KEY (purchase_invoice_id) REFERENCES purchase_invoices (id) ON DELETE CASCADE,
  CONSTRAINT purchase_invoice_items_purchase_order_item_id_fk FOREIGN KEY (purchase_order_item_id) REFERENCES purchase_order_items (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sale_returns (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sale_invoice_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  date DATE NOT NULL,
  discount_percentage DECIMAL(15,2) NULL DEFAULT 0,
  discount_amount DECIMAL(15,2) NULL DEFAULT 0,
  tax_percentage DECIMAL(15,2) NULL DEFAULT 0,
  tax_amount DECIMAL(15,2) NULL DEFAULT 0,
  total DECIMAL(15,2) NULL DEFAULT 0,
  gross_total DECIMAL(15,2) NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  account_id BIGINT UNSIGNED NULL,
  settlement_mode VARCHAR(255) NOT NULL DEFAULT 'cash_refund',
  payment_method VARCHAR(255) NOT NULL DEFAULT 'cash',
  credited_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  insurance_patient_amount DECIMAL(15,2) NULL,
  insurance_claim_reduction DECIMAL(15,2) NULL,
  loyalty_restore_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  remarks TEXT NULL,
  terminal_id BIGINT UNSIGNED NULL,
  fbr_invoice_number VARCHAR(255) NULL,
  fbr_item_numbers TEXT NULL,
  fbr_status VARCHAR(50) NULL,
  fbr_error TEXT NULL,
  fbr_synced_at DATETIME NULL,
  fbr_response TEXT NULL,
  advance_tax_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  KEY idx_sale_returns_terminal_id (terminal_id),
  UNIQUE KEY sale_returns_posted_number_unique (posted_number),
  KEY sale_returns_account_id_index (account_id),
  KEY idx_sr_sale_invoice_id (sale_invoice_id),
  KEY idx_sr_user_id (user_id),
  KEY idx_sr_customer_id (customer_id),
  KEY idx_sr_date (date),
  KEY idx_sr_settlement_mode (settlement_mode),
  CONSTRAINT sale_returns_sale_invoice_id_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
  CONSTRAINT sale_returns_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT sale_returns_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sale_return_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sale_return_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  batch_number VARCHAR(255) NULL,
  expiry DATE NULL,
  unit_sale_quantity INT NULL,
  unit_return_quantity INT NOT NULL,
  unit_sale_price DECIMAL(15,2) NOT NULL,
  item_discount_percentage DECIMAL(15,2) NOT NULL DEFAULT 0,
  sub_total DECIMAL(15,2) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  cost_price_snapshot DECIMAL(15,2) NULL,
  KEY idx_sri_sale_return_id (sale_return_id),
  KEY idx_sri_product_id (product_id),
  CONSTRAINT sale_return_items_sale_return_id_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE CASCADE,
  CONSTRAINT sale_return_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_returns (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  date DATE NOT NULL,
  purchase_invoice_id BIGINT UNSIGNED NULL,
  gross_total DECIMAL(15,2) NOT NULL DEFAULT 0,
  discount_percentage DECIMAL(15,2) NULL DEFAULT 0,
  tax_percentage DECIMAL(15,2) NULL DEFAULT 0,
  discount_amount DECIMAL(15,2) NULL DEFAULT 0,
  tax_amount DECIMAL(15,2) NULL DEFAULT 0,
  total DECIMAL(15,2) NOT NULL DEFAULT 0,
  remarks TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  account_id BIGINT UNSIGNED NULL,
  settlement_mode VARCHAR(255) NOT NULL DEFAULT 'cash_refund',
  payment_method VARCHAR(255) NOT NULL DEFAULT 'cash',
  credited_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  terminal_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  advance_tax_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  KEY idx_purchase_returns_terminal_id (terminal_id),
  KEY idx_purchase_returns_user_id (user_id),
  CONSTRAINT purchase_returns_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  UNIQUE KEY purchase_returns_posted_number_unique (posted_number),
  KEY purchase_returns_account_id_index (account_id),
  KEY idx_pr_supplier_id (supplier_id),
  KEY idx_pr_purchase_invoice_id (purchase_invoice_id),
  KEY idx_pr_date (date),
  KEY idx_pr_settlement_mode (settlement_mode),
  CONSTRAINT purchase_returns_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
  CONSTRAINT purchase_returns_purchase_invoice_id_fk FOREIGN KEY (purchase_invoice_id) REFERENCES purchase_invoices (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS purchase_return_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  purchase_return_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  batch VARCHAR(255) NULL,
  expiry DATE NULL,
  pack_size INT NOT NULL DEFAULT 0,
  pack_purchased_quantity INT NOT NULL DEFAULT 0,
  return_pack_quantity INT NOT NULL DEFAULT 0,
  return_unit_quantity INT NOT NULL DEFAULT 0,
  pack_purchase_price DECIMAL(15,2) NOT NULL DEFAULT 0,
  unit_purchase_price DECIMAL(15,2) NOT NULL DEFAULT 0,
  item_discount_percentage DECIMAL(15,2) NULL DEFAULT 0,
  sub_total DECIMAL(15,2) NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_pri_purchase_return_id (purchase_return_id),
  KEY idx_pri_product_id (product_id),
  CONSTRAINT purchase_return_items_purchase_return_id_fk FOREIGN KEY (purchase_return_id) REFERENCES purchase_returns (id) ON DELETE CASCADE,
  CONSTRAINT purchase_return_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================ Phase 2: payments, ledgers, stock adjustments, drafts ============================
CREATE TABLE IF NOT EXISTS payments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  payment_number VARCHAR(50) NOT NULL,
  party_type ENUM('customer','supplier') NOT NULL,
  party_id BIGINT UNSIGNED NOT NULL,
  payment_date DATE NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  allocated_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  unapplied_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
  reference VARCHAR(100) NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'posted',
  notes TEXT NULL,
  idempotency_key VARCHAR(100) NULL,
  idempotency_payload_hash VARCHAR(64) NULL,
  created_by_id BIGINT UNSIGNED NULL,
  reversed_at DATETIME NULL,
  reversed_by_id BIGINT UNSIGNED NULL,
  reversal_reason TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  cheque_number VARCHAR(100) NULL,
  bank_name VARCHAR(150) NULL,
  cheque_date DATE NULL,
  cheque_status VARCHAR(30) NULL,
  cleared_at DATETIME NULL,
  bounced_at DATETIME NULL,
  account_id BIGINT UNSIGNED NULL,
  terminal_id BIGINT UNSIGNED NULL,
  KEY idx_payments_terminal_id (terminal_id),
  UNIQUE KEY payments_payment_number_unique (payment_number),
  UNIQUE KEY payments_idempotency_key_unique (idempotency_key),
  KEY payments_party_id_index (party_id),
  KEY payments_payment_date_index (payment_date),
  KEY payments_status_index (status),
  KEY payments_created_by_id_index (created_by_id),
  KEY payments_reversed_by_id_index (reversed_by_id),
  KEY payments_cheque_number_index (cheque_number),
  KEY payments_cheque_date_index (cheque_date),
  KEY payments_cheque_status_index (cheque_status),
  KEY payments_account_id_index (account_id),
  KEY idx_payments_party_date (party_type, party_id, payment_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payment_allocations (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  payment_id BIGINT UNSIGNED NOT NULL,
  invoice_type ENUM('sale_invoice','purchase_invoice') NOT NULL,
  invoice_id BIGINT UNSIGNED NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY payment_allocations_invoice_id_index (invoice_id),
  KEY idx_pa_invoice (invoice_type, invoice_id),
  CONSTRAINT payment_allocations_payment_id_fk FOREIGN KEY (payment_id) REFERENCES payments (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customer_ledgers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  customer_id BIGINT UNSIGNED NOT NULL,
  sale_invoice_id BIGINT UNSIGNED NULL,
  entry_date DATE NOT NULL,
  posted_number VARCHAR(255) NULL,
  invoice_number VARCHAR(255) NULL,
  invoice_total DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_received DECIMAL(15,2) NOT NULL DEFAULT 0,
  balance_remaining DECIMAL(15,2) NOT NULL DEFAULT 0,
  description VARCHAR(255) NULL,
  is_manual TINYINT(1) NOT NULL DEFAULT 0,
  entry_type ENUM('invoice','payment','manual') NOT NULL DEFAULT 'invoice',
  credited_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  payment_ref VARCHAR(255) NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  payment_id BIGINT UNSIGNED NULL,
  due_date DATE NULL,
  payment_method VARCHAR(32) NULL,
  account_id BIGINT UNSIGNED NULL,
  treasury_posted_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  cash_effect TINYINT(1) NOT NULL DEFAULT 0,
  money_direction VARCHAR(16) NOT NULL DEFAULT 'received',
  KEY customer_ledgers_entry_date_index (entry_date),
  KEY customer_ledgers_posted_number_index (posted_number),
  KEY customer_ledgers_invoice_number_index (invoice_number),
  KEY customer_ledgers_entry_type_index (entry_type),
  KEY customer_ledgers_payment_id_index (payment_id),
  KEY idx_cl_customer_date (customer_id, entry_date),
  UNIQUE KEY uniq_customer_invoice (customer_id, sale_invoice_id),
  CONSTRAINT customer_ledgers_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT customer_ledgers_sale_invoice_id_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS supplier_ledgers (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  purchase_invoice_id BIGINT UNSIGNED NULL,
  entry_date DATE NOT NULL,
  posted_number VARCHAR(255) NULL,
  invoice_number VARCHAR(255) NULL,
  invoice_total DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_paid DECIMAL(15,2) NOT NULL DEFAULT 0,
  debited_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  credit_remaining DECIMAL(15,2) NOT NULL DEFAULT 0,
  description VARCHAR(255) NULL,
  payment_ref VARCHAR(255) NULL,
  entry_type ENUM('invoice','payment','manual') NOT NULL DEFAULT 'invoice',
  is_manual TINYINT(1) NOT NULL DEFAULT 0,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  payment_id BIGINT UNSIGNED NULL,
  due_date DATE NULL,
  payment_method VARCHAR(32) NULL,
  account_id BIGINT UNSIGNED NULL,
  treasury_posted_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  cash_effect TINYINT(1) NOT NULL DEFAULT 0,
  KEY supplier_ledgers_entry_date_index (entry_date),
  KEY supplier_ledgers_posted_number_index (posted_number),
  KEY supplier_ledgers_invoice_number_index (invoice_number),
  KEY supplier_ledgers_payment_id_index (payment_id),
  KEY idx_sl_supplier_date (supplier_id, entry_date),
  UNIQUE KEY uniq_supplier_invoice (supplier_id, purchase_invoice_id),
  CONSTRAINT supplier_ledgers_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
  CONSTRAINT supplier_ledgers_purchase_invoice_id_fk FOREIGN KEY (purchase_invoice_id) REFERENCES purchase_invoices (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS stock_adjustment_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  stock_adjustment_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  batch_number VARCHAR(255) NULL,
  expiry DATE NULL,
  pack_size DECIMAL(18,3) NULL,
  previous_qty DECIMAL(18,3) NOT NULL DEFAULT 0,
  actual_qty DECIMAL(18,3) NOT NULL DEFAULT 0,
  diff_qty DECIMAL(18,3) NOT NULL DEFAULT 0,
  unit_purchase_price DECIMAL(18,4) NOT NULL DEFAULT 0,
  worth_adjusted DECIMAL(18,2) NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY stock_adjustment_items_stock_adjustment_id_index (stock_adjustment_id),
  KEY idx_sai_product_batch (product_id, batch_number),
  CONSTRAINT stock_adjustment_items_stock_adjustment_id_fk FOREIGN KEY (stock_adjustment_id) REFERENCES stock_adjustments (id) ON DELETE CASCADE,
  CONSTRAINT stock_adjustment_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS invoice_drafts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  uuid VARCHAR(36) NOT NULL,
  user_id BIGINT UNSIGNED NULL,
  type VARCHAR(32) NOT NULL,
  title VARCHAR(255) NULL,
  party_name VARCHAR(255) NULL,
  total_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  items_count INT UNSIGNED NOT NULL DEFAULT 0,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  payload JSON NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  posted_invoice_id BIGINT UNSIGNED NULL,
  posted_invoice_type VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  UNIQUE KEY invoice_drafts_uuid_unique (uuid),
  KEY invoice_drafts_type_index (type),
  KEY invoice_drafts_status_index (status),
  KEY invoice_drafts_posted_invoice_id_index (posted_invoice_id),
  KEY idx_drafts_user_type_status (user_id, type, status),
  CONSTRAINT invoice_drafts_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS customer_whole_sale_prices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  customer_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  pack_price DECIMAL(15,2) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY customer_whole_sale_prices_customer_id_product_id_unique (customer_id, product_id),
  CONSTRAINT customer_whole_sale_prices_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT customer_whole_sale_prices_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================ Phase 3 — Accounting / expenses ============================
-- Merged from schema-p3-accounting.sql (accounts, chart_of_accounts, journal_entries, tax_rates, expenses).
-- Karobar-App Phase 3 — Accounting / financial accounts / expenses schema.
-- Idempotent fragment: CREATE TABLE IF NOT EXISTS + INSERT IGNORE seeds.
-- Port of Laravel migrations:
--   2026_10_23_000008_create_financial_accounts_tables.php
--   2026_10_23_000009_add_code_and_icon_to_accounts_table.php
--   2026_10_23_000010_create_expenses_and_categories_tables.php
--   2026_10_29_000001_create_accounting_and_tax_engine_tables.php
-- Apply: mysql -uroot --socket=/var/run/mysqld/mysqld.sock karobar < server/schema-p3-accounting.sql
-- NOTE: expenses.cash_drawer_session_id has NO foreign key — the
-- cash_drawer_sessions table belongs to the (not yet ported) cash-drawer
-- module, so the column is a plain nullable BIGINT until that lands.

CREATE TABLE IF NOT EXISTS accounts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  type VARCHAR(50) NOT NULL DEFAULT 'bank',
  code VARCHAR(50) NULL,
  icon VARCHAR(50) NULL,
  color VARCHAR(50) NULL,
  bank_name VARCHAR(100) NULL,
  account_number VARCHAR(100) NULL,
  opening_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
  current_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  -- Exactly one default Cash in Hand account (Lane A, 2026-12-12): the
  -- generated guard is 'cash' only for type='cash' AND is_default=1 and
  -- NULL otherwise, so the unique key admits one default cash row and
  -- any number of other accounts. Existing DBs get this via
  -- migrations/2026-12-12-duplicate-cash-in-hand-merge.sql (merge first).
  default_cash_guard VARCHAR(20) GENERATED ALWAYS AS (CASE WHEN type = 'cash' AND is_default = 1 THEN 'cash' ELSE NULL END) STORED,
  KEY accounts_type_index (type),
  KEY accounts_code_index (code),
  KEY accounts_is_active_index (is_active),
  KEY accounts_is_default_index (is_default),
  UNIQUE KEY accounts_default_cash_unique (default_cash_guard)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS account_transactions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  account_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NULL,
  type VARCHAR(50) NOT NULL,
  amount DECIMAL(15,2) NOT NULL,
  balance_after DECIMAL(15,2) NOT NULL DEFAULT 0,
  reference_type VARCHAR(100) NULL,
  reference_id BIGINT UNSIGNED NULL,
  description VARCHAR(255) NULL,
  transaction_date DATETIME NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  terminal_id BIGINT UNSIGNED NULL,
  channel VARCHAR(20) NULL,
  KEY idx_account_transactions_terminal_id (terminal_id),
  KEY account_transactions_type_index (type),
  KEY account_transactions_reference_id_index (reference_id),
  KEY account_transactions_transaction_date_index (transaction_date),
  KEY account_transactions_account_date_index (account_id, transaction_date),
  KEY account_transactions_reference_index (reference_type, reference_id),
  CONSTRAINT account_transactions_account_id_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE,
  CONSTRAINT account_transactions_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS chart_of_accounts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(30) NOT NULL,
  name VARCHAR(150) NOT NULL,
  account_type VARCHAR(30) NOT NULL,
  sub_type VARCHAR(50) NULL,
  normal_balance VARCHAR(10) NOT NULL DEFAULT 'debit',
  system_key VARCHAR(60) NULL,
  opening_balance DECIMAL(15,2) NOT NULL DEFAULT 0,
  is_system TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  description VARCHAR(500) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY chart_of_accounts_code_unique (code),
  UNIQUE KEY chart_of_accounts_system_key_unique (system_key),
  KEY chart_of_accounts_account_type_index (account_type),
  KEY chart_of_accounts_sub_type_index (sub_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS journal_entries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  entry_number VARCHAR(50) NOT NULL,
  entry_date DATE NOT NULL,
  reference_type VARCHAR(50) NOT NULL DEFAULT 'manual',
  reference_number VARCHAR(100) NULL,
  account_id BIGINT UNSIGNED NULL,
  description VARCHAR(500) NOT NULL,
  total_debit DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_credit DECIMAL(15,2) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'posted',
  created_by BIGINT UNSIGNED NULL,
  reversed_by BIGINT UNSIGNED NULL,
  reversed_at DATETIME NULL,
  reversal_reason VARCHAR(500) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  terminal_id BIGINT UNSIGNED NULL,
  KEY idx_journal_entries_terminal_id (terminal_id),
  UNIQUE KEY journal_entries_entry_number_unique (entry_number),
  KEY journal_entries_entry_date_index (entry_date),
  KEY journal_entries_reference_type_index (reference_type),
  KEY journal_entries_account_id_index (account_id),
  KEY journal_entries_status_index (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS journal_entry_lines (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  journal_entry_id BIGINT UNSIGNED NOT NULL,
  chart_of_account_id BIGINT UNSIGNED NOT NULL,
  party_type VARCHAR(30) NULL,
  party_id BIGINT UNSIGNED NULL,
  description VARCHAR(300) NULL,
  debit DECIMAL(15,2) NOT NULL DEFAULT 0,
  credit DECIMAL(15,2) NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY journal_entry_lines_coa_entry_index (chart_of_account_id, journal_entry_id),
  CONSTRAINT journal_entry_lines_journal_entry_id_fk FOREIGN KEY (journal_entry_id) REFERENCES journal_entries (id) ON DELETE CASCADE,
  CONSTRAINT journal_entry_lines_chart_of_account_id_fk FOREIGN KEY (chart_of_account_id) REFERENCES chart_of_accounts (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS tax_rates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  code VARCHAR(40) NOT NULL,
  rate DECIMAL(8,2) NOT NULL DEFAULT 0,
  type VARCHAR(30) NOT NULL DEFAULT 'both',
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  description VARCHAR(300) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY tax_rates_code_unique (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS expense_categories (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  code VARCHAR(50) NULL,
  description TEXT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY expense_categories_code_unique (code),
  KEY expense_categories_is_active_index (is_active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS expenses (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  expense_number VARCHAR(50) NOT NULL,
  expense_category_id BIGINT UNSIGNED NOT NULL,
  account_id BIGINT UNSIGNED NULL,
  user_id BIGINT UNSIGNED NULL,
  cash_drawer_session_id BIGINT UNSIGNED NULL,
  amount DECIMAL(15,2) NOT NULL,
  date DATE NOT NULL,
  payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
  reference_number VARCHAR(100) NULL,
  payee VARCHAR(255) NULL,
  description TEXT NULL,
  receipt_path VARCHAR(500) NULL,
  is_recurring TINYINT(1) NOT NULL DEFAULT 0,
  recurring_frequency VARCHAR(50) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  deleted_at DATETIME NULL,
  terminal_id BIGINT UNSIGNED NULL,
  KEY idx_expenses_terminal_id (terminal_id),
  UNIQUE KEY expenses_expense_number_unique (expense_number),
  KEY expenses_expense_number_index (expense_number),
  KEY expenses_date_category_index (date, expense_category_id),
  KEY expenses_payment_method_date_index (payment_method, date),
  CONSTRAINT expenses_expense_category_id_fk FOREIGN KEY (expense_category_id) REFERENCES expense_categories (id) ON DELETE CASCADE,
  CONSTRAINT expenses_account_id_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
  CONSTRAINT expenses_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---- Idempotent seeds (mirrors the Laravel migrations) ----

-- Default Cash in Hand (Drawer) account, only when the table is empty.
INSERT INTO accounts (name, type, code, icon, color, bank_name, account_number, opening_balance, current_balance, is_active, is_default, notes, created_at, updated_at)
SELECT 'Cash in Hand (Drawer)', 'cash', 'cash_drawer', 'drawer', '#10b981', NULL, NULL, 0, 0, 1, 1, 'Primary cash counter / drawer balance', NOW(), NOW()
FROM DUAL
WHERE NOT EXISTS (SELECT 1 FROM accounts);

-- Standard Chart of Accounts (2026_10_29_000001).
INSERT IGNORE INTO chart_of_accounts (code, name, account_type, sub_type, normal_balance, system_key, opening_balance, is_system, is_active, description, created_at, updated_at) VALUES
('1010', 'Cash & Bank Equivalents (Treasury)', 'asset', 'cash_bank', 'debit', 'cash_and_banks', 0, 1, 1, 'Cash in hand, active drawers, commercial bank accounts, and mobile wallets', NOW(), NOW()),
('1200', 'Accounts Receivable (Trade Debtors)', 'asset', 'accounts_receivable', 'debit', 'accounts_receivable', 0, 1, 1, 'Receivable balances due from credit customers', NOW(), NOW()),
('1300', 'Merchandise Inventory (Stock-on-Hand)', 'asset', 'inventory', 'debit', 'merchandise_inventory', 0, 1, 1, 'On-hand product inventory valued at weighted-average cost', NOW(), NOW()),
('1400', 'Input Tax Receivable (Purchase GST/VAT)', 'asset', 'tax_receivable', 'debit', 'input_tax_receivable', 0, 1, 1, 'Input sales tax / VAT paid on supplier purchases claimable against output tax', NOW(), NOW()),
('1500', 'Prepayments & Supplier Advances', 'asset', 'current_asset', 'debit', 'supplier_advances', 0, 0, 1, 'Advance payments, security deposits, and prepaid store expenses', NOW(), NOW()),
('1600', 'Store Equipment, Fixtures & Fixed Assets', 'asset', 'fixed_asset', 'debit', 'fixed_assets', 0, 0, 1, 'Shelving, refrigerators, generators, POS hardware, and vehicles', NOW(), NOW()),
('2100', 'Accounts Payable (Trade Creditors)', 'liability', 'accounts_payable', 'credit', 'accounts_payable', 0, 1, 1, 'Payable balances owed to pharmaceutical & wholesale suppliers', NOW(), NOW()),
('2200', 'Output Tax Payable (Sales GST/VAT)', 'liability', 'tax_payable', 'credit', 'output_tax_payable', 0, 1, 1, 'Output GST / VAT collected on customer sales invoices', NOW(), NOW()),
('2300', 'Withholding Tax (WHT) & Statutory Dues Payable', 'liability', 'tax_payable', 'credit', 'withholding_tax_payable', 0, 0, 1, 'Withholding tax deducted on supplier payments and statutory obligations', NOW(), NOW()),
('2400', 'Accrued Expenses & Short-Term Liabilities', 'liability', 'current_liability', 'credit', 'accrued_liabilities', 0, 0, 1, 'Unpaid utility bills, rent accruals, and customer credit notes', NOW(), NOW()),
('3100', 'Owner''s Capital & Opening Equity Reserve', 'equity', 'equity', 'credit', 'owners_capital', 0, 1, 1, 'Owner capital contributions and opening inventory/treasury equity reserve', NOW(), NOW()),
('3200', 'Owner''s Drawings & Distributions', 'equity', 'equity', 'debit', 'owners_drawings', 0, 0, 1, 'Personal withdrawals and profit distributions to owners/partners', NOW(), NOW()),
('3300', 'Retained Earnings & Cumulative Net Income', 'equity', 'equity', 'credit', 'retained_earnings', 0, 1, 1, 'Accumulated net operating earnings retained in the business', NOW(), NOW()),
('4100', 'Gross Sales Revenue (Retail & Wholesale)', 'revenue', 'sales_revenue', 'credit', 'gross_sales_revenue', 0, 1, 1, 'Gross revenue from retail counter and wholesale distribution sales', NOW(), NOW()),
('4200', 'Sales Returns & Allowances (Contra-Revenue)', 'revenue', 'contra_revenue', 'debit', 'sales_returns', 0, 1, 1, 'Merchandise returned by customers (net of tax)', NOW(), NOW()),
('4300', 'Sales Discounts Allowed (Contra-Revenue)', 'revenue', 'contra_revenue', 'debit', 'sales_discounts', 0, 1, 1, 'Line-item and invoice-level promotional/trade discounts granted to customers', NOW(), NOW()),
('4400', 'Other Operating Income & Supplier Rebates', 'revenue', 'other_income', 'credit', 'other_income', 0, 0, 1, 'Purchase trade discounts, supplier rebates, and miscellaneous income', NOW(), NOW()),
('5100', 'Cost of Goods Sold (COGS)', 'expense', 'cogs', 'debit', 'cost_of_goods_sold', 0, 1, 1, 'Direct inventory cost of items sold (net of returned item cost)', NOW(), NOW()),
('5200', 'Inventory Shrinkage, Quarantine & Expiry Write-Offs', 'expense', 'cogs', 'debit', 'inventory_shrinkage', 0, 1, 1, 'Expired batch disposals, quarantine write-offs, and negative stocktake variances', NOW(), NOW()),
('5300', 'Store Operating & Administrative Expenses (OpEx)', 'expense', 'operating_expense', 'debit', 'operating_expenses', 0, 1, 1, 'Rent, salaries, electricity, delivery fuel, and general store expenses', NOW(), NOW()),
('5400', 'Depreciation & Amortization Expense', 'expense', 'operating_expense', 'debit', 'depreciation_expense', 0, 0, 1, 'Periodic depreciation of store equipment, fixtures, and vehicles', NOW(), NOW());

-- Standard statutory tax rates (2026_10_29_000001).
INSERT IGNORE INTO tax_rates (name, code, rate, type, is_default, is_active, description, created_at, updated_at) VALUES
('Standard GST / VAT (18%)', 'GST-18', 18.00, 'both', 1, 1, 'Standard statutory General Sales Tax (18%)', NOW(), NOW()),
('Standard GST (17%)', 'GST-17', 17.00, 'both', 0, 1, 'Standard Sales Tax 17%', NOW(), NOW()),
('Reduced Retail / Pharma Tax (5%)', 'GST-5', 5.00, 'both', 0, 1, 'Reduced statutory tax rate (5%)', NOW(), NOW()),
('Further Tax - Unregistered Buyer (4%)', 'FT-4', 4.00, 'sales', 0, 1, 'Further tax on wholesale supplies to unregistered persons', NOW(), NOW()),
('Advance / Withholding Tax u/s 236G/H (1%)', 'WHT-1', 1.00, 'withholding', 0, 1, 'Advance withholding tax on distribution / retail supplies', NOW(), NOW()),
('Zero-Rated / Essential Medicine (0%)', 'ZERO-0', 0.00, 'both', 0, 1, 'Zero-rated / Essential pharmaceutical or grocery supplies', NOW(), NOW());

-- Default expense categories (2026_10_23_000010).
INSERT IGNORE INTO expense_categories (name, code, description, is_active, created_at, updated_at) VALUES
('Shop / Premises Rent', 'rent', 'Store, shop, warehouse or premises rent', 1, NOW(), NOW()),
('Salaries & Staff Wages', 'salaries', 'Staff monthly salaries, commission, and daily wages', 1, NOW(), NOW()),
('Electricity & Utilities', 'utilities', 'WAPDA / K-Electric, Sui Gas, Water, and utility bills', 1, NOW(), NOW()),
('Generator & Fuel', 'fuel', 'Petrol/diesel for generator, delivery bikes, or UPS', 1, NOW(), NOW()),
('Tea & Refreshments (Kharcha)', 'refreshments', 'Daily staff tea, customer hospitality, and store petty cash', 1, NOW(), NOW()),
('Maintenance & Repairs', 'maintenance', 'AC servicing, electrical, furniture, shop fixtures repairs', 1, NOW(), NOW()),
('Packaging & Bags', 'packaging', 'Shopping shopper bags, medicine covers, cartons, tape', 1, NOW(), NOW()),
('Delivery, Courier & Carriage', 'delivery', 'Delivery boy fuel, local cargo, courier charges', 1, NOW(), NOW()),
('Printing & Office Supplies', 'stationery', 'Thermal paper rolls, invoice pads, stationery, cleaning items', 1, NOW(), NOW()),
('Licenses, Taxes & Fees', 'licenses', 'Drug license renewal, trade license, municipal taxes', 1, NOW(), NOW()),
('Bank & POS Card Charges', 'bank_charges', 'Bank transaction fees, POS machine merchant swipe charges', 1, NOW(), NOW()),
('Marketing & Signboards', 'marketing', 'Shop signboards, banners, social media promotions', 1, NOW(), NOW()),
('Miscellaneous / General', 'miscellaneous', 'Other general operational and ad-hoc business expenses', 1, NOW(), NOW());

-- ============================ Phase 3 — HR & payroll ============================
-- Merged from schema-p3-hr-orders.sql (employees, attendances, advances, payroll runs/items).
-- Phase 3 HR & Payroll tables — port of
-- database/migrations/2026_10_29_000002_create_hr_payroll_and_commissions_tables.php
-- Idempotent (CREATE TABLE IF NOT EXISTS). Applies to the `karobar` DB.
-- NOTE: the migration also adds `salesman_id` to sale_invoices; that column
-- already exists in this database, so it is not included here.
-- NOTE: there is no `commissions` table in Laravel — commissions are computed
-- on the fly from sale_invoices (see src/routes/hr.js).
-- NOTE: purchase_orders / returns tables are NOT included here; they already exist.

CREATE TABLE IF NOT EXISTS employees (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_code VARCHAR(40) NOT NULL,
  user_id BIGINT UNSIGNED NULL,
  name VARCHAR(150) NOT NULL,
  phone VARCHAR(50) NULL,
  email VARCHAR(150) NULL,
  cnic VARCHAR(50) NULL,
  address VARCHAR(500) NULL,
  department VARCHAR(100) NOT NULL DEFAULT 'Sales & Counter',
  designation VARCHAR(100) NOT NULL DEFAULT 'Sales Associate',
  employment_type VARCHAR(40) NOT NULL DEFAULT 'full_time',
  joining_date DATE NULL,
  shift_name VARCHAR(80) NOT NULL DEFAULT 'Regular Shift',
  shift_start VARCHAR(10) NOT NULL DEFAULT '09:00',
  shift_end VARCHAR(10) NOT NULL DEFAULT '18:00',
  working_days_per_month SMALLINT UNSIGNED NOT NULL DEFAULT 26,
  basic_salary DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  default_allowances DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  hourly_overtime_rate DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  commission_type VARCHAR(40) NOT NULL DEFAULT 'none',
  commission_rate DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  monthly_sales_target DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  target_bonus_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  payment_method VARCHAR(30) NOT NULL DEFAULT 'cash',
  bank_name VARCHAR(120) NULL,
  bank_account_number VARCHAR(100) NULL,
  advance_balance DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  status VARCHAR(30) NOT NULL DEFAULT 'active',
  notes TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY employees_employee_code_unique (employee_code),
  KEY employees_user_id_index (user_id),
  KEY employees_department_index (department),
  KEY employees_status_index (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS employee_attendances (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  employee_id BIGINT UNSIGNED NOT NULL,
  date DATE NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'present',
  check_in VARCHAR(10) NULL,
  check_out VARCHAR(10) NULL,
  late_minutes INT UNSIGNED NOT NULL DEFAULT 0,
  overtime_hours DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  fine_amount DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  notes VARCHAR(300) NULL,
  recorded_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY employee_attendances_employee_id_date_unique (employee_id, date),
  KEY employee_attendances_date_index (date),
  KEY employee_attendances_status_index (status),
  CONSTRAINT employee_attendances_employee_id_fk FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS employee_advances (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  advance_number VARCHAR(50) NOT NULL,
  employee_id BIGINT UNSIGNED NOT NULL,
  type VARCHAR(30) NOT NULL DEFAULT 'advance',
  amount DECIMAL(15,2) NOT NULL,
  balance_after DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  date DATE NOT NULL,
  payment_method VARCHAR(30) NOT NULL DEFAULT 'cash',
  account_id BIGINT UNSIGNED NULL,
  payroll_item_id BIGINT UNSIGNED NULL,
  reference_number VARCHAR(100) NULL,
  description VARCHAR(400) NULL,
  created_by BIGINT UNSIGNED NULL,
  payment_source VARCHAR(30) NULL,
  deleted_at DATETIME NULL,
  deleted_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY employee_advances_advance_number_unique (advance_number),
  KEY employee_advances_type_index (type),
  KEY employee_advances_date_index (date),
  KEY employee_advances_account_id_index (account_id),
  KEY employee_advances_payroll_item_id_index (payroll_item_id),
  KEY idx_employee_advances_employee_date (employee_id, date),
  KEY idx_employee_advances_reference_number (reference_number),
  CONSTRAINT employee_advances_employee_id_fk FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_runs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  run_number VARCHAR(50) NOT NULL,
  period_month VARCHAR(7) NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'draft',
  total_basic DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_allowances DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_overtime DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_commissions DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_bonuses DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_deductions DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_advance_deductions DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_net_payable DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_paid DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  notes TEXT NULL,
  generated_by BIGINT UNSIGNED NULL,
  paid_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY payroll_runs_run_number_unique (run_number),
  UNIQUE KEY payroll_runs_period_month_unique (period_month),
  KEY payroll_runs_status_index (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payroll_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  payroll_run_id BIGINT UNSIGNED NOT NULL,
  employee_id BIGINT UNSIGNED NOT NULL,
  working_days SMALLINT UNSIGNED NOT NULL DEFAULT 26,
  present_days SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  absent_days SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  late_days SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  half_days SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  leave_days SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  overtime_hours DECIMAL(6,2) NOT NULL DEFAULT 0.00,
  basic_salary DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  allowances DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  overtime_pay DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  sales_invoices_count INT UNSIGNED NOT NULL DEFAULT 0,
  sales_volume DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  sales_gross_profit DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  sales_commission DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  target_bonus DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  other_bonus DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  gross_earnings DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  absence_deduction DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  late_or_fine_deduction DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  advance_deduction DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  other_deduction DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  total_deductions DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  net_payable DECIMAL(15,2) NOT NULL DEFAULT 0.00,
  payment_status VARCHAR(30) NOT NULL DEFAULT 'unpaid',
  payment_method VARCHAR(30) NULL,
  account_id BIGINT UNSIGNED NULL,
  expense_id BIGINT UNSIGNED NULL,
  paid_at DATETIME NULL,
  notes VARCHAR(400) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY payroll_items_payroll_run_id_employee_id_unique (payroll_run_id, employee_id),
  KEY payroll_items_payment_status_index (payment_status),
  KEY idx_payroll_items_employee_id (employee_id),
  CONSTRAINT payroll_items_payroll_run_id_fk FOREIGN KEY (payroll_run_id) REFERENCES payroll_runs (id) ON DELETE CASCADE,
  CONSTRAINT payroll_items_employee_id_fk FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================ Phase 3 — Operations ============================
-- Merged from schema-p3-ops.sql (cash drawer, stocktake, disposals, backups, barcodes, document histories).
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
  user_id BIGINT UNSIGNED NULL,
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
  terminal_id BIGINT UNSIGNED NULL,
  KEY idx_cash_drawer_sessions_terminal_id (terminal_id),
  PRIMARY KEY (id),
  KEY idx_cash_drawer_sessions_user_id (user_id),
  KEY idx_cash_drawer_sessions_opened_at (opened_at),
  KEY idx_cash_drawer_sessions_closed_at (closed_at),
  KEY idx_cash_drawer_sessions_status (status),
  CONSTRAINT fk_cash_drawer_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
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
  terminal_id BIGINT UNSIGNED NULL,
  KEY idx_cash_drawer_transactions_terminal_id (terminal_id),
  PRIMARY KEY (id),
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
  KEY idx_stocktake_items_product_batch (product_id, batch_number),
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

-- ---------- backup_encryption (Phase 1 encrypted backups, opt-in) ----------
CREATE TABLE IF NOT EXISTS backup_encryption (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  enabled TINYINT(1) NOT NULL DEFAULT 0,
  pending TINYINT(1) NOT NULL DEFAULT 0,
  key_id VARCHAR(64) NULL,
  mk_by_password TEXT NULL,
  mk_by_recovery TEXT NULL,
  mk_by_machine TEXT NULL,
  password_set_at TEXT NULL,
  recovery_created_at TEXT NULL,
  confirmed_at TEXT NULL,
  last_encrypted_backup_at TEXT NULL,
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

-- ---------- Phase A parity: Trade Schemes ----------
CREATE TABLE IF NOT EXISTS trade_schemes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  scheme_type VARCHAR(50) NOT NULL DEFAULT 'ratio',
  target_type VARCHAR(50) NOT NULL DEFAULT 'product',
  target_id BIGINT UNSIGNED NOT NULL,
  bonus_type VARCHAR(50) NOT NULL DEFAULT 'pack',
  customer_id BIGINT UNSIGNED NULL,
  sale_type VARCHAR(50) NOT NULL DEFAULT 'all',
  start_date DATE NULL,
  end_date DATE NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  priority INT NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_trade_schemes_active_dates (is_active, start_date, end_date),
  KEY idx_trade_schemes_target (target_type, target_id),
  KEY idx_trade_schemes_customer (customer_id),
  KEY idx_trade_schemes_priority (priority)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS trade_scheme_slabs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  trade_scheme_id BIGINT UNSIGNED NOT NULL,
  min_qty DECIMAL(15,3) NOT NULL,
  max_qty DECIMAL(15,3) NULL,
  bonus_qty DECIMAL(15,3) NOT NULL,
  bonus_product_id BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_trade_scheme_slabs_scheme (trade_scheme_id, min_qty),
  CONSTRAINT fk_trade_scheme_slabs_scheme
    FOREIGN KEY (trade_scheme_id) REFERENCES trade_schemes (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Phase A parity: Operator PINs ----------
CREATE TABLE IF NOT EXISTS operator_pins (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  owner_type ENUM('user','employee') NOT NULL,
  owner_id BIGINT UNSIGNED NOT NULL,
  module VARCHAR(50) NOT NULL DEFAULT 'all',
  pin_hash VARCHAR(255) NOT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY operator_pins_owner_module_unique (owner_type, owner_id, module),
  KEY operator_pins_module_index (module)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Phase A parity: Customer regular items (Make Regular Customer) ----------
CREATE TABLE IF NOT EXISTS customer_regular_items (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  customer_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  pack_quantity INT NOT NULL DEFAULT 0,
  unit_quantity INT NOT NULL DEFAULT 1,
  dosage_notes VARCHAR(255) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY idx_cri_customer_id (customer_id),
  KEY idx_cri_product_id (product_id),
  CONSTRAINT customer_regular_items_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT customer_regular_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS fbr_sync_queue (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  document_type VARCHAR(255) NOT NULL,
  document_id BIGINT UNSIGNED NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'queued',
  attempts INT NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  payload JSON NULL,
  fbr_invoice_number VARCHAR(255) NULL,
  response TEXT NULL,
  synced_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY fbr_sync_queue_document_unique (document_type, document_id),
  KEY fbr_sync_queue_status_index (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ---------- Supplier Product Positions ----------
CREATE TABLE IF NOT EXISTS supplier_product_positions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  supplier_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  position INT NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_supplier_product_pos (supplier_id, product_id),
  KEY idx_spp_supplier_pos (supplier_id, position)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;


-- ---------- Cold Chain Logs & Document Sequences ----------
CREATE TABLE IF NOT EXISTS cold_chain_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  product_id BIGINT UNSIGNED NULL,
  batch_id BIGINT UNSIGNED NULL,
  temperature DECIMAL(6,2) NULL,
  recorded_at DATETIME NULL,
  notes TEXT NULL,
  user_id BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ccl_product (product_id),
  KEY idx_ccl_recorded (recorded_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS document_sequences (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  prefix VARCHAR(32) NOT NULL,
  last_number BIGINT UNSIGNED NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_doc_seq_prefix (prefix)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Optimization indexes (2026-12-04, measured on the 84 MB real DB) — see
-- schema.sqlite.sql for the rationale per index.
CREATE INDEX idx_si_date_cover ON sale_invoices (date, status, gross_amount, item_discount, discount_amount, tax_amount, total);
CREATE INDEX idx_sii_cogs ON sale_invoice_items (sale_invoice_id, product_id, quantity, bonus, cost_price_snapshot, sub_total);
CREATE INDEX idx_stocktake_items_session_status ON stocktake_items (stocktake_session_id, status);
CREATE INDEX idx_products_stock_value ON products (quantity, avg_price, unit_purchase_price, pack_purchase_price, pack_size);
CREATE INDEX idx_batches_product_expiry ON batches (product_id, batch_number, expiry_date);
CREATE INDEX idx_jel_entry ON journal_entry_lines (journal_entry_id, id);

-- WhatsApp CRM Phase 1 (2026-12-07): minimal store (see
-- migrations/2026-12-07-whatsapp-phase1.sql for the same tables).
CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'connected',
  connected_at TIMESTAMP NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_accounts_shop_phone_unique (shop_id, phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  profile_photo_path VARCHAR(255) NULL,
  unread_count INT NOT NULL DEFAULT 0,
  last_read_at BIGINT NULL,
  last_read_message_id BIGINT NULL,
  archived INT NOT NULL DEFAULT 0,
  pinned_at BIGINT NULL,
  mute_end_time BIGINT NULL,
  automation_paused INT NOT NULL DEFAULT 0,
  automation_paused_at DATETIME NULL,
  linked_customer_id BIGINT UNSIGNED NULL,
  blocked TINYINT(1) NOT NULL DEFAULT 0,
  disappearing_seconds INT NULL,
  remote_jid VARCHAR(128) NULL,
  is_group TINYINT(1) NOT NULL DEFAULT 0,
  is_status TINYINT(1) NOT NULL DEFAULT 0,
  last_body TEXT NULL,
  last_message_type VARCHAR(32) NULL,
  last_direction VARCHAR(16) NULL,
  last_status VARCHAR(32) NULL,
  last_message_timestamp BIGINT NULL,
  last_message_id BIGINT NULL,
  message_count INT NOT NULL DEFAULT 0,
  inbound_count INT NOT NULL DEFAULT 0,
  has_messages TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_contacts_shop_phone_unique (shop_id, phone),
  KEY whatsapp_contacts_customer_idx (linked_customer_id),
  CONSTRAINT whatsapp_contacts_customer_fk FOREIGN KEY (linked_customer_id) REFERENCES customers (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NULL,
  remote_jid VARCHAR(128) NOT NULL,
  phone VARCHAR(32) NOT NULL DEFAULT '',
  direction VARCHAR(16) NOT NULL DEFAULT 'inbound',
  message_type VARCHAR(32) NOT NULL DEFAULT 'text',
  body TEXT NULL,
  media_path VARCHAR(512) NULL,
  media_mime VARCHAR(128) NULL,
  media_size BIGINT UNSIGNED NULL,
  media_name VARCHAR(255) NULL,
  message_timestamp BIGINT NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'received',
  error VARCHAR(500) NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'live',
  reaction VARCHAR(64) NULL,
  edited_at BIGINT NULL,
  deleted_at BIGINT NULL,
  starred TINYINT(1) NOT NULL DEFAULT 0,
  quoted_provider_id VARCHAR(128) NULL,
  quoted_body TEXT NULL,
  forwarded TINYINT(1) NOT NULL DEFAULT 0,
  view_once TINYINT(1) NOT NULL DEFAULT 0,
  participant_phone VARCHAR(32) NULL,
  participant_jid VARCHAR(128) NULL,
  sender_name VARCHAR(255) NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_messages_provider_id_unique (provider_message_id),
  KEY whatsapp_messages_shop_idx (shop_id),
  KEY whatsapp_messages_phone_ts_idx (phone, message_timestamp),
  KEY whatsapp_messages_remote_jid_idx (remote_jid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS whatsapp_calls (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id BIGINT UNSIGNED NOT NULL DEFAULT 1,
  call_id VARCHAR(128) NOT NULL,
  from_jid VARCHAR(128) NULL, phone VARCHAR(32) NULL,
  direction VARCHAR(16) NOT NULL DEFAULT 'incoming',
  is_video TINYINT(1) NOT NULL DEFAULT 0, is_group TINYINT(1) NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'offer',
  started_at BIGINT NOT NULL DEFAULT 0, ended_at BIGINT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_calls_call_id_unique (call_id),
  KEY whatsapp_calls_started_idx (started_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- WhatsApp product-inquiry automation, Phase A (2026-12-09):
-- deterministic engine store (see
-- migrations/2026-12-09-whatsapp-automation.sql for the same tables).
CREATE TABLE IF NOT EXISTS whatsapp_automation_queue (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id INT NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  message_id INT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NULL,
  lease_token VARCHAR(64) NULL,
  claimed_at DATETIME NULL,
  worker_id VARCHAR(64) NULL,
  error TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY whatsapp_automation_queue_shop_provider_unique (shop_id, provider_message_id),
  KEY whatsapp_automation_queue_status_next_idx (status, next_attempt_at),
  KEY whatsapp_automation_queue_phone_idx (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS whatsapp_automation_log (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  shop_id INT NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NULL,
  phone VARCHAR(32) NOT NULL,
  incoming_message_id INT NULL,
  intent VARCHAR(32) NULL,
  normalized_inquiry TEXT NULL,
  matching_method VARCHAR(32) NULL,
  candidate_product_ids TEXT NULL,
  selected_product_id INT NULL,
  match_decision VARCHAR(32) NULL,
  available_units INT NULL,
  available_packs INT NULL,
  requested_quantity INT NULL,
  requested_packs INT NULL,
  pack_size INT NULL,
  retail_unit_price DECIMAL(10,2) NULL,
  retail_pack_price DECIMAL(10,2) NULL,
  price_source VARCHAR(32) NULL,
  automation_enabled INT NOT NULL DEFAULT 0,
  conversation_paused INT NOT NULL DEFAULT 0,
  decision VARCHAR(32) NOT NULL,
  queue_job_id INT NULL,
  outgoing_message_id INT NULL,
  processing_ms INT NULL,
  error_code VARCHAR(64) NULL,
  error_message TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  KEY whatsapp_automation_log_phone_idx (phone),
  KEY whatsapp_automation_log_provider_idx (provider_message_id),
  KEY whatsapp_automation_log_created_idx (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- WhatsApp product-inquiry automation, Phase A corrective pass 2
-- (2026-12-09): persistent reply rate limit + per-phone dispatch lock
-- (see migrations/2026-12-09-whatsapp-automation-pass2.sql).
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

-- WhatsApp Roman Urdu unknown-token measurement, Phase B2.2-RU Phase 4
-- (2026-12-09): aggregate-only counts, disabled by default (see
-- migrations/2026-12-09-whatsapp-roman-urdu-measurement.sql).
-- One row per (token, week). NEVER message text, phones, customer
-- IDs, message IDs, token sequences or sentence structure. Human
-- review decisions live in the reviews table and NEVER modify the
-- lexicon.
CREATE TABLE IF NOT EXISTS whatsapp_roman_urdu_unknown_tokens (
  shop_id INT NOT NULL DEFAULT 1,
  token VARCHAR(64) NOT NULL,
  period_start DATE NOT NULL,
  token_count INT NOT NULL DEFAULT 0,
  first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (shop_id, token, period_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS whatsapp_roman_urdu_token_reviews (
  token VARCHAR(64) NOT NULL PRIMARY KEY,
  review_status VARCHAR(16) NOT NULL DEFAULT 'new',
  suggested_canonical VARCHAR(64) NULL,
  review_note VARCHAR(255) NULL,
  reviewed_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- WhatsApp conversation follow-up context, Phase B1 (2026-12-09):
-- one durable row per (shop_id, phone) holding the last unambiguously
-- identified product (see
-- migrations/2026-12-09-whatsapp-conversation-context.sql).
CREATE TABLE IF NOT EXISTS whatsapp_conversation_context (
  shop_id INT NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  product_id INT NOT NULL,
  product_name VARCHAR(255) NOT NULL,
  last_inquiry_at INT NOT NULL,
  expires_at INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (shop_id, phone),
  KEY whatsapp_conversation_context_expires_idx (expires_at),
  KEY whatsapp_conversation_context_product_idx (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- WhatsApp pending product-variant selections, Phase B2.2-variant (2026-12-09):
-- one durable row per (shop_id, phone) holding the numbered list the bot
-- just sent (see migrations/2026-12-09-whatsapp-pending-selections.sql).
-- Status is 'pending' | 'expired' only — there is no retained 'selected'
-- state: the claim atomically DELETEs the row.
CREATE TABLE IF NOT EXISTS whatsapp_pending_selections (
  shop_id INT NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  product_ids TEXT NOT NULL,
  display_lines TEXT NOT NULL,
  inquiry TEXT NOT NULL,
  matched_query VARCHAR(255) NULL,
  requested_quantity INT NULL,
  requested_unit VARCHAR(16) NULL,
  requested_unit_word VARCHAR(32) NULL,
  total_candidates INT NOT NULL DEFAULT 0,
  list_message_id INT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  listed_at INT NOT NULL,
  expires_at INT NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (shop_id, phone),
  KEY whatsapp_pending_selections_expires_idx (expires_at),
  KEY whatsapp_pending_selections_status_idx (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- Actor events (multi-terminal Phase 0.3 audit log) ----------
-- Void/cancel, discount/credit override and drawer actions with the
-- acting user + terminal (terminal_id NULL = server/standalone; plain
-- integer, no FK — Phase 1 registry adopts it, history never cascades).
CREATE TABLE IF NOT EXISTS actor_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NULL,
  terminal_id BIGINT UNSIGNED NULL,
  action VARCHAR(60) NOT NULL,
  entity_type VARCHAR(120) NULL,
  entity_id BIGINT UNSIGNED NULL,
  detail JSON NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_actor_events_user_id (user_id),
  KEY idx_actor_events_terminal_id (terminal_id),
  KEY idx_actor_events_entity (entity_type, entity_id),
  KEY idx_actor_events_action (action),
  KEY idx_actor_events_created_at (created_at),
  CONSTRAINT fk_actor_events_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Idempotency records (multi-terminal Phase 0.5) ----------
-- Completed keyed financial mutations, scoped (user, terminal, operation,
-- key); terminal_id 0 = server/standalone. Inserted atomically with the
-- mutation; 72h expiry (epoch ms) with opportunistic cleanup. Sale/payment
-- create, PO receive and booker orders keep entity-column mechanisms.
CREATE TABLE IF NOT EXISTS idempotency_records (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id BIGINT UNSIGNED NOT NULL,
  terminal_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  operation VARCHAR(160) NOT NULL,
  idempotency_key VARCHAR(191) NOT NULL,
  payload_hash VARCHAR(64) NOT NULL,
  response_status INT NOT NULL,
  response_body MEDIUMTEXT NULL,
  result_entity_type VARCHAR(160) NULL,
  result_entity_id BIGINT UNSIGNED NULL,
  tombstoned_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY idempotency_records_scope_unique (user_id, terminal_id, operation, idempotency_key),
  KEY idempotency_records_expires_idx (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Terminals (multi-terminal Phase 1A registry) ----------
-- Canonical statuses: pending / authorized / blocked / revoked.
-- kind='server' + server_key='server' is the shop server PC's own row
-- (seat 1, never blockable/revocable). credential_hash = sha256(secret).
-- Server mode is refused on MySQL until independently tested; schema
-- lands now so no catch-up migration is needed later.
CREATE TABLE IF NOT EXISTS terminals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  uuid VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'counter',
  server_key VARCHAR(16) NULL,
  credential_hash VARCHAR(64) NULL,
  credential_version INT NOT NULL DEFAULT 1,
  pending_credential_hash VARCHAR(64) NULL,
  pending_credential_expires_at DATETIME NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  hostname VARCHAR(255) NULL,
  shell_version VARCHAR(64) NULL,
  device_info TEXT NULL,
  printer_config TEXT NULL,
  whatsapp_toast TINYINT(1) NOT NULL DEFAULT 0,
  fbr_pos_id VARCHAR(255) NULL,
  last_seen_at DATETIME NULL,
  last_ip VARCHAR(45) NULL,
  authorized_at DATETIME NULL,
  blocked_at DATETIME NULL,
  revoked_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY terminals_uuid_unique (uuid),
  UNIQUE KEY terminals_server_key_unique (server_key),
  KEY idx_terminals_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Multi-terminal Phase 1B pairing (codes + requests). Server TLS
-- identity lives in 0600 files outside the DB, never in a table.
CREATE TABLE IF NOT EXISTS terminal_pairing_codes (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code_hash VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  attempts INT NOT NULL DEFAULT 0,
  expires_at DATETIME NOT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  used_at DATETIME NULL,
  PRIMARY KEY (id),
  KEY idx_pairing_codes_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS terminal_pairing_requests (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  terminal_id BIGINT UNSIGNED NULL,
  device_uuid VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  hostname VARCHAR(255) NULL,
  shell_version VARCHAR(64) NULL,
  pairing_secret_hash VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  previously_revoked TINYINT(1) NOT NULL DEFAULT 0,
  ip VARCHAR(45) NULL,
  expires_at DATETIME NOT NULL,
  approved_at DATETIME NULL,
  rejected_at DATETIME NULL,
  delivered_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_pairing_requests_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS live_billing_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  event_type VARCHAR(40) NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  entity_id BIGINT UNSIGNED NULL,
  posted_number VARCHAR(255) NULL,
  user_id BIGINT UNSIGNED NULL,
  terminal_id BIGINT UNSIGNED NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  payment_method VARCHAR(60) NULL,
  item_count INT NULL,
  discount_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  discount_percentage NUMERIC(15,2) NOT NULL DEFAULT 0,
  detail JSON NULL,
  published_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_live_billing_unpublished (published_at, id),
  KEY idx_live_billing_created_at (created_at),
  KEY idx_live_billing_terminal (terminal_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Loyalty points ledger + FIFO lots (2026-12-14).
CREATE TABLE IF NOT EXISTS loyalty_points_ledger (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id BIGINT UNSIGNED NOT NULL,
  sale_invoice_id BIGINT UNSIGNED NULL,
  sale_return_id BIGINT UNSIGNED NULL,
  entry_type VARCHAR(32) NOT NULL,
  points INT NOT NULL,
  amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  balance_after INT NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(191) NOT NULL,
  reason TEXT NULL,
  detail JSON NULL,
  created_by BIGINT UNSIGNED NULL,
  terminal_id BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY loyalty_ledger_idem_unique (idempotency_key),
  KEY idx_loyalty_ledger_customer (customer_id, id),
  KEY idx_loyalty_ledger_invoice (sale_invoice_id),
  KEY idx_loyalty_ledger_return (sale_return_id),
  CONSTRAINT loyalty_ledger_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT loyalty_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS loyalty_points_lots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id BIGINT UNSIGNED NOT NULL,
  source_ledger_id BIGINT UNSIGNED NULL,
  sale_invoice_id BIGINT UNSIGNED NULL,
  points_total INT NOT NULL,
  points_remaining INT NOT NULL,
  expires_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_loyalty_lots_customer (customer_id, points_remaining, expires_at),
  KEY idx_loyalty_lots_expiry (expires_at, points_remaining),
  CONSTRAINT loyalty_lots_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT loyalty_lots_ledger_fk FOREIGN KEY (source_ledger_id) REFERENCES loyalty_points_ledger (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_lots_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Clinical checks (gap #6, 2026-12-14): customer allergies + editable
-- drug interaction rules (seeded by the migration / runtime ensure with a
-- limited list of common major pairs — not a complete clinical database).
CREATE TABLE IF NOT EXISTS customer_allergies (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  customer_id BIGINT UNSIGNED NOT NULL,
  allergen VARCHAR(255) NOT NULL,
  allergen_type VARCHAR(32) NOT NULL DEFAULT 'drug',
  severity VARCHAR(32) NOT NULL DEFAULT 'moderate',
  reaction TEXT NULL,
  notes TEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY customer_allergies_unique (customer_id, allergen, allergen_type),
  CONSTRAINT customer_allergies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT customer_allergies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS drug_interaction_rules (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  drug_a VARCHAR(255) NOT NULL,
  drug_a_type VARCHAR(16) NOT NULL DEFAULT 'drug',
  drug_b VARCHAR(255) NOT NULL,
  drug_b_type VARCHAR(16) NOT NULL DEFAULT 'drug',
  severity VARCHAR(32) NOT NULL DEFAULT 'major',
  message TEXT NULL,
  recommendation TEXT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  source VARCHAR(16) NOT NULL DEFAULT 'custom',
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY drug_interaction_rules_unique (drug_a, drug_a_type, drug_b, drug_b_type),
  KEY idx_drug_interaction_rules_active (is_active),
  CONSTRAINT drug_interaction_rules_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Insurance / TPA gap #7 (2026-12-14); see migrations 2026-12-14-insurance-tpa.sql
CREATE TABLE IF NOT EXISTS insurance_payers (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          name VARCHAR(255) NOT NULL,
          type VARCHAR(32) NOT NULL DEFAULT 'insurer',
          contact_person VARCHAR(255) NULL,
          phone VARCHAR(50) NULL,
          email VARCHAR(255) NULL,
          address TEXT NULL,
          claim_submission_info TEXT NULL,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          created_by BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          CONSTRAINT insurance_payers_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS customer_insurance_policies (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          customer_id BIGINT UNSIGNED NOT NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          member_no VARCHAR(100) NOT NULL,
          plan_name VARCHAR(255) NULL,
          copay_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
          per_claim_cap DECIMAL(15,2) NULL,
          annual_cap DECIMAL(15,2) NULL,
          valid_from DATE NULL,
          valid_to DATE NULL,
          is_primary TINYINT(1) NOT NULL DEFAULT 0,
          is_active TINYINT(1) NOT NULL DEFAULT 1,
          notes TEXT NULL,
          created_by BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          KEY idx_insurance_policies_customer (customer_id, is_active, is_primary),
          KEY idx_insurance_policies_payer (payer_id),
          CONSTRAINT insurance_policies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT insurance_policies_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_policies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS insurance_claims (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          sale_invoice_id BIGINT UNSIGNED NULL,
          customer_id BIGINT UNSIGNED NULL,
          policy_id BIGINT UNSIGNED NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'pending',
          claim_date DATE NULL,
          bill_total DECIMAL(15,2) NOT NULL DEFAULT 0,
          patient_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          claim_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          approved_amount DECIMAL(15,2) NULL,
          paid_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          copay_percent DECIMAL(5,2) NULL,
          per_claim_cap DECIMAL(15,2) NULL,
          annual_cap DECIMAL(15,2) NULL,
          annual_available_snapshot DECIMAL(15,2) NULL,
          pre_auth_no VARCHAR(100) NULL,
          claim_no VARCHAR(100) NULL,
          submitted_at DATETIME NULL,
          approved_at DATETIME NULL,
          rejected_at DATETIME NULL,
          paid_at DATETIME NULL,
          rejection_reason TEXT NULL,
          notes TEXT NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_claims_invoice_unique (sale_invoice_id),
          KEY idx_insurance_claims_payer_status (payer_id, status),
          KEY idx_insurance_claims_policy_date (policy_id, claim_date),
          KEY idx_insurance_claims_customer (customer_id),
          CONSTRAINT insurance_claims_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_policy_fk FOREIGN KEY (policy_id) REFERENCES customer_insurance_policies (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_claims_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS insurance_claim_payments (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          claim_id BIGINT UNSIGNED NOT NULL,
          payer_id BIGINT UNSIGNED NOT NULL,
          amount DECIMAL(15,2) NOT NULL,
          payment_date DATE NULL,
          payment_method VARCHAR(32) NOT NULL DEFAULT 'bank_transfer',
          account_id BIGINT UNSIGNED NULL,
          reference VARCHAR(255) NULL,
          notes TEXT NULL,
          idempotency_key VARCHAR(191) NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_payments_idem_unique (idempotency_key),
          KEY idx_insurance_payments_claim (claim_id),
          CONSTRAINT insurance_payments_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE CASCADE,
          CONSTRAINT insurance_payments_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_payments_account_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
          CONSTRAINT insurance_payments_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS insurance_ledger (
          id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
          payer_id BIGINT UNSIGNED NOT NULL,
          claim_id BIGINT UNSIGNED NULL,
          sale_invoice_id BIGINT UNSIGNED NULL,
          sale_return_id BIGINT UNSIGNED NULL,
          entry_type VARCHAR(32) NOT NULL,
          amount DECIMAL(15,2) NOT NULL DEFAULT 0,
          balance_after DECIMAL(15,2) NOT NULL DEFAULT 0,
          idempotency_key VARCHAR(191) NOT NULL,
          reason TEXT NULL,
          detail JSON NULL,
          created_by BIGINT UNSIGNED NULL,
          terminal_id BIGINT UNSIGNED NULL,
          created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY (id),
          UNIQUE KEY insurance_ledger_idem_unique (idempotency_key),
          KEY idx_insurance_ledger_payer (payer_id, id),
          KEY idx_insurance_ledger_claim (claim_id),
          CONSTRAINT insurance_ledger_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_ledger_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Refill automation gap #10 (2026-12-14).
CREATE TABLE IF NOT EXISTS refill_plans (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  customer_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  cycle_days INT NOT NULL DEFAULT 30,
  reminder_lead_days INT NOT NULL DEFAULT 3,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  source VARCHAR(32) NOT NULL DEFAULT 'detected',
  manual_cycle TINYINT(1) NOT NULL DEFAULT 0,
  last_purchase_date DATE NULL,
  last_sale_invoice_id BIGINT UNSIGNED NULL,
  next_due_date DATE NULL,
  snoozed_until DATE NULL,
  last_reminded_at DATETIME NULL,
  notes TEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY refill_plans_customer_product_unique (customer_id, product_id),
  KEY idx_refill_plans_due (status, next_due_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS refill_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  plan_id BIGINT UNSIGNED NULL,
  customer_id BIGINT UNSIGNED NOT NULL,
  product_id BIGINT UNSIGNED NULL,
  action VARCHAR(48) NOT NULL,
  channel VARCHAR(32) NULL,
  message TEXT NULL,
  sale_invoice_id BIGINT UNSIGNED NULL,
  revenue DECIMAL(15,2) NOT NULL DEFAULT 0,
  detail TEXT NULL,
  actor_id BIGINT UNSIGNED NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_refill_events_plan (plan_id, created_at),
  KEY idx_refill_events_action (action, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Retail/wholesale separation (2026-12-14)
CREATE TABLE IF NOT EXISTS customer_channel_prices (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  customer_id INT NOT NULL,
  product_id INT NOT NULL,
  channel VARCHAR(20) NOT NULL DEFAULT 'wholesale',
  price DECIMAL(15,2) NOT NULL DEFAULT 0,
  pack_price DECIMAL(15,2) NULL,
  discount_percentage DECIMAL(8,2) NOT NULL DEFAULT 0,
  source_invoice_id INT NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX ccp_unique ON customer_channel_prices (customer_id, product_id, channel);

-- ---------- advance tax 236H (2026-12-14) ----------
CREATE TABLE IF NOT EXISTS advance_tax_entries (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  direction VARCHAR(16) NOT NULL,
  party_type VARCHAR(16) NULL,
  party_id INTEGER NULL,
  party_name VARCHAR(255) NULL,
  party_tax_number VARCHAR(255) NULL,
  invoice_type VARCHAR(24) NOT NULL,
  invoice_id INTEGER NULL,
  invoice_number VARCHAR(255) NULL,
  entry_date DATE NOT NULL,
  section VARCHAR(16) NOT NULL DEFAULT '236H',
  atl_status VARCHAR(16) NULL,
  rate DECIMAL(5,2) NULL,
  base_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  mode VARCHAR(16) NULL,
  cpr_no VARCHAR(100) NULL,
  challan_no VARCHAR(100) NULL,
  deposited_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  deposit_date DATE NULL,
  account_id INTEGER NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  notes TEXT NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  KEY idx_adv_tax_invoice (invoice_type, invoice_id),
  KEY idx_adv_tax_direction_date (direction, entry_date),
  KEY idx_adv_tax_party (party_type, party_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS advance_tax_deposits (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  deposit_date DATE NOT NULL,
  amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  challan_no VARCHAR(100) NULL,
  cpr_no VARCHAR(100) NULL,
  account_id INTEGER NULL,
  notes TEXT NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- zakat snapshots (2026-12-14) ----------
CREATE TABLE IF NOT EXISTS zakat_snapshots (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    snapshot_date TEXT NOT NULL,
    title VARCHAR(255) NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'draft',
    revision_of_id INTEGER NULL,
    revision_number INTEGER NOT NULL DEFAULT 1,
    valuation_basis VARCHAR(16) NOT NULL DEFAULT 'retail',
    nisab_basis VARCHAR(16) NOT NULL DEFAULT 'silver',
    silver_price_per_tola DECIMAL(15,2) NOT NULL DEFAULT 0,
    gold_price_per_tola DECIMAL(15,2) NOT NULL DEFAULT 0,
    metal_price_date TEXT NULL,
    metal_price_source VARCHAR(255) NULL,
    doubtful_percent DECIMAL(5,2) NOT NULL DEFAULT 0,
    liabilities_mode VARCHAR(16) NOT NULL DEFAULT 'due_12m',
    include_advance_tax INTEGER NOT NULL DEFAULT 0,
    anniversary_type VARCHAR(16) NOT NULL DEFAULT 'hijri',
    anniversary_date TEXT NULL,
    rate_percent DECIMAL(6,3) NOT NULL DEFAULT 2.5,
    stock_value DECIMAL(15,2) NOT NULL DEFAULT 0,
    stock_retail_value DECIMAL(15,2) NOT NULL DEFAULT 0,
    stock_wholesale_value DECIMAL(15,2) NOT NULL DEFAULT 0,
    stock_cost_value DECIMAL(15,2) NOT NULL DEFAULT 0,
    expired_stock_value DECIMAL(15,2) NOT NULL DEFAULT 0,
    cash_bank_total DECIMAL(15,2) NOT NULL DEFAULT 0,
    receivables_total DECIMAL(15,2) NOT NULL DEFAULT 0,
    receivables_included DECIMAL(15,2) NOT NULL DEFAULT 0,
    advance_tax_receivable DECIMAL(15,2) NOT NULL DEFAULT 0,
    assets_total DECIMAL(15,2) NOT NULL DEFAULT 0,
    supplier_payables_total DECIMAL(15,2) NOT NULL DEFAULT 0,
    manual_liabilities_total DECIMAL(15,2) NOT NULL DEFAULT 0,
    liabilities_deducted DECIMAL(15,2) NOT NULL DEFAULT 0,
    zakatable_base DECIMAL(15,2) NOT NULL DEFAULT 0,
    nisab_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
    nisab_met INTEGER NOT NULL DEFAULT 0,
    zakat_due DECIMAL(15,2) NOT NULL DEFAULT 0,
    notes TEXT NULL,
    created_by INTEGER NULL,
    finalised_by INTEGER NULL,
    finalised_at DATETIME NULL,
    terminal_id INTEGER NULL,
    created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS zakat_snapshot_lines (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    snapshot_id INTEGER NOT NULL,
    line_type VARCHAR(24) NOT NULL,
    label VARCHAR(255) NOT NULL,
    party_type VARCHAR(16) NULL,
    party_id INTEGER NULL,
    account_id INTEGER NULL,
    quantity DECIMAL(15,3) NULL,
    amount DECIMAL(15,2) NOT NULL DEFAULT 0,
    included_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
    due_date TEXT NULL,
    is_manual INTEGER NOT NULL DEFAULT 0,
    detail TEXT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS zakat_payments (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    snapshot_id INTEGER NOT NULL,
    payment_date TEXT NOT NULL,
    amount DECIMAL(15,2) NOT NULL DEFAULT 0,
    recipient VARCHAR(255) NULL,
    method VARCHAR(24) NOT NULL DEFAULT 'cash',
    account_id INTEGER NULL,
    reference VARCHAR(255) NULL,
    notes TEXT NULL,
    created_by INTEGER NULL,
    terminal_id INTEGER NULL,
    created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Home / Personal Use issue (2026-12-14)
CREATE TABLE IF NOT EXISTS home_issue_categories (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(120) NOT NULL,
    code VARCHAR(60) NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    description VARCHAR(500) NULL,
    is_system TINYINT(1) NOT NULL DEFAULT 0,
    is_active TINYINT(1) NOT NULL DEFAULT 1,
    sort_order INT NOT NULL DEFAULT 0,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY home_issue_categories_code_unique (code)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS home_issues (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    posted_number VARCHAR(30) NOT NULL,
    issue_date DATE NOT NULL,
    category_id BIGINT UNSIGNED NULL,
    category_name VARCHAR(120) NOT NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    person_name VARCHAR(255) NOT NULL,
    employee_id BIGINT UNSIGNED NULL,
    note TEXT NULL,
    total_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
    total_retail DECIMAL(15,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'posted',
    journal_entry_id BIGINT UNSIGNED NULL,
    employee_advance_id BIGINT UNSIGNED NULL,
    approved_by BIGINT UNSIGNED NULL,
    approval_method VARCHAR(30) NULL,
    source VARCHAR(30) NOT NULL DEFAULT 'manual',
    migrated_from_invoice_id BIGINT UNSIGNED NULL,
    user_id BIGINT UNSIGNED NULL,
    terminal_id BIGINT UNSIGNED NULL,
    reversed_by BIGINT UNSIGNED NULL,
    reversed_at TIMESTAMP NULL,
    reversal_reason VARCHAR(500) NULL,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY home_issues_posted_number_unique (posted_number),
    KEY idx_home_issues_date (issue_date),
    KEY idx_home_issues_category (category_id),
    KEY idx_home_issues_migrated_invoice (migrated_from_invoice_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS home_issue_items (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    home_issue_id BIGINT UNSIGNED NOT NULL,
    product_id BIGINT UNSIGNED NOT NULL,
    product_name VARCHAR(255) NULL,
    batch_number VARCHAR(255) NULL,
    expiry DATE NULL,
    pack_size INT NULL,
    pack_qty DECIMAL(15,2) NOT NULL DEFAULT 0,
    unit_qty INT NOT NULL DEFAULT 0,
    quantity_units INT NOT NULL DEFAULT 0,
    unit_cost DECIMAL(15,4) NOT NULL DEFAULT 0,
    total_cost DECIMAL(15,2) NOT NULL DEFAULT 0,
    unit_retail DECIMAL(15,2) NOT NULL DEFAULT 0,
    total_retail DECIMAL(15,2) NOT NULL DEFAULT 0,
    created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    KEY idx_home_issue_items_issue (home_issue_id),
    KEY idx_home_issue_items_product (product_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- AI image finder (2026-12-14): pending candidates + provenance ----------
CREATE TABLE IF NOT EXISTS image_finder_candidates (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    entity_type VARCHAR(16) NOT NULL,
    entity_id INTEGER NOT NULL,
    query VARCHAR(512) NULL,
    title VARCHAR(512) NULL,
    image_url VARCHAR(2048) NOT NULL,
    thumbnail_url VARCHAR(2048) NULL,
    source_url VARCHAR(2048) NULL,
    source_domain VARCHAR(255) NULL,
    provider VARCHAR(128) NOT NULL DEFAULT 'none',
    score DECIMAL(5,2) NOT NULL DEFAULT 0,
    confidence VARCHAR(16) NOT NULL DEFAULT 'low',
    low_confidence INTEGER NOT NULL DEFAULT 1,
    score_reasons TEXT NULL,
    ai_verdict VARCHAR(16) NULL,
    ai_score DECIMAL(5,2) NULL,
    ai_explanation TEXT NULL,
    ai_checked_by VARCHAR(128) NULL,
    ai_mismatches TEXT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_by INTEGER NULL,
    reviewed_by INTEGER NULL,
    reviewed_at DATETIME NULL,
    created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS image_finder_provenance (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    entity_type VARCHAR(16) NOT NULL,
    entity_id INTEGER NOT NULL,
    candidate_id INTEGER NULL,
    stored_path VARCHAR(512) NOT NULL,
    source_url VARCHAR(2048) NULL,
    image_url VARCHAR(2048) NULL,
    provider VARCHAR(128) NULL,
    score DECIMAL(5,2) NULL,
    approved_by INTEGER NULL,
    created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE INDEX idx_imgfind_cand_entity ON image_finder_candidates (entity_type, entity_id, status);
CREATE INDEX idx_imgfind_cand_status ON image_finder_candidates (status, score);
CREATE INDEX idx_imgfind_prov_entity ON image_finder_provenance (entity_type, entity_id);

-- ---------- City Pharmacy customer app (2026-12-15, Phase 1 Slice A) ----------
-- Settings/publish-log/blocklist only; order_requests channel columns live
-- in migrations/2026-12-15-customer-app-phase1.sql (booker tables are
-- migration-only, not in this base schema). Ordering defaults OFF.
CREATE TABLE IF NOT EXISTS customer_app_settings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  ordering_enabled TINYINT(1) NOT NULL DEFAULT 0,
  delivery_fee DECIMAL(15,2) NOT NULL DEFAULT 150,
  free_delivery_above DECIMAL(15,2) NOT NULL DEFAULT 2500,
  min_order DECIMAL(15,2) NOT NULL DEFAULT 300,
  pickup_enabled TINYINT(1) NOT NULL DEFAULT 1,
  delivery_enabled TINYINT(1) NOT NULL DEFAULT 1,
  shop_open_time VARCHAR(5) NOT NULL DEFAULT '08:00',
  shop_close_time VARCHAR(5) NOT NULL DEFAULT '23:00',
  accept_orders_24_7 TINYINT(1) NOT NULL DEFAULT 1,
  keep_shop_pc_on_24_7 TINYINT(1) NOT NULL DEFAULT 1,
  order_alert_whatsapp_enabled TINYINT(1) NOT NULL DEFAULT 1,
  order_alert_whatsapp_phone VARCHAR(32) NULL,
  rx_listed TINYINT(1) NOT NULL DEFAULT 1,
  strict_rx_pickup_only TINYINT(1) NOT NULL DEFAULT 1,
  safety_buffer INT NOT NULL DEFAULT 0,
  include_not_available TINYINT(1) NOT NULL DEFAULT 1,
  hide_no_price TINYINT(1) NOT NULL DEFAULT 1,
  excluded_category_ids TEXT NULL,
  stale_pause_hours INT NOT NULL DEFAULT 12,
  prescription_retention_days INT NOT NULL DEFAULT 365,
  per_phone_daily_cap INT NOT NULL DEFAULT 5,
  high_value_confirm_threshold DECIMAL(15,2) NOT NULL DEFAULT 10000,
  delivery_areas_note TEXT NULL,
  display_name VARCHAR(255) NULL,
  tagline VARCHAR(255) NULL,
  display_phone VARCHAR(32) NULL,
  display_whatsapp VARCHAR(32) NULL,
  display_address TEXT NULL,
  show_license_number TINYINT(1) NOT NULL DEFAULT 1,
  merchandising_json TEXT NULL,
  last_published_at DATETIME NULL,
  last_published_version VARCHAR(64) NULL,
  last_published_count INT NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO customer_app_settings (id) VALUES (1);
CREATE TABLE IF NOT EXISTS customer_app_publish_log (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  version VARCHAR(64) NULL,
  published_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  product_count INT NOT NULL DEFAULT 0,
  chunk_count INT NOT NULL DEFAULT 0,
  result VARCHAR(20) NOT NULL DEFAULT 'success',
  error TEXT NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  KEY customer_app_publish_log_published_idx (published_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS customer_app_blocklist (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  phone VARCHAR(32) NOT NULL,
  reason TEXT NULL,
  created_by BIGINT UNSIGNED NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY customer_app_blocklist_phone_unique (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Deals (2026-12-18): desktop-built customer-app offers; config_json
-- holds {buy,get,bundle}. Order deal columns live in
-- migrations/2026-12-18-customer-app-deals.sql (order tables are
-- migration-only, not in this base schema).
CREATE TABLE IF NOT EXISTS customer_app_deals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(255) NOT NULL,
  type VARCHAR(32) NOT NULL,
  config_json TEXT NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  starts_at DATETIME NULL,
  ends_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY customer_app_deals_active_idx (active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Coupons + feedback (2026-12-18 Phase 3-5): desk-built voucher codes
-- (never published; server applies at import) and relay-imported
-- feedback/complaints. Order coupon/pin columns live in
-- migrations/2026-12-18-customer-app-phase345.sql.
CREATE TABLE IF NOT EXISTS customer_app_coupons (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code VARCHAR(32) NOT NULL,
  title VARCHAR(255) NULL,
  type VARCHAR(16) NOT NULL DEFAULT 'percent',
  value DECIMAL(15,2) NOT NULL DEFAULT 0,
  min_order DECIMAL(15,2) NOT NULL DEFAULT 0,
  max_discount DECIMAL(15,2) NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  starts_at DATETIME NULL,
  ends_at DATETIME NULL,
  usage_limit_total INT NULL,
  usage_limit_per_phone INT NULL,
  used_count INT NOT NULL DEFAULT 0,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY customer_app_coupons_code_unique (code),
  KEY customer_app_coupons_active_idx (active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS customer_app_feedback (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  relay_doc_id VARCHAR(128) NULL,
  uid VARCHAR(128) NULL,
  customer_name VARCHAR(255) NULL,
  customer_phone VARCHAR(32) NULL,
  category VARCHAR(32) NOT NULL DEFAULT 'feedback',
  rating INT NULL,
  message TEXT NOT NULL,
  order_reference VARCHAR(64) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'new',
  source VARCHAR(32) NOT NULL DEFAULT 'relay',
  read_by BIGINT UNSIGNED NULL,
  read_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY customer_app_feedback_relay_unique (relay_doc_id),
  KEY customer_app_feedback_status_idx (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS ocr_product_aliases (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  invoice_name_raw VARCHAR(255) NOT NULL,
  normalized VARCHAR(255) NOT NULL,
  product_id BIGINT UNSIGNED NOT NULL,
  times_used INT NOT NULL DEFAULT 0,
  last_used_at DATETIME NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY ocr_product_aliases_supplier_normalized_unique (supplier_id, normalized),
  KEY ocr_product_aliases_product_id_index (product_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- ---------- ocr_supplier_templates + ocr_corrections (OCR Phase 3, 2026-12-23) ----------
CREATE TABLE IF NOT EXISTS ocr_supplier_templates (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  format VARCHAR(32) NOT NULL,
  supplier_name_key VARCHAR(255) NULL,
  profile_json TEXT NULL,
  times_confirmed INT NOT NULL DEFAULT 0,
  last_invoice_number VARCHAR(64) NULL,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY ocr_supplier_templates_supplier_format_unique (supplier_id, format),
  KEY ocr_supplier_templates_name_key_index (supplier_name_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
CREATE TABLE IF NOT EXISTS ocr_corrections (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  supplier_id BIGINT UNSIGNED NOT NULL,
  normalized VARCHAR(255) NOT NULL,
  field VARCHAR(32) NOT NULL,
  scanned_value VARCHAR(255) NULL,
  corrected_value VARCHAR(255) NULL,
  times_seen INT NOT NULL DEFAULT 1,
  created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY ocr_corrections_unique (supplier_id, normalized, field, scanned_value)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- Distribution Module 1 (2026-12-27): towns/areas/salesmen/companies + customer documents ----------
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
      email VARCHAR(255) NULL, whatsapp VARCHAR(60) NULL,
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

CREATE TABLE IF NOT EXISTS phone_upload_inbox (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      client_upload_id VARCHAR(80) NOT NULL,
      section VARCHAR(40) NOT NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'receiving',
      customer_id BIGINT UNSIGNED NULL, supplier_id BIGINT UNSIGNED NULL,
      target_label VARCHAR(255) NULL, note TEXT NULL,
      phone_id VARCHAR(80) NULL, phone_name VARCHAR(120) NULL,
      paired_by BIGINT UNSIGNED NULL,
      file_count INT NOT NULL DEFAULT 0,
      combined_sha256 VARCHAR(80) NULL, duplicate_of_id BIGINT UNSIGNED NULL,
      direct_saved TINYINT(1) NOT NULL DEFAULT 0,
      reject_reason TEXT NULL, ocr_result MEDIUMTEXT NULL, ocr_error TEXT NULL,
      decided_by BIGINT UNSIGNED NULL, decided_at DATETIME NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY phone_upload_client_unique (client_upload_id),
      KEY idx_phone_upload_status (status)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS phone_upload_files (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      inbox_id BIGINT UNSIGNED NOT NULL, page_no INT NOT NULL DEFAULT 1,
      original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
      mime_type VARCHAR(100) NOT NULL, size_bytes BIGINT NOT NULL DEFAULT 0,
      sha256 VARCHAR(80) NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY phone_upload_file_page_unique (inbox_id, page_no),
      CONSTRAINT phone_upload_file_inbox_fk FOREIGN KEY (inbox_id)
        REFERENCES phone_upload_inbox (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------- Distribution Module 2 (2026-12-27): claims / recovery / books / dead stock ----------
CREATE TABLE IF NOT EXISTS distribution_claims (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_number VARCHAR(40) NOT NULL, company_id BIGINT UNSIGNED NOT NULL,
      supplier_id BIGINT UNSIGNED NULL, claim_type VARCHAR(100) NOT NULL DEFAULT 'Expiry',
      status VARCHAR(20) NOT NULL DEFAULT 'draft',
      claim_date DATE NOT NULL, sent_date DATE NULL, approved_date DATE NULL,
      settled_date DATE NULL, rejected_date DATE NULL,
      company_reference VARCHAR(255) NULL, purchase_invoice_id BIGINT UNSIGNED NULL,
      claim_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      approved_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      settled_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      revision INT NOT NULL DEFAULT 1, is_opening TINYINT(1) NOT NULL DEFAULT 0,
      internally_approved TINYINT(1) NOT NULL DEFAULT 0,
      notes TEXT NULL, created_by BIGINT UNSIGNED NULL, approved_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_claims_number_unique (claim_number),
      KEY idx_dist_claims_company_status (company_id, status),
      KEY idx_dist_claims_status_sent (status, sent_date),
      CONSTRAINT dist_claims_company_fk FOREIGN KEY (company_id)
        REFERENCES distribution_companies (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_claim_items (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_id BIGINT UNSIGNED NOT NULL, product_id BIGINT UNSIGNED NULL,
      product_name VARCHAR(255) NULL, batch_id BIGINT UNSIGNED NULL,
      batch_number VARCHAR(255) NULL, expiry_date DATE NULL,
      quantity DECIMAL(15,3) NOT NULL DEFAULT 0,
      rate DECIMAL(15,2) NOT NULL DEFAULT 0,
      claim_percent DECIMAL(7,2) NOT NULL DEFAULT 100,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_claim_items_claim (claim_id),
      CONSTRAINT dist_claim_items_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_claim_documents (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_id BIGINT UNSIGNED NOT NULL, phone_upload_inbox_id BIGINT UNSIGNED NULL,
      source VARCHAR(20) NOT NULL DEFAULT 'upload',
      original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NULL,
      mime_type VARCHAR(100) NULL, size_bytes BIGINT NOT NULL DEFAULT 0,
      uploaded_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_claim_docs_claim (claim_id),
      CONSTRAINT dist_claim_docs_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_claim_events (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_id BIGINT UNSIGNED NOT NULL, event VARCHAR(40) NOT NULL,
      from_status VARCHAR(20) NULL, to_status VARCHAR(20) NULL,
      amount DECIMAL(15,2) NULL, note TEXT NULL, user_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_claim_events_claim (claim_id),
      CONSTRAINT dist_claim_events_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_claim_settlements (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      claim_id BIGINT UNSIGNED NOT NULL, settlement_type VARCHAR(32) NOT NULL,
      amount DECIMAL(15,2) NOT NULL, applied_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      settlement_date DATE NOT NULL, supplier_id BIGINT UNSIGNED NULL,
      account_id BIGINT UNSIGNED NULL, payment_id BIGINT UNSIGNED NULL,
      account_transaction_id BIGINT UNSIGNED NULL,
      purchase_invoice_id BIGINT UNSIGNED NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'posted',
      reference VARCHAR(255) NULL, notes TEXT NULL, created_by BIGINT UNSIGNED NULL,
      cancelled_by BIGINT UNSIGNED NULL, cancelled_at DATETIME NULL,
      cancel_reason TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , KEY idx_dist_claim_settle_claim (claim_id, status),
      CONSTRAINT dist_claim_settle_claim_fk FOREIGN KEY (claim_id)
        REFERENCES distribution_claims (id) ON DELETE RESTRICT
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_recovery_collections (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      payment_id BIGINT UNSIGNED NOT NULL, customer_id BIGINT UNSIGNED NOT NULL,
      salesman_id BIGINT UNSIGNED NULL, collection_date DATE NOT NULL,
      amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      advance_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      method VARCHAR(50) NOT NULL DEFAULT 'cash', notes TEXT NULL,
      created_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_recovery_payment_unique (payment_id),
      KEY idx_dist_recovery_date (collection_date, salesman_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_saved_reports (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      user_id BIGINT UNSIGNED NULL, name VARCHAR(255) NOT NULL,
      report_type VARCHAR(32) NOT NULL, group_by VARCHAR(32) NOT NULL,
      compare_mode VARCHAR(32) NOT NULL DEFAULT 'previous_month',
      filters TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_day_closes (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      close_date DATE NOT NULL, account_id BIGINT UNSIGNED NOT NULL,
      expected_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      counted_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
      difference DECIMAL(15,2) NOT NULL DEFAULT 0,
      difference_posted TINYINT(1) NOT NULL DEFAULT 0,
      account_transaction_id BIGINT UNSIGNED NULL, note TEXT NULL,
      closed_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      , UNIQUE KEY dist_day_close_unique (close_date, account_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
CREATE TABLE IF NOT EXISTS distribution_action_drafts (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, 
      kind VARCHAR(32) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'draft',
      product_ids TEXT NULL, supplier_id BIGINT UNSIGNED NULL,
      company_id BIGINT UNSIGNED NULL, linked_type VARCHAR(40) NULL,
      linked_id BIGINT UNSIGNED NULL,
      total_value DECIMAL(15,2) NOT NULL DEFAULT 0, notes TEXT NULL,
      created_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Distribution Module 3 (2026-12-27): gatepass/supply + schemes & rates.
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
