-- Karobar-App SQLite schema — generated from the MySQL schema files.
-- Generator: server/scripts/convert-schema-to-sqlite.mjs (re-run it to regenerate; do not hand-edit).
-- Sources: schema.sql, schema-p3-accounting.sql, schema-p3-hr-orders.sql,
--   schema-p3-ops.sql, trade-schemes-migration.sql (duplicates across files skipped).
-- Money: DECIMAL(m,n) -> NUMERIC(m,n) (Malik: 2 decimals are fine).
-- Notes: ENUM -> TEXT + CHECK; ON UPDATE CURRENT_TIMESTAMP -> trg_<table>_updated_at;
--   UNIQUE KEY / KEY extracted to CREATE [UNIQUE] INDEX IF NOT EXISTS; inline UNIQUE -> named unique index.

PRAGMA foreign_keys = ON;

-- ============================ Users & RBAC ============================
-- ---------- users (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'active',
  email_verified_at TEXT NULL,
  password VARCHAR(255) NOT NULL,
  remember_token VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  remember_token_expires_at TEXT NULL,
  preferences TEXT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_unique ON users ("email");
CREATE TRIGGER IF NOT EXISTS trg_users_updated_at AFTER UPDATE ON users FOR EACH ROW BEGIN
  UPDATE users SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- personal_access_tokens (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS personal_access_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  tokenable_type VARCHAR(255) NOT NULL,
  tokenable_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  token VARCHAR(255) NOT NULL,
  abilities TEXT NULL,
  last_used_at TEXT NULL,
  expires_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  terminal_id INTEGER NULL,
  device_label VARCHAR(255) NULL,
  last_ip VARCHAR(45) NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS personal_access_tokens_token_unique ON personal_access_tokens ("token");
CREATE INDEX IF NOT EXISTS personal_access_tokens_tokenable_type_tokenable_id_index ON personal_access_tokens ("tokenable_type", "tokenable_id");
CREATE INDEX IF NOT EXISTS personal_access_tokens_expires_at_index ON personal_access_tokens ("expires_at");
CREATE INDEX IF NOT EXISTS idx_pat_created_at ON personal_access_tokens ("created_at");
CREATE INDEX IF NOT EXISTS idx_pat_terminal_id ON personal_access_tokens ("terminal_id");
CREATE TRIGGER IF NOT EXISTS trg_personal_access_tokens_updated_at AFTER UPDATE ON personal_access_tokens FOR EACH ROW BEGIN
  UPDATE personal_access_tokens SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- roles (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  guard_name VARCHAR(255) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS roles_name_guard_name_unique ON roles ("name", "guard_name");
CREATE TRIGGER IF NOT EXISTS trg_roles_updated_at AFTER UPDATE ON roles FOR EACH ROW BEGIN
  UPDATE roles SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- permissions (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS permissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  guard_name VARCHAR(255) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS permissions_name_guard_name_unique ON permissions ("name", "guard_name");
CREATE TRIGGER IF NOT EXISTS trg_permissions_updated_at AFTER UPDATE ON permissions FOR EACH ROW BEGIN
  UPDATE permissions SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- model_has_roles (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS model_has_roles (
  role_id INTEGER NOT NULL,
  model_type VARCHAR(255) NOT NULL,
  model_id INTEGER NOT NULL,
  PRIMARY KEY (role_id, model_id, model_type),
  CONSTRAINT model_has_roles_role_id_fk FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS model_has_roles_model_id_model_type_index ON model_has_roles ("model_id", "model_type");

-- ---------- model_has_permissions (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS model_has_permissions (
  permission_id INTEGER NOT NULL,
  model_type VARCHAR(255) NOT NULL,
  model_id INTEGER NOT NULL,
  PRIMARY KEY (permission_id, model_id, model_type),
  CONSTRAINT model_has_permissions_permission_id_fk FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS model_has_permissions_model_id_model_type_index ON model_has_permissions ("model_id", "model_type");

-- ---------- role_has_permissions (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS role_has_permissions (
  permission_id INTEGER NOT NULL,
  role_id INTEGER NOT NULL,
  PRIMARY KEY (permission_id, role_id),
  CONSTRAINT role_has_permissions_permission_id_fk FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE,
  CONSTRAINT role_has_permissions_role_id_fk FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE
);

-- ============================ Master data ============================
-- ---------- brands (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  image VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  expiry_return_policy VARCHAR(255) NOT NULL DEFAULT 'before_expiry',
  expiry_return_months INTEGER NULL DEFAULT 3,
  expiry_return_days INTEGER NULL DEFAULT 90,
  expiry_return_notes VARCHAR(255) NULL,
  atl_status VARCHAR(16) NOT NULL DEFAULT 'unknown',
  atl_verified_at TEXT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS brands_name_unique ON brands ("name");
CREATE TRIGGER IF NOT EXISTS trg_brands_updated_at AFTER UPDATE ON brands FOR EACH ROW BEGIN
  UPDATE brands SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- categories (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS categories_name_unique ON categories ("name");
CREATE TRIGGER IF NOT EXISTS trg_categories_updated_at AFTER UPDATE ON categories FOR EACH ROW BEGIN
  UPDATE categories SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- customers (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(255) NULL,
  address VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  credit_limit NUMERIC(15,2) NULL,
  credit_days INTEGER NULL DEFAULT 30,
  credit_status VARCHAR(255) NOT NULL DEFAULT 'active',
  tax_number VARCHAR(255) NULL,
  tax_status VARCHAR(255) NOT NULL DEFAULT 'unregistered',
  is_regular INTEGER NOT NULL DEFAULT 0,
  refill_cycle VARCHAR(255) NULL DEFAULT 'monthly',
  refill_custom_days INTEGER NULL,
  reminder_lead_days INTEGER NOT NULL DEFAULT 2,
  next_refill_date TEXT NULL,
  last_refill_reminded_at TEXT NULL,
  last_refill_collected_at TEXT NULL,
  reminder_language VARCHAR(255) NOT NULL DEFAULT 'english',
  regular_notes TEXT NULL,
  eligible_for_schemes INTEGER NOT NULL DEFAULT 1,
  loyalty_points_balance INTEGER NOT NULL DEFAULT 0,
  date_of_birth TEXT NULL,
  pregnancy_status VARCHAR(32) NULL DEFAULT 'unknown',
  customer_type VARCHAR(20) NOT NULL DEFAULT 'both',
  retail_credit_limit NUMERIC(15,2) NULL,
  retail_credit_days INTEGER NULL,
  wholesale_credit_limit NUMERIC(15,2) NULL,
  wholesale_credit_days INTEGER NULL,
  atl_status VARCHAR(16) NOT NULL DEFAULT 'unknown',
  atl_verified_at TEXT NULL,
  distribution_customer_type VARCHAR(100) NULL,
  proprietor_name VARCHAR(255) NULL,
  landmark VARCHAR(255) NULL,
  mobile VARCHAR(60) NULL,
  contact_person VARCHAR(255) NULL,
  contact_mobile VARCHAR(60) NULL,
  town_id INTEGER NULL,
  area_id INTEGER NULL,
  area_name VARCHAR(255) NULL,
  distribution_salesman_id INTEGER NULL,
  supply_day VARCHAR(32) NULL,
  price_list VARCHAR(100) NULL,
  drug_licence_no VARCHAR(100) NULL,
  drug_licence_category VARCHAR(100) NULL,
  drug_licence_expiry TEXT NULL,
  registration_no VARCHAR(100) NULL,
  registration_expiry TEXT NULL,
  strn VARCHAR(100) NULL,
  cnic VARCHAR(50) NULL,
  specialisation VARCHAR(255) NULL,
  urdu_name VARCHAR(255) NULL,
  urdu_address TEXT NULL,
  print_language VARCHAR(16) NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS customers_name_unique ON customers ("name");
CREATE UNIQUE INDEX IF NOT EXISTS customers_email_unique ON customers ("email");
CREATE INDEX IF NOT EXISTS idx_customers_name ON customers ("name");
CREATE INDEX IF NOT EXISTS idx_customers_phone ON customers ("phone");
CREATE INDEX IF NOT EXISTS customers_is_regular_index ON customers ("is_regular");
CREATE INDEX IF NOT EXISTS customers_next_refill_date_index ON customers ("next_refill_date");
CREATE TRIGGER IF NOT EXISTS trg_customers_updated_at AFTER UPDATE ON customers FOR EACH ROW BEGIN
  UPDATE customers SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- suppliers (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  address VARCHAR(255) NULL,
  phone VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  credit_limit NUMERIC(15,2) NULL,
  credit_days INTEGER NULL DEFAULT 30,
  email VARCHAR(255) NULL,
  tax_number VARCHAR(255) NULL,
  tax_status VARCHAR(255) NOT NULL DEFAULT 'registered',
  expiry_return_policy VARCHAR(255) NOT NULL DEFAULT 'before_expiry',
  expiry_return_months INTEGER NULL DEFAULT 3,
  expiry_return_days INTEGER NULL DEFAULT 90,
  expiry_return_notes VARCHAR(255) NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS suppliers_name_unique ON suppliers ("name");
CREATE INDEX IF NOT EXISTS idx_suppliers_name ON suppliers ("name");
CREATE INDEX IF NOT EXISTS idx_suppliers_phone ON suppliers ("phone");
CREATE TRIGGER IF NOT EXISTS trg_suppliers_updated_at AFTER UPDATE ON suppliers FOR EACH ROW BEGIN
  UPDATE suppliers SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- storage_locations (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS storage_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  code VARCHAR(255) NOT NULL,
  name VARCHAR(255) NOT NULL,
  type VARCHAR(255) NOT NULL DEFAULT 'shop',
  default_rack VARCHAR(255) NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  notes VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS storage_locations_code_unique ON storage_locations ("code");
CREATE TRIGGER IF NOT EXISTS trg_storage_locations_updated_at AFTER UPDATE ON storage_locations FOR EACH ROW BEGIN
  UPDATE storage_locations SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- formulations (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS formulations (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  normalized_name VARCHAR(255) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS formulations_normalized_name_unique ON formulations ("normalized_name");
CREATE TRIGGER IF NOT EXISTS trg_formulations_updated_at AFTER UPDATE ON formulations FOR EACH ROW BEGIN
  UPDATE formulations SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ============================ Products & stock ============================
-- ---------- products (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  product_code VARCHAR(255) NOT NULL,
  name VARCHAR(255) NOT NULL,
  image VARCHAR(255) NULL,
  formulation VARCHAR(255) NULL,
  description TEXT NULL,
  pack_size INTEGER NOT NULL,
  quantity INTEGER NULL,
  pack_purchase_price NUMERIC(15,2) NULL,
  pack_sale_price NUMERIC(15,2) NULL,
  unit_purchase_price NUMERIC(15,2) NULL,
  unit_sale_price NUMERIC(15,2) NULL,
  avg_price NUMERIC(15,2) NULL,
  margin NUMERIC(15,2) NULL,
  narcotic VARCHAR(255) NOT NULL DEFAULT 'no',
  drug_schedule VARCHAR(255) NULL DEFAULT 'otc',
  default_dosage VARCHAR(255) NULL,
  requires_cold_chain INTEGER NOT NULL DEFAULT 0,
  max_discount INTEGER NULL,
  category_id INTEGER NOT NULL,
  brand_id INTEGER NOT NULL,
  supplier_id INTEGER NULL,
  rack VARCHAR(255) NULL,
  barcode VARCHAR(255) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  whole_sale_pack_price NUMERIC(15,2) NULL,
  whole_sale_unit_price NUMERIC(15,2) NULL,
  whole_sale_margin NUMERIC(15,2) NULL,
  expiry_warning_days INTEGER NULL,
  storage_location_id INTEGER NULL,
  hs_code VARCHAR(50) NULL,
  fbr_sale_type VARCHAR(255) NULL,
  fbr_rate VARCHAR(50) NULL,
  fbr_uom VARCHAR(100) NULL,
  drug_class VARCHAR(255) NULL,
  pregnancy_warning VARCHAR(255) NULL,
  min_age_years NUMERIC(5,2) NULL,
  max_age_years NUMERIC(5,2) NULL,
  tax_gst_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  tax_further_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  tax_adv_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  tax_fed_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  tax_wht_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  tax_gst_claimable INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT products_brand_id_fk FOREIGN KEY (brand_id) REFERENCES brands (id) ON DELETE CASCADE,
  CONSTRAINT products_category_id_fk FOREIGN KEY (category_id) REFERENCES categories (id) ON DELETE CASCADE,
  CONSTRAINT products_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS products_product_code_unique ON products ("product_code");
CREATE UNIQUE INDEX IF NOT EXISTS products_barcode_unique ON products ("barcode");
CREATE INDEX IF NOT EXISTS products_storage_location_id_index ON products ("storage_location_id");
CREATE INDEX IF NOT EXISTS idx_products_brand_id ON products ("brand_id");
CREATE INDEX IF NOT EXISTS idx_products_category_id ON products ("category_id");
CREATE INDEX IF NOT EXISTS idx_products_supplier_id ON products ("supplier_id");
CREATE INDEX IF NOT EXISTS idx_products_name ON products ("name");
CREATE INDEX IF NOT EXISTS idx_products_rack ON products ("rack");
CREATE TRIGGER IF NOT EXISTS trg_products_updated_at AFTER UPDATE ON products FOR EACH ROW BEGIN
  UPDATE products SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- batches (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  product_id INTEGER NOT NULL,
  batch_number VARCHAR(255) NOT NULL,
  expiry_date TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  pack_purchase_price NUMERIC(15,2) NULL,
  unit_purchase_price NUMERIC(15,2) NULL,
  pack_sale_price NUMERIC(15,2) NULL,
  unit_sale_price NUMERIC(15,2) NULL,
  whole_sale_pack_price NUMERIC(15,2) NULL,
  whole_sale_unit_price NUMERIC(15,2) NULL,
  storage_location_id INTEGER NULL,
  rack VARCHAR(255) NULL,
  CONSTRAINT batches_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS batches_storage_location_id_index ON batches ("storage_location_id");
CREATE INDEX IF NOT EXISTS batches_prod_batch_loc_idx ON batches ("product_id", "batch_number", "storage_location_id");
CREATE INDEX IF NOT EXISTS idx_batches_expiry_date ON batches ("expiry_date");
CREATE INDEX IF NOT EXISTS idx_batches_prod_expiry ON batches ("product_id", "expiry_date");
CREATE INDEX IF NOT EXISTS idx_batches_prod_qty ON batches ("product_id", "quantity");
CREATE INDEX IF NOT EXISTS idx_batches_qty_expiry ON batches ("quantity", "expiry_date");
CREATE TRIGGER IF NOT EXISTS trg_batches_updated_at AFTER UPDATE ON batches FOR EACH ROW BEGIN
  UPDATE batches SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- product_suppliers (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS product_suppliers (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  product_id INTEGER NOT NULL,
  supplier_id INTEGER NOT NULL,
  supplier_sku VARCHAR(255) NULL,
  last_purchase_price NUMERIC(15,2) NULL,
  lead_time_days INTEGER NULL,
  min_order_qty INTEGER NOT NULL DEFAULT 1,
  is_preferred INTEGER NOT NULL DEFAULT 0,
  notes VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT product_suppliers_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT product_suppliers_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS product_suppliers_product_id_supplier_id_unique ON product_suppliers ("product_id", "supplier_id");
CREATE TRIGGER IF NOT EXISTS trg_product_suppliers_updated_at AFTER UPDATE ON product_suppliers FOR EACH ROW BEGIN
  UPDATE product_suppliers SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ============================ Settings / license / theme ============================
-- ---------- settings (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  store_name VARCHAR(255) NULL,
  logo_path VARCHAR(255) NULL,
  phone_number VARCHAR(255) NULL,
  address VARCHAR(255) NULL,
  license_number VARCHAR(255) NULL,
  note TEXT NULL,
  printer_type VARCHAR(255) NOT NULL DEFAULT 'thermal',
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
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
  currency_decimal_places INTEGER NOT NULL DEFAULT 2,
  expiry_warning_days INTEGER NOT NULL DEFAULT 90,
  smtp_enabled INTEGER NOT NULL DEFAULT 0,
  smtp_host VARCHAR(255) NULL,
  smtp_port INTEGER NULL DEFAULT 587,
  smtp_username VARCHAR(255) NULL,
  smtp_password TEXT NULL,
  smtp_encryption VARCHAR(255) NULL DEFAULT 'tls',
  smtp_from_address VARCHAR(255) NULL,
  smtp_from_name VARCHAR(255) NULL,
  cube_ai_enabled INTEGER NOT NULL DEFAULT 1,
  cube_groq_enabled INTEGER NOT NULL DEFAULT 1,
  cube_groq_api_key TEXT NULL,
  cube_groq_model VARCHAR(255) NULL DEFAULT 'llama-3.3-70b-versatile',
  cube_groq_daily_limit INTEGER NULL DEFAULT 250,
  cube_gemini_enabled INTEGER NOT NULL DEFAULT 1,
  cube_gemini_api_key TEXT NULL,
  cube_gemini_model VARCHAR(255) NULL DEFAULT 'gemini-3.8-flash',
  cube_gemini_daily_limit INTEGER NULL DEFAULT 250,
  whatsapp_enabled INTEGER NOT NULL DEFAULT 0,
  whatsapp_automation_enabled INTEGER NOT NULL DEFAULT 0,
  whatsapp_ru_measurement_enabled INTEGER NOT NULL DEFAULT 0,
  whatsapp_ru_measurement_min_count INTEGER NOT NULL DEFAULT 5,
  whatsapp_provider VARCHAR(255) NULL DEFAULT 'local_agent',
  whatsapp_access_token TEXT NULL,
  whatsapp_phone_number_id VARCHAR(255) NULL,
  whatsapp_business_account_id VARCHAR(255) NULL,
  whatsapp_api_version VARCHAR(255) NULL DEFAULT 'v21.0',
  whatsapp_api_url VARCHAR(255) NULL,
  whatsapp_default_country_code VARCHAR(255) NULL DEFAULT '92',
  whatsapp_template_name VARCHAR(255) NULL,
  whatsapp_template_language VARCHAR(255) NULL DEFAULT 'en_US',
  whatsapp_auto_fallback INTEGER NOT NULL DEFAULT 1,
  whatsapp_media_retention_days INTEGER NOT NULL DEFAULT 90,
  note_en TEXT NULL,
  note_ur TEXT NULL,
  whatsapp_message_en TEXT NULL,
  whatsapp_message_ur TEXT NULL,
  share_paper_size VARCHAR(255) NOT NULL DEFAULT 'a4',
  share_show_logo INTEGER NOT NULL DEFAULT 1,
  is_setup_completed INTEGER NOT NULL DEFAULT 0,
  setup_completed_at TEXT NULL,
  terms_accepted_at TEXT NULL,
  privacy_accepted_at TEXT NULL,
  legal_accepted_version VARCHAR(255) NULL,
  enable_dosage_stickers INTEGER NOT NULL DEFAULT 1,
  enable_prescription_attachments INTEGER NOT NULL DEFAULT 1,
  enable_drug_interaction_warnings INTEGER NOT NULL DEFAULT 1,
  enable_cold_chain_log INTEGER NOT NULL DEFAULT 1,
  rx_enforcement_mode VARCHAR(16) NOT NULL DEFAULT 'off',
  clinical_check_mode VARCHAR(16) NOT NULL DEFAULT 'off',
  dosage_sticker_config TEXT NULL,
  require_operator_pin INTEGER NOT NULL DEFAULT 0,
  operator_pin_auto_submit INTEGER NOT NULL DEFAULT 1,
  operator_pin_modules TEXT NULL,
  fbr_enabled INTEGER NOT NULL DEFAULT 0,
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
  fbr_pos_fee_enabled INTEGER NOT NULL DEFAULT 0,
  fbr_pos_fee_amount NUMERIC(15,2) NOT NULL DEFAULT 1,
  fbr_auto_sync INTEGER NOT NULL DEFAULT 1,
  fbr_default_sale_type VARCHAR(255) NOT NULL DEFAULT 'Goods at standard rate (default)',
  fbr_default_rate VARCHAR(50) NOT NULL DEFAULT '18%',
  fbr_default_uom VARCHAR(100) NOT NULL DEFAULT 'Numbers, pieces, units',
  fbr_default_buyer_province VARCHAR(255) NULL,
  fbr_default_buyer_registration_type VARCHAR(50) NULL,
  server_mode INTEGER NOT NULL DEFAULT 0,
  loyalty_enabled INTEGER NOT NULL DEFAULT 0,
  loyalty_earn_rs_per_point NUMERIC(15,2) NOT NULL DEFAULT 100,
  loyalty_point_value NUMERIC(15,2) NOT NULL DEFAULT 1,
  loyalty_expiry_months INTEGER NOT NULL DEFAULT 12,
  loyalty_min_redeem_points INTEGER NOT NULL DEFAULT 100,
  loyalty_max_redeem_percent NUMERIC(5,2) NOT NULL DEFAULT 50,
  loyalty_exclude_controlled INTEGER NOT NULL DEFAULT 1,
  loyalty_excluded_category_ids TEXT NULL,
  loyalty_whatsapp_template TEXT NULL,
  insurance_enabled INTEGER NOT NULL DEFAULT 0,
  retail_license_number VARCHAR(255) NULL,
  wholesale_license_number VARCHAR(255) NULL,
  refill_enabled INTEGER NOT NULL DEFAULT 0,
  refill_exclude_controlled INTEGER NOT NULL DEFAULT 1,
  refill_exclude_antibiotics INTEGER NOT NULL DEFAULT 1,
  refill_default_cycle_days INTEGER NOT NULL DEFAULT 30,
  refill_reminder_lead_days INTEGER NOT NULL DEFAULT 3,
  refill_whatsapp_template TEXT NULL,
  purchase_tax_fields_enabled INTEGER NOT NULL DEFAULT 1,
  purchase_tax_gst_default INTEGER NOT NULL DEFAULT 1,
  purchase_tax_further_default INTEGER NOT NULL DEFAULT 1,
  purchase_tax_adv_default INTEGER NOT NULL DEFAULT 1,
  purchase_tax_fed_default INTEGER NOT NULL DEFAULT 1,
  purchase_tax_wht_default INTEGER NOT NULL DEFAULT 1,
  purchase_ocr_enabled INTEGER NOT NULL DEFAULT 0,
  advance_tax_enabled INTEGER NOT NULL DEFAULT 0,
  advance_tax_shop_atl INTEGER NOT NULL DEFAULT 0,
  advance_tax_atl_rate NUMERIC(5,2) NOT NULL DEFAULT 0.5,
  advance_tax_non_atl_rate NUMERIC(5,2) NOT NULL DEFAULT 2.5,
  advance_tax_wholesale_mode VARCHAR(16) NOT NULL DEFAULT 'charge',
  advance_tax_purchase_record INTEGER NOT NULL DEFAULT 1,
  zakat_enabled INTEGER NOT NULL DEFAULT 0,
  zakat_valuation_basis VARCHAR(16) NOT NULL DEFAULT 'retail',
  zakat_nisab_basis VARCHAR(16) NOT NULL DEFAULT 'silver',
  zakat_silver_price_per_tola NUMERIC(15,2) NOT NULL DEFAULT 0,
  zakat_gold_price_per_tola NUMERIC(15,2) NOT NULL DEFAULT 0,
  zakat_metal_price_date TEXT NULL,
  zakat_metal_price_source VARCHAR(255) NULL,
  zakat_doubtful_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
  zakat_liabilities_mode VARCHAR(16) NOT NULL DEFAULT 'due_12m',
  zakat_include_advance_tax INTEGER NOT NULL DEFAULT 0,
  zakat_anniversary_type VARCHAR(16) NOT NULL DEFAULT 'hijri',
  zakat_anniversary_date TEXT NULL,
  image_finder_enabled INTEGER NOT NULL DEFAULT 0,
  image_finder_provider VARCHAR(32) NOT NULL DEFAULT 'chain',
  image_finder_api_key TEXT NULL,
  image_finder_google_cx VARCHAR(255) NULL,
  image_finder_endpoint VARCHAR(1024) NULL,
  image_finder_max_results INT NOT NULL DEFAULT 12,
  image_finder_max_bytes INT NOT NULL DEFAULT 5242880,
  image_finder_trusted_domains TEXT NULL,
  wa_bot_enabled INTEGER NOT NULL DEFAULT 0,
  wa_bot_kill_switch INTEGER NOT NULL DEFAULT 0,
  wa_bot_mode VARCHAR(16) NOT NULL DEFAULT 'draft',
  wa_bot_model_enabled INTEGER NOT NULL DEFAULT 0,
  wa_bot_auto_shop_info INTEGER NOT NULL DEFAULT 0,
  wa_bot_auto_app_offer INTEGER NOT NULL DEFAULT 0,
  wa_bot_auto_product INTEGER NOT NULL DEFAULT 0,
  wa_bot_auto_order_status INTEGER NOT NULL DEFAULT 0,
  wa_bot_auto_delivery INTEGER NOT NULL DEFAULT 0,
  wa_bot_prescription_enabled INTEGER NOT NULL DEFAULT 0,
  wa_bot_auto_prescription INTEGER NOT NULL DEFAULT 0,
  wa_bot_disclosure_enabled INTEGER NOT NULL DEFAULT 1,
  wa_bot_disclosure_text TEXT NULL,
  wa_bot_handoff_behavior VARCHAR(24) NOT NULL DEFAULT 'draft_notice',
  wa_bot_rate_per_contact_hour INT NOT NULL DEFAULT 10,
  wa_bot_rate_global_hour INT NOT NULL DEFAULT 60,
  wa_bot_shop_hours TEXT NULL,
  wa_bot_app_download_url VARCHAR(1024) NULL,
  wa_bot_app_offer_text TEXT NULL,
  wa_bot_delivery_info TEXT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_settings_updated_at AFTER UPDATE ON settings FOR EACH ROW BEGIN
  UPDATE settings SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- licenses (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS licenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  license_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  valid INTEGER NOT NULL DEFAULT 0,
  reason VARCHAR(255) NULL,
  machine_hash VARCHAR(255) NULL,
  activated_at TEXT NULL,
  expires_at TEXT NULL,
  last_verified_at TEXT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  verified_via VARCHAR(30) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TRIGGER IF NOT EXISTS trg_licenses_updated_at AFTER UPDATE ON licenses FOR EACH ROW BEGIN
  UPDATE licenses SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- theme_settings (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS theme_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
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
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  sidebar_template VARCHAR(255) NOT NULL DEFAULT 'classic',
  topbar_template VARCHAR(255) NOT NULL DEFAULT 'classic'
);
CREATE TRIGGER IF NOT EXISTS trg_theme_settings_updated_at AFTER UPDATE ON theme_settings FOR EACH ROW BEGIN
  UPDATE theme_settings SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- user_demands (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS user_demands (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  product_id INTEGER NULL,
  requested_by INTEGER NULL,
  requested_name VARCHAR(255) NOT NULL,
  requested_quantity INTEGER NOT NULL DEFAULT 1,
  notes TEXT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'pending',
  last_notified_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  customer_id INTEGER NULL,
  CONSTRAINT user_demands_requested_by_fk FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT user_demands_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT user_demands_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS user_demands_status_index ON user_demands ("status");
CREATE INDEX IF NOT EXISTS user_demands_customer_id_index ON user_demands ("customer_id");
CREATE INDEX IF NOT EXISTS idx_ud_product_status ON user_demands ("product_id", "status");
CREATE TRIGGER IF NOT EXISTS trg_user_demands_updated_at AFTER UPDATE ON user_demands FOR EACH ROW BEGIN
  UPDATE user_demands SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- stock_adjustments (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS stock_adjustments (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  posted_date TEXT NOT NULL,
  note TEXT NOT NULL,
  total_worth NUMERIC(15,2) NOT NULL DEFAULT 0,
  user_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  terminal_id INTEGER NULL,
  CONSTRAINT stock_adjustments_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_adjustments_terminal_id ON stock_adjustments ("terminal_id");
CREATE UNIQUE INDEX IF NOT EXISTS stock_adjustments_posted_number_unique ON stock_adjustments ("posted_number");
CREATE INDEX IF NOT EXISTS idx_sa_posted_date ON stock_adjustments ("posted_date");
CREATE INDEX IF NOT EXISTS idx_sa_user_id ON stock_adjustments ("user_id");
CREATE TRIGGER IF NOT EXISTS trg_stock_adjustments_updated_at AFTER UPDATE ON stock_adjustments FOR EACH ROW BEGIN
  UPDATE stock_adjustments SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ============================ Invoices & returns ============================
-- ---------- purchase_orders (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS purchase_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  number VARCHAR(255) NULL,
  date TEXT NOT NULL,
  supplier_id INTEGER NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'ordered',
  reference VARCHAR(255) NULL,
  notes TEXT NULL,
  created_by INTEGER NULL,
  updated_by INTEGER NULL,
  received_by INTEGER NULL,
  received_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  expected_received_date TEXT NULL,
  CONSTRAINT purchase_orders_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE RESTRICT,
  CONSTRAINT purchase_orders_created_by_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT purchase_orders_updated_by_fk FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT purchase_orders_received_by_fk FOREIGN KEY (received_by) REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS purchase_orders_number_unique ON purchase_orders ("number");
CREATE INDEX IF NOT EXISTS purchase_orders_status_index ON purchase_orders ("status");
CREATE INDEX IF NOT EXISTS purchase_orders_expected_received_date_index ON purchase_orders ("expected_received_date");
CREATE INDEX IF NOT EXISTS idx_po_supplier_id ON purchase_orders ("supplier_id");
CREATE INDEX IF NOT EXISTS idx_po_date ON purchase_orders ("date");
CREATE TRIGGER IF NOT EXISTS trg_purchase_orders_updated_at AFTER UPDATE ON purchase_orders FOR EACH ROW BEGIN
  UPDATE purchase_orders SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- purchase_order_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS purchase_order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  purchase_order_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  ordered_quantity INTEGER NOT NULL,
  pack_size INTEGER NOT NULL,
  unit_purchase_price NUMERIC(15,2) NOT NULL DEFAULT 0,
  item_discount_percentage NUMERIC(15,2) NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  unit_bonus INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT purchase_order_items_purchase_order_id_fk FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders (id) ON DELETE CASCADE,
  CONSTRAINT purchase_order_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS purchase_order_items_purchase_order_id_product_id_unique ON purchase_order_items ("purchase_order_id", "product_id");
CREATE INDEX IF NOT EXISTS idx_poi_product_id ON purchase_order_items ("product_id");
CREATE TRIGGER IF NOT EXISTS trg_purchase_order_items_updated_at AFTER UPDATE ON purchase_order_items FOR EACH ROW BEGIN
  UPDATE purchase_order_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Phase A parity: Doctors ----------
-- ---------- doctors (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS doctors (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  pmdc_number VARCHAR(100) NULL,
  hospital_clinic VARCHAR(255) NULL,
  specialization VARCHAR(191) NULL,
  phone VARCHAR(60) NULL,
  address VARCHAR(500) NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_doctors_name ON doctors ("name");
CREATE INDEX IF NOT EXISTS idx_doctors_pmdc_number ON doctors ("pmdc_number");
CREATE INDEX IF NOT EXISTS idx_doctors_hospital_clinic ON doctors ("hospital_clinic");
CREATE INDEX IF NOT EXISTS idx_doctors_is_active ON doctors ("is_active");
CREATE TRIGGER IF NOT EXISTS trg_doctors_updated_at AFTER UPDATE ON doctors FOR EACH ROW BEGIN
  UPDATE doctors SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- sale_invoices (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS sale_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  user_id INTEGER NULL,
  customer_id INTEGER NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  date TEXT NOT NULL,
  remarks VARCHAR(255) NULL,
  doctor_name VARCHAR(255) NULL,
  doctor_id INTEGER NULL,
  doctor_pmdc VARCHAR(100) NULL,
  doctor_hospital VARCHAR(255) NULL,
  prescription_image_path VARCHAR(255) NULL,
  prescription_no VARCHAR(255) NULL,
  patient_name VARCHAR(255) NULL,
  patient_cnic VARCHAR(50) NULL,
  patient_address VARCHAR(500) NULL,
  pharmacist_name VARCHAR(255) NULL,
  discount_percentage NUMERIC(15,2) NULL DEFAULT 0,
  discount_amount NUMERIC(15,2) NULL DEFAULT 0,
  tax_percentage NUMERIC(15,2) NULL DEFAULT 0,
  tax_amount NUMERIC(15,2) NULL DEFAULT 0,
  item_discount NUMERIC(15,2) NULL DEFAULT 0,
  gross_amount NUMERIC(15,2) NOT NULL,
  total NUMERIC(15,2) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  total_receive NUMERIC(15,2) NOT NULL DEFAULT 0,
  invoice_type VARCHAR(255) NOT NULL DEFAULT 'debit',
  sale_type VARCHAR(255) NOT NULL DEFAULT 'retail',
  wholesale_type VARCHAR(255) NOT NULL DEFAULT 'unit',
  status VARCHAR(255) NOT NULL DEFAULT 'posted',
  reversed_at TEXT NULL,
  reversed_by_id INTEGER NULL,
  reversal_reason TEXT NULL,
  payment_method VARCHAR(255) NOT NULL DEFAULT 'cash',
  due_date TEXT NULL,
  account_id INTEGER NULL,
  salesman_id INTEGER NULL,
  idempotency_key VARCHAR(100) NULL,
  idempotency_payload_hash VARCHAR(64) NULL,
  terminal_id INTEGER NULL,
  fbr_invoice_number VARCHAR(255) NULL,
  fbr_item_numbers TEXT NULL,
  fbr_status VARCHAR(50) NULL,
  fbr_error TEXT NULL,
  fbr_synced_at TEXT NULL,
  fbr_response TEXT NULL,
  loyalty_points_earned INTEGER NOT NULL DEFAULT 0,
  loyalty_points_redeemed INTEGER NOT NULL DEFAULT 0,
  loyalty_redeem_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  insurance_policy_id INTEGER NULL,
  insurance_payer_id INTEGER NULL,
  insurance_patient_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  insurance_insurer_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  insurance_copay_percent NUMERIC(5,2) NULL,
  insurance_payer_name VARCHAR(255) NULL,
  insurance_member_no VARCHAR(100) NULL,
  insurance_pre_auth_no VARCHAR(100) NULL,
  insurance_claim_no VARCHAR(100) NULL,
  advance_tax_rate NUMERIC(5,2) NULL,
  advance_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  advance_tax_section VARCHAR(16) NULL,
  advance_tax_mode VARCHAR(16) NULL,
  advance_tax_cpr_no VARCHAR(100) NULL,
  delivery_fee NUMERIC(15,2) NOT NULL DEFAULT 0,
  distribution_town_id INTEGER NULL,
  distribution_area_id INTEGER NULL,
  distribution_salesman_id INTEGER NULL,
  distribution_town_name VARCHAR(255) NULL,
  distribution_area_name VARCHAR(255) NULL,
  distribution_salesman_name VARCHAR(255) NULL,
  customer_licence_no VARCHAR(100) NULL,
  customer_licence_expiry TEXT NULL,
  customer_ntn VARCHAR(100) NULL,
  distribution_customer_type VARCHAR(100) NULL,
  CONSTRAINT sale_invoices_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT sale_invoices_doctor_id_fk FOREIGN KEY (doctor_id) REFERENCES doctors (id) ON DELETE SET NULL,
  CONSTRAINT sale_invoices_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT sale_invoices_reversed_by_id_fk FOREIGN KEY (reversed_by_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_sale_invoices_terminal_id ON sale_invoices ("terminal_id");
CREATE UNIQUE INDEX IF NOT EXISTS sale_invoices_posted_number_unique ON sale_invoices ("posted_number");
CREATE UNIQUE INDEX IF NOT EXISTS sale_invoices_idempotency_key_unique ON sale_invoices ("idempotency_key");
CREATE INDEX IF NOT EXISTS sale_invoices_account_id_index ON sale_invoices ("account_id");
CREATE INDEX IF NOT EXISTS idx_sale_inv_user_id ON sale_invoices ("user_id");
CREATE INDEX IF NOT EXISTS idx_sale_inv_invoice_type ON sale_invoices ("invoice_type");
CREATE INDEX IF NOT EXISTS idx_sale_inv_due_date ON sale_invoices ("due_date");
CREATE INDEX IF NOT EXISTS idx_sale_inv_created_at ON sale_invoices ("created_at");
CREATE INDEX IF NOT EXISTS idx_sale_inv_cust_type_date ON sale_invoices ("customer_id", "invoice_type", "date");
CREATE INDEX IF NOT EXISTS idx_sale_invoices_customer_date ON sale_invoices ("customer_id", "date");
CREATE INDEX IF NOT EXISTS idx_sale_invoices_salesman_date ON sale_invoices ("salesman_id", "date");
CREATE INDEX IF NOT EXISTS idx_sale_invoices_status_date ON sale_invoices ("status", "date");
CREATE INDEX IF NOT EXISTS idx_sale_inv_doctor_id ON sale_invoices ("doctor_id");
CREATE TRIGGER IF NOT EXISTS trg_sale_invoices_updated_at AFTER UPDATE ON sale_invoices FOR EACH ROW BEGIN
  UPDATE sale_invoices SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- sale_invoice_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS sale_invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  sale_invoice_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  pack_size INTEGER NOT NULL,
  batch_number VARCHAR(255) NULL,
  expiry TEXT NULL,
  dosage_instruction VARCHAR(255) NULL,
  current_quantity INTEGER NOT NULL DEFAULT 0,
  quantity INTEGER NOT NULL,
  price NUMERIC(15,2) NOT NULL,
  item_discount_percentage NUMERIC(15,2) NULL DEFAULT 0,
  sub_total NUMERIC(15,2) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  sale_type VARCHAR(255) NOT NULL DEFAULT 'retail',
  is_custom_price INTEGER NOT NULL DEFAULT 0,
  cost_price_snapshot NUMERIC(15,2) NULL,
  pack_quantity NUMERIC(15,2) NULL DEFAULT 0,
  unit_quantity INTEGER NULL DEFAULT 0,
  bonus INTEGER NULL DEFAULT 0,
  pack_price NUMERIC(15,2) NULL DEFAULT 0,
  pack_bonus NUMERIC(15,2) NULL DEFAULT 0,
  unit_bonus INTEGER NULL DEFAULT 0,
  CONSTRAINT sale_invoice_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT sale_invoice_items_sale_invoice_id_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sii_batch_number ON sale_invoice_items ("batch_number");
CREATE INDEX IF NOT EXISTS idx_sii_product_id ON sale_invoice_items ("product_id");
CREATE TRIGGER IF NOT EXISTS trg_sale_invoice_items_updated_at AFTER UPDATE ON sale_invoice_items FOR EACH ROW BEGIN
  UPDATE sale_invoice_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- purchase_invoices (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS purchase_invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  posted_date TEXT NOT NULL,
  remarks TEXT NULL,
  invoice_number VARCHAR(255) NOT NULL,
  invoice_amount NUMERIC(15,2) NOT NULL,
  tax_percentage NUMERIC(15,2) NULL,
  tax_amount NUMERIC(15,2) NULL,
  discount_percentage NUMERIC(15,2) NULL,
  discount_amount NUMERIC(15,2) NULL,
  total_amount NUMERIC(15,2) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  total_paid NUMERIC(15,2) NOT NULL DEFAULT 0,
  invoice_type VARCHAR(255) NOT NULL DEFAULT 'debit',
  purchase_order_id INTEGER NULL,
  receipt_key VARCHAR(255) NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'posted',
  reversed_at TEXT NULL,
  reversed_by_id INTEGER NULL,
  reversal_reason TEXT NULL,
  payment_method VARCHAR(255) NOT NULL DEFAULT 'cash',
  due_date TEXT NULL,
  account_id INTEGER NULL,
  terminal_id INTEGER NULL,
  user_id INTEGER NULL,
  advance_tax_rate NUMERIC(5,2) NULL,
  advance_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  advance_tax_section VARCHAR(16) NULL,
  advance_tax_cpr_no VARCHAR(100) NULL,
  gst_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  gst_claimable_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  further_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  fed_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  wht_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  CONSTRAINT purchase_invoices_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT purchase_invoices_purchase_order_id_fk FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders (id) ON DELETE RESTRICT,
  CONSTRAINT purchase_invoices_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
  CONSTRAINT purchase_invoices_reversed_by_id_fk FOREIGN KEY (reversed_by_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_terminal_id ON purchase_invoices ("terminal_id");
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_user_id ON purchase_invoices ("user_id");
CREATE UNIQUE INDEX IF NOT EXISTS purchase_invoices_receipt_key_unique ON purchase_invoices ("receipt_key");
CREATE INDEX IF NOT EXISTS purchase_invoices_purchase_order_id_index ON purchase_invoices ("purchase_order_id");
CREATE INDEX IF NOT EXISTS purchase_invoices_account_id_index ON purchase_invoices ("account_id");
CREATE INDEX IF NOT EXISTS idx_pur_inv_posted_date ON purchase_invoices ("posted_date");
CREATE INDEX IF NOT EXISTS idx_pur_inv_posted_number ON purchase_invoices ("posted_number");
CREATE INDEX IF NOT EXISTS idx_pur_inv_invoice_number ON purchase_invoices ("invoice_number");
CREATE INDEX IF NOT EXISTS idx_pur_inv_invoice_type ON purchase_invoices ("invoice_type");
CREATE INDEX IF NOT EXISTS idx_pur_inv_due_date ON purchase_invoices ("due_date");
CREATE INDEX IF NOT EXISTS idx_pur_inv_created_at ON purchase_invoices ("created_at");
CREATE INDEX IF NOT EXISTS idx_pur_inv_sup_type_date ON purchase_invoices ("supplier_id", "invoice_type", "posted_date");
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_supplier_date ON purchase_invoices ("supplier_id", "posted_date");
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_status_date ON purchase_invoices ("status", "posted_date");
CREATE TRIGGER IF NOT EXISTS trg_purchase_invoices_updated_at AFTER UPDATE ON purchase_invoices FOR EACH ROW BEGIN
  UPDATE purchase_invoices SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- purchase_invoice_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS purchase_invoice_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  purchase_invoice_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  batch VARCHAR(255) NULL,
  expiry TEXT NULL,
  pack_quantity INTEGER NOT NULL,
  pack_size INTEGER NULL,
  unit_quantity INTEGER NOT NULL,
  pack_purchase_price NUMERIC(15,2) NOT NULL,
  unit_purchase_price NUMERIC(15,2) NOT NULL,
  pack_sale_price NUMERIC(15,2) NOT NULL,
  unit_sale_price NUMERIC(15,2) NOT NULL,
  pack_bonus INTEGER NULL,
  unit_bonus INTEGER NULL,
  item_discount_percentage NUMERIC(15,2) NULL,
  margin NUMERIC(15,2) NOT NULL,
  sub_total NUMERIC(15,2) NOT NULL,
  avg_price NUMERIC(15,2) NOT NULL,
  quantity INTEGER NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  whole_sale_pack_price NUMERIC(15,2) NULL,
  whole_sale_unit_price NUMERIC(15,2) NULL,
  whole_sale_margin NUMERIC(15,2) NULL,
  purchase_order_item_id INTEGER NULL,
  gst_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  gst_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  gst_claimable INTEGER NOT NULL DEFAULT 0,
  further_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  further_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  adv_tax_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  adv_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  fed_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  fed_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  wht_rate NUMERIC(7,4) NOT NULL DEFAULT 0,
  wht_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  CONSTRAINT purchase_invoice_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT purchase_invoice_items_purchase_invoice_id_fk FOREIGN KEY (purchase_invoice_id) REFERENCES purchase_invoices (id) ON DELETE CASCADE,
  CONSTRAINT purchase_invoice_items_purchase_order_item_id_fk FOREIGN KEY (purchase_order_item_id) REFERENCES purchase_order_items (id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_pii_purchase_invoice_id ON purchase_invoice_items ("purchase_invoice_id");
CREATE INDEX IF NOT EXISTS idx_pii_product_id ON purchase_invoice_items ("product_id");
CREATE INDEX IF NOT EXISTS idx_pii_po_item_id ON purchase_invoice_items ("purchase_order_item_id");
CREATE INDEX IF NOT EXISTS idx_pii_batch ON purchase_invoice_items ("batch");
CREATE TRIGGER IF NOT EXISTS trg_purchase_invoice_items_updated_at AFTER UPDATE ON purchase_invoice_items FOR EACH ROW BEGIN
  UPDATE purchase_invoice_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- sale_returns (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS sale_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  sale_invoice_id INTEGER NULL,
  user_id INTEGER NULL,
  customer_id INTEGER NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  date TEXT NOT NULL,
  discount_percentage NUMERIC(15,2) NULL DEFAULT 0,
  discount_amount NUMERIC(15,2) NULL DEFAULT 0,
  tax_percentage NUMERIC(15,2) NULL DEFAULT 0,
  tax_amount NUMERIC(15,2) NULL DEFAULT 0,
  total NUMERIC(15,2) NULL DEFAULT 0,
  gross_total NUMERIC(15,2) NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  account_id INTEGER NULL,
  settlement_mode VARCHAR(255) NOT NULL DEFAULT 'cash_refund',
  payment_method VARCHAR(255) NOT NULL DEFAULT 'cash',
  credited_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  insurance_patient_amount NUMERIC(15,2) NULL,
  insurance_claim_reduction NUMERIC(15,2) NULL,
  loyalty_restore_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  remarks TEXT NULL,
  terminal_id INTEGER NULL,
  fbr_invoice_number VARCHAR(255) NULL,
  fbr_item_numbers TEXT NULL,
  fbr_status VARCHAR(50) NULL,
  fbr_error TEXT NULL,
  fbr_synced_at TEXT NULL,
  fbr_response TEXT NULL,
  advance_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  CONSTRAINT sale_returns_sale_invoice_id_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
  CONSTRAINT sale_returns_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT sale_returns_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sale_returns_terminal_id ON sale_returns ("terminal_id");
CREATE UNIQUE INDEX IF NOT EXISTS sale_returns_posted_number_unique ON sale_returns ("posted_number");
CREATE INDEX IF NOT EXISTS sale_returns_account_id_index ON sale_returns ("account_id");
CREATE INDEX IF NOT EXISTS idx_sr_sale_invoice_id ON sale_returns ("sale_invoice_id");
CREATE INDEX IF NOT EXISTS idx_sr_user_id ON sale_returns ("user_id");
CREATE INDEX IF NOT EXISTS idx_sr_customer_id ON sale_returns ("customer_id");
CREATE INDEX IF NOT EXISTS idx_sr_date ON sale_returns ("date");
CREATE INDEX IF NOT EXISTS idx_sr_settlement_mode ON sale_returns ("settlement_mode");
CREATE TRIGGER IF NOT EXISTS trg_sale_returns_updated_at AFTER UPDATE ON sale_returns FOR EACH ROW BEGIN
  UPDATE sale_returns SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- sale_return_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS sale_return_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  sale_return_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  batch_number VARCHAR(255) NULL,
  expiry TEXT NULL,
  unit_sale_quantity INTEGER NULL,
  unit_return_quantity INTEGER NOT NULL,
  unit_sale_price NUMERIC(15,2) NOT NULL,
  item_discount_percentage NUMERIC(15,2) NOT NULL DEFAULT 0,
  sub_total NUMERIC(15,2) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  cost_price_snapshot NUMERIC(15,2) NULL,
  CONSTRAINT sale_return_items_sale_return_id_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE CASCADE,
  CONSTRAINT sale_return_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_sri_sale_return_id ON sale_return_items ("sale_return_id");
CREATE INDEX IF NOT EXISTS idx_sri_product_id ON sale_return_items ("product_id");
CREATE TRIGGER IF NOT EXISTS trg_sale_return_items_updated_at AFTER UPDATE ON sale_return_items FOR EACH ROW BEGIN
  UPDATE sale_return_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- purchase_returns (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS purchase_returns (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  posted_number VARCHAR(255) NOT NULL,
  date TEXT NOT NULL,
  purchase_invoice_id INTEGER NULL,
  gross_total NUMERIC(15,2) NOT NULL DEFAULT 0,
  discount_percentage NUMERIC(15,2) NULL DEFAULT 0,
  tax_percentage NUMERIC(15,2) NULL DEFAULT 0,
  discount_amount NUMERIC(15,2) NULL DEFAULT 0,
  tax_amount NUMERIC(15,2) NULL DEFAULT 0,
  total NUMERIC(15,2) NOT NULL DEFAULT 0,
  remarks TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  account_id INTEGER NULL,
  settlement_mode VARCHAR(255) NOT NULL DEFAULT 'cash_refund',
  payment_method VARCHAR(255) NOT NULL DEFAULT 'cash',
  credited_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  terminal_id INTEGER NULL,
  user_id INTEGER NULL,
  advance_tax_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  CONSTRAINT purchase_returns_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT purchase_returns_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
  CONSTRAINT purchase_returns_purchase_invoice_id_fk FOREIGN KEY (purchase_invoice_id) REFERENCES purchase_invoices (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_terminal_id ON purchase_returns ("terminal_id");
CREATE INDEX IF NOT EXISTS idx_purchase_returns_user_id ON purchase_returns ("user_id");
CREATE UNIQUE INDEX IF NOT EXISTS purchase_returns_posted_number_unique ON purchase_returns ("posted_number");
CREATE INDEX IF NOT EXISTS purchase_returns_account_id_index ON purchase_returns ("account_id");
CREATE INDEX IF NOT EXISTS idx_pr_supplier_id ON purchase_returns ("supplier_id");
CREATE INDEX IF NOT EXISTS idx_pr_purchase_invoice_id ON purchase_returns ("purchase_invoice_id");
CREATE INDEX IF NOT EXISTS idx_pr_date ON purchase_returns ("date");
CREATE INDEX IF NOT EXISTS idx_pr_settlement_mode ON purchase_returns ("settlement_mode");
CREATE TRIGGER IF NOT EXISTS trg_purchase_returns_updated_at AFTER UPDATE ON purchase_returns FOR EACH ROW BEGIN
  UPDATE purchase_returns SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- purchase_return_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS purchase_return_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  purchase_return_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  batch VARCHAR(255) NULL,
  expiry TEXT NULL,
  pack_size INTEGER NOT NULL DEFAULT 0,
  pack_purchased_quantity INTEGER NOT NULL DEFAULT 0,
  return_pack_quantity INTEGER NOT NULL DEFAULT 0,
  return_unit_quantity INTEGER NOT NULL DEFAULT 0,
  pack_purchase_price NUMERIC(15,2) NOT NULL DEFAULT 0,
  unit_purchase_price NUMERIC(15,2) NOT NULL DEFAULT 0,
  item_discount_percentage NUMERIC(15,2) NULL DEFAULT 0,
  sub_total NUMERIC(15,2) NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT purchase_return_items_purchase_return_id_fk FOREIGN KEY (purchase_return_id) REFERENCES purchase_returns (id) ON DELETE CASCADE,
  CONSTRAINT purchase_return_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pri_purchase_return_id ON purchase_return_items ("purchase_return_id");
CREATE INDEX IF NOT EXISTS idx_pri_product_id ON purchase_return_items ("product_id");
CREATE TRIGGER IF NOT EXISTS trg_purchase_return_items_updated_at AFTER UPDATE ON purchase_return_items FOR EACH ROW BEGIN
  UPDATE purchase_return_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ============================ Phase 2: payments, ledgers, stock adjustments, drafts ============================
-- ---------- payments (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  payment_number VARCHAR(50) NOT NULL,
  party_type TEXT NOT NULL CHECK ("party_type" IN ('customer','supplier')),
  party_id INTEGER NOT NULL,
  payment_date TEXT NOT NULL,
  amount NUMERIC(15,2) NOT NULL,
  allocated_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  unapplied_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
  reference VARCHAR(100) NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'posted',
  notes TEXT NULL,
  idempotency_key VARCHAR(100) NULL,
  idempotency_payload_hash VARCHAR(64) NULL,
  created_by_id INTEGER NULL,
  reversed_at TEXT NULL,
  reversed_by_id INTEGER NULL,
  reversal_reason TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  cheque_number VARCHAR(100) NULL,
  bank_name VARCHAR(150) NULL,
  cheque_date TEXT NULL,
  cheque_status VARCHAR(30) NULL,
  cleared_at TEXT NULL,
  bounced_at TEXT NULL,
  account_id INTEGER NULL,
  terminal_id INTEGER NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_terminal_id ON payments ("terminal_id");
CREATE UNIQUE INDEX IF NOT EXISTS payments_payment_number_unique ON payments ("payment_number");
CREATE UNIQUE INDEX IF NOT EXISTS payments_idempotency_key_unique ON payments ("idempotency_key");
CREATE INDEX IF NOT EXISTS payments_party_id_index ON payments ("party_id");
CREATE INDEX IF NOT EXISTS payments_payment_date_index ON payments ("payment_date");
CREATE INDEX IF NOT EXISTS payments_status_index ON payments ("status");
CREATE INDEX IF NOT EXISTS payments_created_by_id_index ON payments ("created_by_id");
CREATE INDEX IF NOT EXISTS payments_reversed_by_id_index ON payments ("reversed_by_id");
CREATE INDEX IF NOT EXISTS payments_cheque_number_index ON payments ("cheque_number");
CREATE INDEX IF NOT EXISTS payments_cheque_date_index ON payments ("cheque_date");
CREATE INDEX IF NOT EXISTS payments_cheque_status_index ON payments ("cheque_status");
CREATE INDEX IF NOT EXISTS payments_account_id_index ON payments ("account_id");
CREATE INDEX IF NOT EXISTS idx_payments_party_date ON payments ("party_type", "party_id", "payment_date");
CREATE TRIGGER IF NOT EXISTS trg_payments_updated_at AFTER UPDATE ON payments FOR EACH ROW BEGIN
  UPDATE payments SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- payment_allocations (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS payment_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  payment_id INTEGER NOT NULL,
  invoice_type TEXT NOT NULL CHECK ("invoice_type" IN ('sale_invoice','purchase_invoice')),
  invoice_id INTEGER NOT NULL,
  amount NUMERIC(15,2) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT payment_allocations_payment_id_fk FOREIGN KEY (payment_id) REFERENCES payments (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS payment_allocations_invoice_id_index ON payment_allocations ("invoice_id");
CREATE INDEX IF NOT EXISTS idx_pa_invoice ON payment_allocations ("invoice_type", "invoice_id");
CREATE TRIGGER IF NOT EXISTS trg_payment_allocations_updated_at AFTER UPDATE ON payment_allocations FOR EACH ROW BEGIN
  UPDATE payment_allocations SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- customer_ledgers (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS customer_ledgers (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  sale_invoice_id INTEGER NULL,
  entry_date TEXT NOT NULL,
  posted_number VARCHAR(255) NULL,
  invoice_number VARCHAR(255) NULL,
  invoice_total NUMERIC(15,2) NOT NULL DEFAULT 0,
  total_received NUMERIC(15,2) NOT NULL DEFAULT 0,
  balance_remaining NUMERIC(15,2) NOT NULL DEFAULT 0,
  description VARCHAR(255) NULL,
  is_manual INTEGER NOT NULL DEFAULT 0,
  entry_type TEXT NOT NULL DEFAULT 'invoice' CHECK ("entry_type" IN ('invoice','payment','manual')),
  credited_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  payment_ref VARCHAR(255) NULL,
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  payment_id INTEGER NULL,
  due_date TEXT NULL,
  payment_method VARCHAR(32) NULL,
  account_id INTEGER NULL,
  treasury_posted_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  cash_effect INTEGER NOT NULL DEFAULT 0,
  money_direction VARCHAR(16) NOT NULL DEFAULT 'received',
  CONSTRAINT customer_ledgers_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT customer_ledgers_sale_invoice_id_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS customer_ledgers_entry_date_index ON customer_ledgers ("entry_date");
CREATE INDEX IF NOT EXISTS customer_ledgers_posted_number_index ON customer_ledgers ("posted_number");
CREATE INDEX IF NOT EXISTS customer_ledgers_invoice_number_index ON customer_ledgers ("invoice_number");
CREATE INDEX IF NOT EXISTS customer_ledgers_entry_type_index ON customer_ledgers ("entry_type");
CREATE INDEX IF NOT EXISTS customer_ledgers_payment_id_index ON customer_ledgers ("payment_id");
CREATE INDEX IF NOT EXISTS idx_cl_customer_date ON customer_ledgers ("customer_id", "entry_date");
CREATE UNIQUE INDEX IF NOT EXISTS uniq_customer_invoice ON customer_ledgers ("customer_id", "sale_invoice_id");
CREATE TRIGGER IF NOT EXISTS trg_customer_ledgers_updated_at AFTER UPDATE ON customer_ledgers FOR EACH ROW BEGIN
  UPDATE customer_ledgers SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- supplier_ledgers (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS supplier_ledgers (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  purchase_invoice_id INTEGER NULL,
  entry_date TEXT NOT NULL,
  posted_number VARCHAR(255) NULL,
  invoice_number VARCHAR(255) NULL,
  invoice_total NUMERIC(15,2) NOT NULL DEFAULT 0,
  total_paid NUMERIC(15,2) NOT NULL DEFAULT 0,
  debited_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  credit_remaining NUMERIC(15,2) NOT NULL DEFAULT 0,
  description VARCHAR(255) NULL,
  payment_ref VARCHAR(255) NULL,
  entry_type TEXT NOT NULL DEFAULT 'invoice' CHECK ("entry_type" IN ('invoice','payment','manual')),
  is_manual INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  payment_id INTEGER NULL,
  due_date TEXT NULL,
  payment_method VARCHAR(32) NULL,
  account_id INTEGER NULL,
  treasury_posted_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  cash_effect INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT supplier_ledgers_supplier_id_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
  CONSTRAINT supplier_ledgers_purchase_invoice_id_fk FOREIGN KEY (purchase_invoice_id) REFERENCES purchase_invoices (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS supplier_ledgers_entry_date_index ON supplier_ledgers ("entry_date");
CREATE INDEX IF NOT EXISTS supplier_ledgers_posted_number_index ON supplier_ledgers ("posted_number");
CREATE INDEX IF NOT EXISTS supplier_ledgers_invoice_number_index ON supplier_ledgers ("invoice_number");
CREATE INDEX IF NOT EXISTS supplier_ledgers_payment_id_index ON supplier_ledgers ("payment_id");
CREATE INDEX IF NOT EXISTS idx_sl_supplier_date ON supplier_ledgers ("supplier_id", "entry_date");
CREATE UNIQUE INDEX IF NOT EXISTS uniq_supplier_invoice ON supplier_ledgers ("supplier_id", "purchase_invoice_id");
CREATE TRIGGER IF NOT EXISTS trg_supplier_ledgers_updated_at AFTER UPDATE ON supplier_ledgers FOR EACH ROW BEGIN
  UPDATE supplier_ledgers SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- stock_adjustment_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS stock_adjustment_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  stock_adjustment_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  batch_number VARCHAR(255) NULL,
  expiry TEXT NULL,
  pack_size NUMERIC(18,3) NULL,
  previous_qty NUMERIC(18,3) NOT NULL DEFAULT 0,
  actual_qty NUMERIC(18,3) NOT NULL DEFAULT 0,
  diff_qty NUMERIC(18,3) NOT NULL DEFAULT 0,
  unit_purchase_price NUMERIC(18,4) NOT NULL DEFAULT 0,
  worth_adjusted NUMERIC(18,2) NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT stock_adjustment_items_stock_adjustment_id_fk FOREIGN KEY (stock_adjustment_id) REFERENCES stock_adjustments (id) ON DELETE CASCADE,
  CONSTRAINT stock_adjustment_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS stock_adjustment_items_stock_adjustment_id_index ON stock_adjustment_items ("stock_adjustment_id");
CREATE INDEX IF NOT EXISTS idx_sai_product_batch ON stock_adjustment_items ("product_id", "batch_number");
CREATE TRIGGER IF NOT EXISTS trg_stock_adjustment_items_updated_at AFTER UPDATE ON stock_adjustment_items FOR EACH ROW BEGIN
  UPDATE stock_adjustment_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- invoice_drafts (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS invoice_drafts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  uuid VARCHAR(36) NOT NULL,
  user_id INTEGER NULL,
  type VARCHAR(32) NOT NULL,
  title VARCHAR(255) NULL,
  party_name VARCHAR(255) NULL,
  total_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  items_count INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  payload TEXT NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'draft',
  posted_invoice_id INTEGER NULL,
  posted_invoice_type VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT NULL,
  CONSTRAINT invoice_drafts_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS invoice_drafts_uuid_unique ON invoice_drafts ("uuid");
CREATE INDEX IF NOT EXISTS invoice_drafts_type_index ON invoice_drafts ("type");
CREATE INDEX IF NOT EXISTS invoice_drafts_status_index ON invoice_drafts ("status");
CREATE INDEX IF NOT EXISTS invoice_drafts_posted_invoice_id_index ON invoice_drafts ("posted_invoice_id");
CREATE INDEX IF NOT EXISTS idx_drafts_user_type_status ON invoice_drafts ("user_id", "type", "status");
CREATE TRIGGER IF NOT EXISTS trg_invoice_drafts_updated_at AFTER UPDATE ON invoice_drafts FOR EACH ROW BEGIN
  UPDATE invoice_drafts SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- customer_whole_sale_prices (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS customer_whole_sale_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  pack_price NUMERIC(15,2) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT customer_whole_sale_prices_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT customer_whole_sale_prices_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_whole_sale_prices_customer_id_product_id_unique ON customer_whole_sale_prices ("customer_id", "product_id");
CREATE TRIGGER IF NOT EXISTS trg_customer_whole_sale_prices_updated_at AFTER UPDATE ON customer_whole_sale_prices FOR EACH ROW BEGIN
  UPDATE customer_whole_sale_prices SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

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
-- ---------- accounts (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(100) NOT NULL,
  type VARCHAR(50) NOT NULL DEFAULT 'bank',
  code VARCHAR(50) NULL,
  icon VARCHAR(50) NULL,
  color VARCHAR(50) NULL,
  bank_name VARCHAR(100) NULL,
  account_number VARCHAR(100) NULL,
  opening_balance NUMERIC(15,2) NOT NULL DEFAULT 0,
  current_balance NUMERIC(15,2) NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS accounts_type_index ON accounts ("type");
CREATE INDEX IF NOT EXISTS accounts_code_index ON accounts ("code");
CREATE INDEX IF NOT EXISTS accounts_is_active_index ON accounts ("is_active");
CREATE INDEX IF NOT EXISTS accounts_is_default_index ON accounts ("is_default");
CREATE TRIGGER IF NOT EXISTS trg_accounts_updated_at AFTER UPDATE ON accounts FOR EACH ROW BEGIN
  UPDATE accounts SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- account_transactions (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS account_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  account_id INTEGER NOT NULL,
  user_id INTEGER NULL,
  type VARCHAR(50) NOT NULL,
  amount NUMERIC(15,2) NOT NULL,
  balance_after NUMERIC(15,2) NOT NULL DEFAULT 0,
  reference_type VARCHAR(100) NULL,
  reference_id INTEGER NULL,
  description VARCHAR(255) NULL,
  transaction_date TEXT NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  terminal_id INTEGER NULL,
  channel VARCHAR(20) NULL,
  CONSTRAINT account_transactions_account_id_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE CASCADE,
  CONSTRAINT account_transactions_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_account_transactions_terminal_id ON account_transactions ("terminal_id");
CREATE INDEX IF NOT EXISTS account_transactions_type_index ON account_transactions ("type");
CREATE INDEX IF NOT EXISTS account_transactions_reference_id_index ON account_transactions ("reference_id");
CREATE INDEX IF NOT EXISTS account_transactions_transaction_date_index ON account_transactions ("transaction_date");
CREATE INDEX IF NOT EXISTS account_transactions_account_date_index ON account_transactions ("account_id", "transaction_date");
CREATE INDEX IF NOT EXISTS account_transactions_reference_index ON account_transactions ("reference_type", "reference_id");
CREATE TRIGGER IF NOT EXISTS trg_account_transactions_updated_at AFTER UPDATE ON account_transactions FOR EACH ROW BEGIN
  UPDATE account_transactions SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- chart_of_accounts (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS chart_of_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  code VARCHAR(30) NOT NULL,
  name VARCHAR(150) NOT NULL,
  account_type VARCHAR(30) NOT NULL,
  sub_type VARCHAR(50) NULL,
  normal_balance VARCHAR(10) NOT NULL DEFAULT 'debit',
  system_key VARCHAR(60) NULL,
  opening_balance NUMERIC(15,2) NOT NULL DEFAULT 0,
  is_system INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  description VARCHAR(500) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS chart_of_accounts_code_unique ON chart_of_accounts ("code");
CREATE UNIQUE INDEX IF NOT EXISTS chart_of_accounts_system_key_unique ON chart_of_accounts ("system_key");
CREATE INDEX IF NOT EXISTS chart_of_accounts_account_type_index ON chart_of_accounts ("account_type");
CREATE INDEX IF NOT EXISTS chart_of_accounts_sub_type_index ON chart_of_accounts ("sub_type");
CREATE TRIGGER IF NOT EXISTS trg_chart_of_accounts_updated_at AFTER UPDATE ON chart_of_accounts FOR EACH ROW BEGIN
  UPDATE chart_of_accounts SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- journal_entries (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS journal_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  entry_number VARCHAR(50) NOT NULL,
  entry_date TEXT NOT NULL,
  reference_type VARCHAR(50) NOT NULL DEFAULT 'manual',
  reference_number VARCHAR(100) NULL,
  account_id INTEGER NULL,
  description VARCHAR(500) NOT NULL,
  total_debit NUMERIC(15,2) NOT NULL DEFAULT 0,
  total_credit NUMERIC(15,2) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'posted',
  created_by INTEGER NULL,
  reversed_by INTEGER NULL,
  reversed_at TEXT NULL,
  reversal_reason VARCHAR(500) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  terminal_id INTEGER NULL
);
CREATE INDEX IF NOT EXISTS idx_journal_entries_terminal_id ON journal_entries ("terminal_id");
CREATE UNIQUE INDEX IF NOT EXISTS journal_entries_entry_number_unique ON journal_entries ("entry_number");
CREATE INDEX IF NOT EXISTS journal_entries_entry_date_index ON journal_entries ("entry_date");
CREATE INDEX IF NOT EXISTS journal_entries_reference_type_index ON journal_entries ("reference_type");
CREATE INDEX IF NOT EXISTS journal_entries_account_id_index ON journal_entries ("account_id");
CREATE INDEX IF NOT EXISTS journal_entries_status_index ON journal_entries ("status");
CREATE TRIGGER IF NOT EXISTS trg_journal_entries_updated_at AFTER UPDATE ON journal_entries FOR EACH ROW BEGIN
  UPDATE journal_entries SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- journal_entry_lines (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS journal_entry_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  journal_entry_id INTEGER NOT NULL,
  chart_of_account_id INTEGER NOT NULL,
  party_type VARCHAR(30) NULL,
  party_id INTEGER NULL,
  description VARCHAR(300) NULL,
  debit NUMERIC(15,2) NOT NULL DEFAULT 0,
  credit NUMERIC(15,2) NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT journal_entry_lines_journal_entry_id_fk FOREIGN KEY (journal_entry_id) REFERENCES journal_entries (id) ON DELETE CASCADE,
  CONSTRAINT journal_entry_lines_chart_of_account_id_fk FOREIGN KEY (chart_of_account_id) REFERENCES chart_of_accounts (id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS journal_entry_lines_coa_entry_index ON journal_entry_lines ("chart_of_account_id", "journal_entry_id");
CREATE TRIGGER IF NOT EXISTS trg_journal_entry_lines_updated_at AFTER UPDATE ON journal_entry_lines FOR EACH ROW BEGIN
  UPDATE journal_entry_lines SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- tax_rates (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS tax_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(120) NOT NULL,
  code VARCHAR(40) NOT NULL,
  rate NUMERIC(8,2) NOT NULL DEFAULT 0,
  type VARCHAR(30) NOT NULL DEFAULT 'both',
  is_default INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  description VARCHAR(300) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS tax_rates_code_unique ON tax_rates ("code");
CREATE TRIGGER IF NOT EXISTS trg_tax_rates_updated_at AFTER UPDATE ON tax_rates FOR EACH ROW BEGIN
  UPDATE tax_rates SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- expense_categories (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS expense_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(100) NOT NULL,
  code VARCHAR(50) NULL,
  description TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS expense_categories_code_unique ON expense_categories ("code");
CREATE INDEX IF NOT EXISTS expense_categories_is_active_index ON expense_categories ("is_active");
CREATE TRIGGER IF NOT EXISTS trg_expense_categories_updated_at AFTER UPDATE ON expense_categories FOR EACH ROW BEGIN
  UPDATE expense_categories SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- expenses (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  expense_number VARCHAR(50) NOT NULL,
  expense_category_id INTEGER NOT NULL,
  account_id INTEGER NULL,
  user_id INTEGER NULL,
  cash_drawer_session_id INTEGER NULL,
  amount NUMERIC(15,2) NOT NULL,
  date TEXT NOT NULL,
  payment_method VARCHAR(50) NOT NULL DEFAULT 'cash',
  reference_number VARCHAR(100) NULL,
  payee VARCHAR(255) NULL,
  description TEXT NULL,
  receipt_path VARCHAR(500) NULL,
  is_recurring INTEGER NOT NULL DEFAULT 0,
  recurring_frequency VARCHAR(50) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  deleted_at TEXT NULL,
  terminal_id INTEGER NULL,
  CONSTRAINT expenses_expense_category_id_fk FOREIGN KEY (expense_category_id) REFERENCES expense_categories (id) ON DELETE CASCADE,
  CONSTRAINT expenses_account_id_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
  CONSTRAINT expenses_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_expenses_terminal_id ON expenses ("terminal_id");
CREATE UNIQUE INDEX IF NOT EXISTS expenses_expense_number_unique ON expenses ("expense_number");
CREATE INDEX IF NOT EXISTS expenses_expense_number_index ON expenses ("expense_number");
CREATE INDEX IF NOT EXISTS expenses_date_category_index ON expenses ("date", "expense_category_id");
CREATE INDEX IF NOT EXISTS expenses_payment_method_date_index ON expenses ("payment_method", "date");
CREATE TRIGGER IF NOT EXISTS trg_expenses_updated_at AFTER UPDATE ON expenses FOR EACH ROW BEGIN
  UPDATE expenses SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---- Idempotent seeds (mirrors the Laravel migrations) ----
-- Default Cash in Hand (Drawer) account, only when the table is empty.
INSERT INTO accounts (name, type, code, icon, color, bank_name, account_number, opening_balance, current_balance, is_active, is_default, notes, created_at, updated_at)
SELECT 'Cash in Hand (Drawer)', 'cash', 'cash_drawer', 'drawer', '#10b981', NULL, NULL, 0, 0, 1, 1, 'Primary cash counter / drawer balance', datetime('now'), datetime('now')

WHERE NOT EXISTS (SELECT 1 FROM accounts);

-- Standard Chart of Accounts (2026_10_29_000001).
INSERT OR IGNORE INTO chart_of_accounts (code, name, account_type, sub_type, normal_balance, system_key, opening_balance, is_system, is_active, description, created_at, updated_at) VALUES
('1010', 'Cash & Bank Equivalents (Treasury)', 'asset', 'cash_bank', 'debit', 'cash_and_banks', 0, 1, 1, 'Cash in hand, active drawers, commercial bank accounts, and mobile wallets', datetime('now'), datetime('now')),
('1200', 'Accounts Receivable (Trade Debtors)', 'asset', 'accounts_receivable', 'debit', 'accounts_receivable', 0, 1, 1, 'Receivable balances due from credit customers', datetime('now'), datetime('now')),
('1300', 'Merchandise Inventory (Stock-on-Hand)', 'asset', 'inventory', 'debit', 'merchandise_inventory', 0, 1, 1, 'On-hand product inventory valued at weighted-average cost', datetime('now'), datetime('now')),
('1400', 'Input Tax Receivable (Purchase GST/VAT)', 'asset', 'tax_receivable', 'debit', 'input_tax_receivable', 0, 1, 1, 'Input sales tax / VAT paid on supplier purchases claimable against output tax', datetime('now'), datetime('now')),
('1500', 'Prepayments & Supplier Advances', 'asset', 'current_asset', 'debit', 'supplier_advances', 0, 0, 1, 'Advance payments, security deposits, and prepaid store expenses', datetime('now'), datetime('now')),
('1600', 'Store Equipment, Fixtures & Fixed Assets', 'asset', 'fixed_asset', 'debit', 'fixed_assets', 0, 0, 1, 'Shelving, refrigerators, generators, POS hardware, and vehicles', datetime('now'), datetime('now')),
('2100', 'Accounts Payable (Trade Creditors)', 'liability', 'accounts_payable', 'credit', 'accounts_payable', 0, 1, 1, 'Payable balances owed to pharmaceutical & wholesale suppliers', datetime('now'), datetime('now')),
('2200', 'Output Tax Payable (Sales GST/VAT)', 'liability', 'tax_payable', 'credit', 'output_tax_payable', 0, 1, 1, 'Output GST / VAT collected on customer sales invoices', datetime('now'), datetime('now')),
('2300', 'Withholding Tax (WHT) & Statutory Dues Payable', 'liability', 'tax_payable', 'credit', 'withholding_tax_payable', 0, 0, 1, 'Withholding tax deducted on supplier payments and statutory obligations', datetime('now'), datetime('now')),
('2400', 'Accrued Expenses & Short-Term Liabilities', 'liability', 'current_liability', 'credit', 'accrued_liabilities', 0, 0, 1, 'Unpaid utility bills, rent accruals, and customer credit notes', datetime('now'), datetime('now')),
('3100', 'Owner''s Capital & Opening Equity Reserve', 'equity', 'equity', 'credit', 'owners_capital', 0, 1, 1, 'Owner capital contributions and opening inventory/treasury equity reserve', datetime('now'), datetime('now')),
('3200', 'Owner''s Drawings & Distributions', 'equity', 'equity', 'debit', 'owners_drawings', 0, 0, 1, 'Personal withdrawals and profit distributions to owners/partners', datetime('now'), datetime('now')),
('3300', 'Retained Earnings & Cumulative Net Income', 'equity', 'equity', 'credit', 'retained_earnings', 0, 1, 1, 'Accumulated net operating earnings retained in the business', datetime('now'), datetime('now')),
('4100', 'Gross Sales Revenue (Retail & Wholesale)', 'revenue', 'sales_revenue', 'credit', 'gross_sales_revenue', 0, 1, 1, 'Gross revenue from retail counter and wholesale distribution sales', datetime('now'), datetime('now')),
('4200', 'Sales Returns & Allowances (Contra-Revenue)', 'revenue', 'contra_revenue', 'debit', 'sales_returns', 0, 1, 1, 'Merchandise returned by customers (net of tax)', datetime('now'), datetime('now')),
('4300', 'Sales Discounts Allowed (Contra-Revenue)', 'revenue', 'contra_revenue', 'debit', 'sales_discounts', 0, 1, 1, 'Line-item and invoice-level promotional/trade discounts granted to customers', datetime('now'), datetime('now')),
('4400', 'Other Operating Income & Supplier Rebates', 'revenue', 'other_income', 'credit', 'other_income', 0, 0, 1, 'Purchase trade discounts, supplier rebates, and miscellaneous income', datetime('now'), datetime('now')),
('5100', 'Cost of Goods Sold (COGS)', 'expense', 'cogs', 'debit', 'cost_of_goods_sold', 0, 1, 1, 'Direct inventory cost of items sold (net of returned item cost)', datetime('now'), datetime('now')),
('5200', 'Inventory Shrinkage, Quarantine & Expiry Write-Offs', 'expense', 'cogs', 'debit', 'inventory_shrinkage', 0, 1, 1, 'Expired batch disposals, quarantine write-offs, and negative stocktake variances', datetime('now'), datetime('now')),
('5300', 'Store Operating & Administrative Expenses (OpEx)', 'expense', 'operating_expense', 'debit', 'operating_expenses', 0, 1, 1, 'Rent, salaries, electricity, delivery fuel, and general store expenses', datetime('now'), datetime('now')),
('5400', 'Depreciation & Amortization Expense', 'expense', 'operating_expense', 'debit', 'depreciation_expense', 0, 0, 1, 'Periodic depreciation of store equipment, fixtures, and vehicles', datetime('now'), datetime('now'));

-- Standard statutory tax rates (2026_10_29_000001).
INSERT OR IGNORE INTO tax_rates (name, code, rate, type, is_default, is_active, description, created_at, updated_at) VALUES
('Standard GST / VAT (18%)', 'GST-18', 18.00, 'both', 1, 1, 'Standard statutory General Sales Tax (18%)', datetime('now'), datetime('now')),
('Standard GST (17%)', 'GST-17', 17.00, 'both', 0, 1, 'Standard Sales Tax 17%', datetime('now'), datetime('now')),
('Reduced Retail / Pharma Tax (5%)', 'GST-5', 5.00, 'both', 0, 1, 'Reduced statutory tax rate (5%)', datetime('now'), datetime('now')),
('Further Tax - Unregistered Buyer (4%)', 'FT-4', 4.00, 'sales', 0, 1, 'Further tax on wholesale supplies to unregistered persons', datetime('now'), datetime('now')),
('Advance / Withholding Tax u/s 236G/H (1%)', 'WHT-1', 1.00, 'withholding', 0, 1, 'Advance withholding tax on distribution / retail supplies', datetime('now'), datetime('now')),
('Zero-Rated / Essential Medicine (0%)', 'ZERO-0', 0.00, 'both', 0, 1, 'Zero-rated / Essential pharmaceutical or grocery supplies', datetime('now'), datetime('now'));

-- Default expense categories (2026_10_23_000010).
INSERT OR IGNORE INTO expense_categories (name, code, description, is_active, created_at, updated_at) VALUES
('Shop / Premises Rent', 'rent', 'Store, shop, warehouse or premises rent', 1, datetime('now'), datetime('now')),
('Salaries & Staff Wages', 'salaries', 'Staff monthly salaries, commission, and daily wages', 1, datetime('now'), datetime('now')),
('Electricity & Utilities', 'utilities', 'WAPDA / K-Electric, Sui Gas, Water, and utility bills', 1, datetime('now'), datetime('now')),
('Generator & Fuel', 'fuel', 'Petrol/diesel for generator, delivery bikes, or UPS', 1, datetime('now'), datetime('now')),
('Tea & Refreshments (Kharcha)', 'refreshments', 'Daily staff tea, customer hospitality, and store petty cash', 1, datetime('now'), datetime('now')),
('Maintenance & Repairs', 'maintenance', 'AC servicing, electrical, furniture, shop fixtures repairs', 1, datetime('now'), datetime('now')),
('Packaging & Bags', 'packaging', 'Shopping shopper bags, medicine covers, cartons, tape', 1, datetime('now'), datetime('now')),
('Delivery, Courier & Carriage', 'delivery', 'Delivery boy fuel, local cargo, courier charges', 1, datetime('now'), datetime('now')),
('Printing & Office Supplies', 'stationery', 'Thermal paper rolls, invoice pads, stationery, cleaning items', 1, datetime('now'), datetime('now')),
('Licenses, Taxes & Fees', 'licenses', 'Drug license renewal, trade license, municipal taxes', 1, datetime('now'), datetime('now')),
('Bank & POS Card Charges', 'bank_charges', 'Bank transaction fees, POS machine merchant swipe charges', 1, datetime('now'), datetime('now')),
('Marketing & Signboards', 'marketing', 'Shop signboards, banners, social media promotions', 1, datetime('now'), datetime('now')),
('Miscellaneous / General', 'miscellaneous', 'Other general operational and ad-hoc business expenses', 1, datetime('now'), datetime('now'));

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
-- ---------- employees (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  employee_code VARCHAR(40) NOT NULL,
  user_id INTEGER NULL,
  name VARCHAR(150) NOT NULL,
  phone VARCHAR(50) NULL,
  email VARCHAR(150) NULL,
  cnic VARCHAR(50) NULL,
  address VARCHAR(500) NULL,
  department VARCHAR(100) NOT NULL DEFAULT 'Sales & Counter',
  designation VARCHAR(100) NOT NULL DEFAULT 'Sales Associate',
  employment_type VARCHAR(40) NOT NULL DEFAULT 'full_time',
  joining_date TEXT NULL,
  shift_name VARCHAR(80) NOT NULL DEFAULT 'Regular Shift',
  shift_start VARCHAR(10) NOT NULL DEFAULT '09:00',
  shift_end VARCHAR(10) NOT NULL DEFAULT '18:00',
  working_days_per_month INTEGER NOT NULL DEFAULT 26,
  basic_salary NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  default_allowances NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  hourly_overtime_rate NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  commission_type VARCHAR(40) NOT NULL DEFAULT 'none',
  commission_rate NUMERIC(10,2) NOT NULL DEFAULT 0.00,
  monthly_sales_target NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  target_bonus_amount NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  payment_method VARCHAR(30) NOT NULL DEFAULT 'cash',
  bank_name VARCHAR(120) NULL,
  bank_account_number VARCHAR(100) NULL,
  advance_balance NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  status VARCHAR(30) NOT NULL DEFAULT 'active',
  notes TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS employees_employee_code_unique ON employees ("employee_code");
CREATE INDEX IF NOT EXISTS employees_user_id_index ON employees ("user_id");
CREATE INDEX IF NOT EXISTS employees_department_index ON employees ("department");
CREATE INDEX IF NOT EXISTS employees_status_index ON employees ("status");
CREATE TRIGGER IF NOT EXISTS trg_employees_updated_at AFTER UPDATE ON employees FOR EACH ROW BEGIN
  UPDATE employees SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- employee_attendances (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS employee_attendances (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  employee_id INTEGER NOT NULL,
  date TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'present',
  check_in VARCHAR(10) NULL,
  check_out VARCHAR(10) NULL,
  late_minutes INTEGER NOT NULL DEFAULT 0,
  overtime_hours NUMERIC(6,2) NOT NULL DEFAULT 0.00,
  fine_amount NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  notes VARCHAR(300) NULL,
  recorded_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT employee_attendances_employee_id_fk FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS employee_attendances_employee_id_date_unique ON employee_attendances ("employee_id", "date");
CREATE INDEX IF NOT EXISTS employee_attendances_date_index ON employee_attendances ("date");
CREATE INDEX IF NOT EXISTS employee_attendances_status_index ON employee_attendances ("status");
CREATE TRIGGER IF NOT EXISTS trg_employee_attendances_updated_at AFTER UPDATE ON employee_attendances FOR EACH ROW BEGIN
  UPDATE employee_attendances SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- employee_advances (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS employee_advances (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  advance_number VARCHAR(50) NOT NULL,
  employee_id INTEGER NOT NULL,
  type VARCHAR(30) NOT NULL DEFAULT 'advance',
  amount NUMERIC(15,2) NOT NULL,
  balance_after NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  date TEXT NOT NULL,
  payment_method VARCHAR(30) NOT NULL DEFAULT 'cash',
  account_id INTEGER NULL,
  payroll_item_id INTEGER NULL,
  reference_number VARCHAR(100) NULL,
  description VARCHAR(400) NULL,
  created_by INTEGER NULL,
  payment_source TEXT NULL,
  deleted_at TEXT NULL,
  deleted_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT employee_advances_employee_id_fk FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS employee_advances_advance_number_unique ON employee_advances ("advance_number");
CREATE INDEX IF NOT EXISTS employee_advances_type_index ON employee_advances ("type");
CREATE INDEX IF NOT EXISTS employee_advances_date_index ON employee_advances ("date");
CREATE INDEX IF NOT EXISTS employee_advances_account_id_index ON employee_advances ("account_id");
CREATE INDEX IF NOT EXISTS employee_advances_payroll_item_id_index ON employee_advances ("payroll_item_id");
CREATE INDEX IF NOT EXISTS idx_employee_advances_employee_date ON employee_advances ("employee_id", "date");
CREATE INDEX IF NOT EXISTS idx_employee_advances_reference_number ON employee_advances ("reference_number");
CREATE TRIGGER IF NOT EXISTS trg_employee_advances_updated_at AFTER UPDATE ON employee_advances FOR EACH ROW BEGIN
  UPDATE employee_advances SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- payroll_runs (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS payroll_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  run_number VARCHAR(50) NOT NULL,
  period_month VARCHAR(7) NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'draft',
  total_basic NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_allowances NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_overtime NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_commissions NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_bonuses NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_deductions NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_advance_deductions NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_net_payable NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_paid NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  notes TEXT NULL,
  generated_by INTEGER NULL,
  paid_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_run_number_unique ON payroll_runs ("run_number");
CREATE UNIQUE INDEX IF NOT EXISTS payroll_runs_period_month_unique ON payroll_runs ("period_month");
CREATE INDEX IF NOT EXISTS payroll_runs_status_index ON payroll_runs ("status");
CREATE TRIGGER IF NOT EXISTS trg_payroll_runs_updated_at AFTER UPDATE ON payroll_runs FOR EACH ROW BEGIN
  UPDATE payroll_runs SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- payroll_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS payroll_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  payroll_run_id INTEGER NOT NULL,
  employee_id INTEGER NOT NULL,
  working_days INTEGER NOT NULL DEFAULT 26,
  present_days INTEGER NOT NULL DEFAULT 0,
  absent_days INTEGER NOT NULL DEFAULT 0,
  late_days INTEGER NOT NULL DEFAULT 0,
  half_days INTEGER NOT NULL DEFAULT 0,
  leave_days INTEGER NOT NULL DEFAULT 0,
  overtime_hours NUMERIC(6,2) NOT NULL DEFAULT 0.00,
  basic_salary NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  allowances NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  overtime_pay NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  sales_invoices_count INTEGER NOT NULL DEFAULT 0,
  sales_volume NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  sales_gross_profit NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  sales_commission NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  target_bonus NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  other_bonus NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  gross_earnings NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  absence_deduction NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  late_or_fine_deduction NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  advance_deduction NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  other_deduction NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  total_deductions NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  net_payable NUMERIC(15,2) NOT NULL DEFAULT 0.00,
  payment_status VARCHAR(30) NOT NULL DEFAULT 'unpaid',
  payment_method VARCHAR(30) NULL,
  account_id INTEGER NULL,
  expense_id INTEGER NULL,
  paid_at TEXT NULL,
  notes VARCHAR(400) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT payroll_items_payroll_run_id_fk FOREIGN KEY (payroll_run_id) REFERENCES payroll_runs (id) ON DELETE CASCADE,
  CONSTRAINT payroll_items_employee_id_fk FOREIGN KEY (employee_id) REFERENCES employees (id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS payroll_items_payroll_run_id_employee_id_unique ON payroll_items ("payroll_run_id", "employee_id");
CREATE INDEX IF NOT EXISTS payroll_items_payment_status_index ON payroll_items ("payment_status");
CREATE INDEX IF NOT EXISTS idx_payroll_items_employee_id ON payroll_items ("employee_id");
CREATE TRIGGER IF NOT EXISTS trg_payroll_items_updated_at AFTER UPDATE ON payroll_items FOR EACH ROW BEGIN
  UPDATE payroll_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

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
-- ---------- cash_drawer_sessions (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS cash_drawer_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  user_id INTEGER NULL,
  opened_at TEXT NOT NULL,
  closed_at TEXT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK ("status" IN ('open','closed')),
  opening_balance NUMERIC(15,2) NOT NULL DEFAULT 0,
  closing_balance_expected NUMERIC(15,2) NOT NULL DEFAULT 0,
  closing_balance_actual NUMERIC(15,2) NULL,
  difference NUMERIC(15,2) NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  terminal_id INTEGER NULL,
  CONSTRAINT fk_cash_drawer_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_cash_drawer_sessions_terminal_id ON cash_drawer_sessions ("terminal_id");
CREATE INDEX IF NOT EXISTS idx_cash_drawer_sessions_user_id ON cash_drawer_sessions ("user_id");
CREATE INDEX IF NOT EXISTS idx_cash_drawer_sessions_opened_at ON cash_drawer_sessions ("opened_at");
CREATE INDEX IF NOT EXISTS idx_cash_drawer_sessions_closed_at ON cash_drawer_sessions ("closed_at");
CREATE INDEX IF NOT EXISTS idx_cash_drawer_sessions_status ON cash_drawer_sessions ("status");
CREATE TRIGGER IF NOT EXISTS trg_cash_drawer_sessions_updated_at AFTER UPDATE ON cash_drawer_sessions FOR EACH ROW BEGIN
  UPDATE cash_drawer_sessions SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- cash_drawer_transactions (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS cash_drawer_transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  session_id INTEGER NOT NULL,
  user_id INTEGER NULL,
  type VARCHAR(50) NOT NULL,
  amount NUMERIC(15,2) NOT NULL,
  reference_type VARCHAR(100) NULL,
  reference_id INTEGER NULL,
  notes VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  terminal_id INTEGER NULL,
  CONSTRAINT fk_cash_drawer_txns_session FOREIGN KEY (session_id) REFERENCES cash_drawer_sessions (id) ON DELETE CASCADE,
  CONSTRAINT fk_cash_drawer_txns_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_cash_drawer_transactions_terminal_id ON cash_drawer_transactions ("terminal_id");
CREATE INDEX IF NOT EXISTS idx_cash_drawer_txns_user_id ON cash_drawer_transactions ("user_id");
CREATE INDEX IF NOT EXISTS idx_cash_drawer_txns_type ON cash_drawer_transactions ("type");
CREATE INDEX IF NOT EXISTS idx_cash_drawer_txns_reference_id ON cash_drawer_transactions ("reference_id");
CREATE INDEX IF NOT EXISTS idx_cash_drawer_txns_session_type ON cash_drawer_transactions ("session_id", "type");
CREATE TRIGGER IF NOT EXISTS trg_cash_drawer_transactions_updated_at AFTER UPDATE ON cash_drawer_transactions FOR EACH ROW BEGIN
  UPDATE cash_drawer_transactions SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Stocktake ----------
-- ---------- stocktake_sessions (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS stocktake_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  reference_no VARCHAR(255) NOT NULL,
  session_type TEXT NOT NULL DEFAULT 'full' CHECK ("session_type" IN ('full','cycle')),
  is_blind INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft','in_progress','pending_review','finalized','cancelled')),
  scope_type VARCHAR(255) NULL,
  scope_id INTEGER NULL,
  notes TEXT NULL,
  user_id INTEGER NULL,
  stock_adjustment_id INTEGER NULL,
  started_at TEXT NULL,
  completed_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_stocktake_sessions_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_stocktake_sessions_adj FOREIGN KEY (stock_adjustment_id) REFERENCES stock_adjustments (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stocktake_sessions_reference_no ON stocktake_sessions ("reference_no");
CREATE INDEX IF NOT EXISTS idx_stocktake_sessions_status ON stocktake_sessions ("status");
CREATE INDEX IF NOT EXISTS idx_stocktake_sessions_user_id ON stocktake_sessions ("user_id");
CREATE INDEX IF NOT EXISTS idx_stocktake_sessions_stock_adjustment_id ON stocktake_sessions ("stock_adjustment_id");
CREATE INDEX IF NOT EXISTS idx_stocktake_sessions_scope ON stocktake_sessions ("scope_type", "scope_id");
CREATE TRIGGER IF NOT EXISTS trg_stocktake_sessions_updated_at AFTER UPDATE ON stocktake_sessions FOR EACH ROW BEGIN
  UPDATE stocktake_sessions SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- stocktake_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS stocktake_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  stocktake_session_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  batch_number VARCHAR(255) NULL,
  expiry_date TEXT NULL,
  system_qty NUMERIC(18,3) NOT NULL DEFAULT 0,
  counted_qty NUMERIC(18,3) NULL,
  variance_qty NUMERIC(18,3) NOT NULL DEFAULT 0,
  variance_value NUMERIC(18,2) NOT NULL DEFAULT 0,
  unit_purchase_price NUMERIC(18,4) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','counted')),
  discrepancy_reason TEXT NULL,
  counted_by INTEGER NULL,
  counted_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_stocktake_items_session FOREIGN KEY (stocktake_session_id) REFERENCES stocktake_sessions (id) ON DELETE CASCADE,
  CONSTRAINT fk_stocktake_items_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE RESTRICT,
  CONSTRAINT fk_stocktake_items_counter FOREIGN KEY (counted_by) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_stocktake_items_product_batch ON stocktake_items ("product_id", "batch_number");
CREATE INDEX IF NOT EXISTS idx_stocktake_items_counted_by ON stocktake_items ("counted_by");
CREATE TRIGGER IF NOT EXISTS trg_stocktake_items_updated_at AFTER UPDATE ON stocktake_items FOR EACH ROW BEGIN
  UPDATE stocktake_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Stock disposals ----------
-- ---------- stock_disposals (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS stock_disposals (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  disposal_number VARCHAR(50) NOT NULL,
  disposal_date TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'quarantined',
  cause VARCHAR(50) NOT NULL,
  disposal_method VARCHAR(50) NOT NULL DEFAULT 'quarantine_holding',
  reference_no VARCHAR(100) NULL,
  witness_name VARCHAR(191) NULL,
  witness_designation VARCHAR(191) NULL,
  notes TEXT NULL,
  total_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_cost_value NUMERIC(15,2) NOT NULL DEFAULT 0,
  total_retail_value NUMERIC(15,2) NOT NULL DEFAULT 0,
  has_narcotics INTEGER NOT NULL DEFAULT 0,
  record_expense INTEGER NOT NULL DEFAULT 1,
  stock_adjustment_id INTEGER NULL,
  expense_id INTEGER NULL,
  created_by INTEGER NULL,
  disposed_by INTEGER NULL,
  disposed_at TEXT NULL,
  restored_by INTEGER NULL,
  restored_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_stock_disposals_adj FOREIGN KEY (stock_adjustment_id) REFERENCES stock_adjustments (id) ON DELETE SET NULL,
  CONSTRAINT fk_stock_disposals_creator FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_stock_disposals_disposer FOREIGN KEY (disposed_by) REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT fk_stock_disposals_restorer FOREIGN KEY (restored_by) REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_disposals_number ON stock_disposals ("disposal_number");
CREATE INDEX IF NOT EXISTS idx_stock_disposals_number ON stock_disposals ("disposal_number");
CREATE INDEX IF NOT EXISTS idx_stock_disposals_date ON stock_disposals ("disposal_date");
CREATE INDEX IF NOT EXISTS idx_stock_disposals_status ON stock_disposals ("status");
CREATE INDEX IF NOT EXISTS idx_stock_disposals_cause ON stock_disposals ("cause");
CREATE INDEX IF NOT EXISTS idx_stock_disposals_created_by ON stock_disposals ("created_by");
CREATE INDEX IF NOT EXISTS idx_stock_disposals_stock_adjustment_id ON stock_disposals ("stock_adjustment_id");
CREATE TRIGGER IF NOT EXISTS trg_stock_disposals_updated_at AFTER UPDATE ON stock_disposals FOR EACH ROW BEGIN
  UPDATE stock_disposals SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- stock_disposal_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS stock_disposal_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  stock_disposal_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  batch_id INTEGER NULL,
  batch_number VARCHAR(191) NULL,
  expiry_date TEXT NULL,
  pack_size INTEGER NOT NULL DEFAULT 1,
  previous_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
  dispose_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
  remaining_qty NUMERIC(12,2) NOT NULL DEFAULT 0,
  unit_purchase_price NUMERIC(15,2) NOT NULL DEFAULT 0,
  unit_sale_price NUMERIC(15,2) NOT NULL DEFAULT 0,
  cost_value NUMERIC(15,2) NOT NULL DEFAULT 0,
  retail_value NUMERIC(15,2) NOT NULL DEFAULT 0,
  item_note VARCHAR(500) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_stock_disposal_items_disposal FOREIGN KEY (stock_disposal_id) REFERENCES stock_disposals (id) ON DELETE CASCADE,
  CONSTRAINT fk_stock_disposal_items_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT fk_stock_disposal_items_batch FOREIGN KEY (batch_id) REFERENCES batches (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_disposal_items_disposal_id ON stock_disposal_items ("stock_disposal_id");
CREATE INDEX IF NOT EXISTS idx_stock_disposal_items_product_id ON stock_disposal_items ("product_id");
CREATE INDEX IF NOT EXISTS idx_stock_disposal_items_batch_id ON stock_disposal_items ("batch_id");
CREATE TRIGGER IF NOT EXISTS trg_stock_disposal_items_updated_at AFTER UPDATE ON stock_disposal_items FOR EACH ROW BEGIN
  UPDATE stock_disposal_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Backups (Laravel table names: backup_logs / backup_schedules) ----------
-- ---------- backup_logs (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS backup_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  filename VARCHAR(255) NOT NULL,
  type VARCHAR(255) NOT NULL,
  size INTEGER NOT NULL DEFAULT 0,
  path VARCHAR(255) NOT NULL,
  metadata TEXT NULL,
  created_by VARCHAR(255) NULL,
  is_automated INTEGER NOT NULL DEFAULT 0,
  storage_destination VARCHAR(30) NOT NULL DEFAULT 'local',
  remote_path VARCHAR(255) NULL,
  remote_file_id VARCHAR(255) NULL,
  remote_status TEXT NOT NULL DEFAULT 'skipped' CHECK ("remote_status" IN ('pending','success','failed','skipped')),
  remote_error TEXT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','completed','failed','restored')),
  error_message TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_backup_logs_filename ON backup_logs ("filename");
CREATE INDEX IF NOT EXISTS idx_backup_logs_status_created ON backup_logs ("status", "created_at");
CREATE INDEX IF NOT EXISTS idx_backup_logs_type_created ON backup_logs ("type", "created_at");
CREATE TRIGGER IF NOT EXISTS trg_backup_logs_updated_at AFTER UPDATE ON backup_logs FOR EACH ROW BEGIN
  UPDATE backup_logs SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- backup_schedules (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS backup_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  is_automated INTEGER NOT NULL DEFAULT 0,
  frequency VARCHAR(20) NOT NULL DEFAULT 'daily',
  time_of_day VARCHAR(10) NOT NULL DEFAULT '02:00',
  day_of_week INTEGER NULL DEFAULT 0,
  day_of_month INTEGER NULL DEFAULT 1,
  backup_type VARCHAR(20) NOT NULL DEFAULT 'full',
  retention_days INTEGER NOT NULL DEFAULT 30,
  max_backups_keep INTEGER NOT NULL DEFAULT 10,
  custom_backup_path VARCHAR(500) NULL,
  storage_destination VARCHAR(30) NOT NULL DEFAULT 'local',
  destination_config TEXT NULL,
  notify_on_failure INTEGER NOT NULL DEFAULT 1,
  notification_email VARCHAR(255) NULL,
  last_run_at TEXT NULL,
  last_run_status VARCHAR(20) NOT NULL DEFAULT 'none',
  last_error_message TEXT NULL,
  next_run_at TEXT NULL,
  offsite_path VARCHAR(500) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TRIGGER IF NOT EXISTS trg_backup_schedules_updated_at AFTER UPDATE ON backup_schedules FOR EACH ROW BEGIN
  UPDATE backup_schedules SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- backup_encryption (Phase 1 encrypted backups, opt-in) ----------
CREATE TABLE IF NOT EXISTS backup_encryption (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,
  key_id VARCHAR(64) NULL,
  mk_by_password TEXT NULL,
  mk_by_recovery TEXT NULL,
  mk_by_machine TEXT NULL,
  password_set_at TEXT NULL,
  recovery_created_at TEXT NULL,
  confirmed_at TEXT NULL,
  last_encrypted_backup_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ---------- Barcode templates (with Laravel's 7 seeded presets, inserted only when empty) ----------
-- ---------- barcode_templates (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS barcode_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  paper_type VARCHAR(255) NOT NULL DEFAULT 'roll',
  width_mm NUMERIC(6,2) NOT NULL,
  height_mm NUMERIC(6,2) NOT NULL,
  orientation VARCHAR(255) NOT NULL DEFAULT 'landscape',
  `columns` INTEGER NOT NULL DEFAULT 1,
  `rows` INTEGER NOT NULL DEFAULT 1,
  gap_x_mm NUMERIC(6,2) NOT NULL DEFAULT 0,
  gap_y_mm NUMERIC(6,2) NOT NULL DEFAULT 0,
  margin_top_mm NUMERIC(6,2) NOT NULL DEFAULT 0,
  margin_left_mm NUMERIC(6,2) NOT NULL DEFAULT 0,
  margin_right_mm NUMERIC(6,2) NOT NULL DEFAULT 0,
  margin_bottom_mm NUMERIC(6,2) NOT NULL DEFAULT 0,
  layout_options TEXT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_barcode_templates_is_default ON barcode_templates ("is_default");
CREATE TRIGGER IF NOT EXISTS trg_barcode_templates_updated_at AFTER UPDATE ON barcode_templates FOR EACH ROW BEGIN
  UPDATE barcode_templates SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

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
-- ---------- document_histories (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS document_histories (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  user_id INTEGER NULL,
  entity_type VARCHAR(120) NOT NULL,
  entity_id INTEGER NOT NULL,
  action VARCHAR(30) NOT NULL,
  reason TEXT NULL,
  before_payload TEXT NULL,
  after_payload TEXT NULL,
  diff TEXT NULL,
  terminal_id INTEGER NULL,
  summary TEXT NULL,
  prev_hash VARCHAR(80) NULL,
  entry_hash VARCHAR(80) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_document_histories_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_document_histories_entity ON document_histories ("entity_type", "entity_id");
CREATE INDEX IF NOT EXISTS idx_document_histories_user_id ON document_histories ("user_id");
CREATE INDEX IF NOT EXISTS idx_document_histories_action ON document_histories ("action");
CREATE TRIGGER IF NOT EXISTS trg_document_histories_updated_at AFTER UPDATE ON document_histories FOR EACH ROW BEGIN
  UPDATE document_histories SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Phase A parity: Trade Schemes ----------
-- ---------- trade_schemes (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS trade_schemes (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  name VARCHAR(255) NOT NULL,
  scheme_type VARCHAR(50) NOT NULL DEFAULT 'ratio',
  target_type VARCHAR(50) NOT NULL DEFAULT 'product',
  target_id INTEGER NOT NULL,
  bonus_type VARCHAR(50) NOT NULL DEFAULT 'pack',
  customer_id INTEGER NULL,
  sale_type VARCHAR(50) NOT NULL DEFAULT 'all',
  start_date TEXT NULL,
  end_date TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 0,
  notes TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_trade_schemes_active_dates ON trade_schemes ("is_active", "start_date", "end_date");
CREATE INDEX IF NOT EXISTS idx_trade_schemes_target ON trade_schemes ("target_type", "target_id");
CREATE INDEX IF NOT EXISTS idx_trade_schemes_customer ON trade_schemes ("customer_id");
CREATE INDEX IF NOT EXISTS idx_trade_schemes_priority ON trade_schemes ("priority");
CREATE TRIGGER IF NOT EXISTS trg_trade_schemes_updated_at AFTER UPDATE ON trade_schemes FOR EACH ROW BEGIN
  UPDATE trade_schemes SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- trade_scheme_slabs (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS trade_scheme_slabs (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  trade_scheme_id INTEGER NOT NULL,
  min_qty NUMERIC(15,3) NOT NULL,
  max_qty NUMERIC(15,3) NULL,
  bonus_qty NUMERIC(15,3) NOT NULL,
  bonus_product_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_trade_scheme_slabs_scheme
    FOREIGN KEY (trade_scheme_id) REFERENCES trade_schemes (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_trade_scheme_slabs_scheme ON trade_scheme_slabs ("trade_scheme_id", "min_qty");
CREATE TRIGGER IF NOT EXISTS trg_trade_scheme_slabs_updated_at AFTER UPDATE ON trade_scheme_slabs FOR EACH ROW BEGIN
  UPDATE trade_scheme_slabs SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Phase A parity: Operator PINs ----------
-- ---------- operator_pins (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS operator_pins (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  owner_type TEXT NOT NULL CHECK ("owner_type" IN ('user','employee')),
  owner_id INTEGER NOT NULL,
  module VARCHAR(50) NOT NULL DEFAULT 'all',
  pin_hash VARCHAR(255) NOT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS operator_pins_owner_module_unique ON operator_pins ("owner_type", "owner_id", "module");
CREATE INDEX IF NOT EXISTS operator_pins_module_index ON operator_pins ("module");
CREATE TRIGGER IF NOT EXISTS trg_operator_pins_updated_at AFTER UPDATE ON operator_pins FOR EACH ROW BEGIN
  UPDATE operator_pins SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Phase A parity: Customer regular items (Make Regular Customer) ----------
-- ---------- customer_regular_items (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS customer_regular_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  pack_quantity INTEGER NOT NULL DEFAULT 0,
  unit_quantity INTEGER NOT NULL DEFAULT 1,
  dosage_notes VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT customer_regular_items_customer_id_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT customer_regular_items_product_id_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_cri_customer_id ON customer_regular_items ("customer_id");
CREATE INDEX IF NOT EXISTS idx_cri_product_id ON customer_regular_items ("product_id");
CREATE TRIGGER IF NOT EXISTS trg_customer_regular_items_updated_at AFTER UPDATE ON customer_regular_items FOR EACH ROW BEGIN
  UPDATE customer_regular_items SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- fbr_sync_queue (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS fbr_sync_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  document_type VARCHAR(255) NOT NULL,
  document_id INTEGER NOT NULL,
  status VARCHAR(255) NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  payload TEXT NULL,
  fbr_invoice_number VARCHAR(255) NULL,
  response TEXT NULL,
  synced_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS fbr_sync_queue_document_unique ON fbr_sync_queue ("document_type", "document_id");
CREATE INDEX IF NOT EXISTS fbr_sync_queue_status_index ON fbr_sync_queue ("status");
CREATE TRIGGER IF NOT EXISTS trg_fbr_sync_queue_updated_at AFTER UPDATE ON fbr_sync_queue FOR EACH ROW BEGIN
  UPDATE fbr_sync_queue SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Supplier Product Positions ----------
-- ---------- supplier_product_positions (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS supplier_product_positions (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_product_pos ON supplier_product_positions ("supplier_id", "product_id");
CREATE INDEX IF NOT EXISTS idx_spp_supplier_pos ON supplier_product_positions ("supplier_id", "position");
CREATE TRIGGER IF NOT EXISTS trg_supplier_product_positions_updated_at AFTER UPDATE ON supplier_product_positions FOR EACH ROW BEGIN
  UPDATE supplier_product_positions SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- Cold Chain Logs & Document Sequences ----------
-- ---------- cold_chain_logs (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS cold_chain_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  product_id INTEGER NULL,
  batch_id INTEGER NULL,
  temperature NUMERIC(6,2) NULL,
  recorded_at TEXT NULL,
  notes TEXT NULL,
  user_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_ccl_product ON cold_chain_logs ("product_id");
CREATE INDEX IF NOT EXISTS idx_ccl_recorded ON cold_chain_logs ("recorded_at");
CREATE TRIGGER IF NOT EXISTS trg_cold_chain_logs_updated_at AFTER UPDATE ON cold_chain_logs FOR EACH ROW BEGIN
  UPDATE cold_chain_logs SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- document_sequences (from schema.sql) ----------
CREATE TABLE IF NOT EXISTS document_sequences (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  prefix VARCHAR(32) NOT NULL,
  last_number INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_doc_seq_prefix ON document_sequences ("prefix");
CREATE TRIGGER IF NOT EXISTS trg_document_sequences_updated_at AFTER UPDATE ON document_sequences FOR EACH ROW BEGIN
  UPDATE document_sequences SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- Optional: customer-level scheme eligibility, as in the .NET customers
-- table (TradeSchemeService skips ALL schemes for a customer whose flag is
-- 0). The Node backend detects the column's absence and skips the gate, so
-- this is only needed if per-customer opt-out is wanted. MySQL has no
-- ADD COLUMN IF NOT EXISTS, so run it once and ignore error 1060
-- ("Duplicate column name") if it is already present:
--   ALTER TABLE customers ADD COLUMN eligible_for_schemes TINYINT(1) NOT NULL DEFAULT 1;

-- ---------- Optimization indexes (2026-12-04, measured on the 84 MB real DB) ----------
-- Covering indexes for the report hot paths (COGS aggregation, cost-of-sale
-- header sums, stocktake pending counts, KPI stock value, ledger lookups,
-- batch expiry lookups, general-ledger N+1). Combined set +5.07 MB on the
-- 84 MB DB, write cost measured ~nil. A plain (date, status) index on
-- sale_invoices was measured and deliberately NOT added: it is a strict
-- prefix of idx_si_date_cover below.
CREATE INDEX IF NOT EXISTS idx_si_date_cover ON sale_invoices ("date", "status", "gross_amount", "item_discount", "discount_amount", "tax_amount", "total");
CREATE INDEX IF NOT EXISTS idx_sii_cogs ON sale_invoice_items ("sale_invoice_id", "product_id", "quantity", "bonus", "cost_price_snapshot", "sub_total");
CREATE INDEX IF NOT EXISTS idx_stocktake_items_session_status ON stocktake_items ("stocktake_session_id", "status");
CREATE INDEX IF NOT EXISTS idx_products_stock_value ON products ("quantity", "avg_price", "unit_purchase_price", "pack_purchase_price", "pack_size");
CREATE INDEX IF NOT EXISTS idx_batches_product_expiry ON batches ("product_id", "batch_number", "expiry_date");
CREATE INDEX IF NOT EXISTS idx_jel_entry ON journal_entry_lines ("journal_entry_id", "id");

-- WhatsApp CRM Phase 1 (2026-12-07): minimal store (see
-- migrations-sqlite/2026-12-07-whatsapp-phase1.sql for the same tables).
CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'connected',
  connected_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_accounts_shop_phone_unique ON whatsapp_accounts ("shop_id", "phone");

CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  profile_photo_path VARCHAR(255) NULL,
  unread_count INTEGER NOT NULL DEFAULT 0,
  last_read_at INTEGER NULL,
  last_read_message_id INTEGER NULL,
  archived INTEGER NOT NULL DEFAULT 0,
  pinned_at INTEGER NULL,
  mute_end_time INTEGER NULL,
  automation_paused INTEGER NOT NULL DEFAULT 0,
  automation_paused_at DATETIME NULL,
  linked_customer_id INTEGER NULL,
  blocked INTEGER NOT NULL DEFAULT 0,
  disappearing_seconds INTEGER NULL,
  remote_jid VARCHAR(128) NULL,
  is_group INTEGER NOT NULL DEFAULT 0,
  is_status INTEGER NOT NULL DEFAULT 0,
  last_body TEXT NULL,
  last_message_type VARCHAR(32) NULL,
  last_direction VARCHAR(16) NULL,
  last_status VARCHAR(32) NULL,
  last_message_timestamp INTEGER NULL,
  last_message_id INTEGER NULL,
  message_count INTEGER NOT NULL DEFAULT 0,
  inbound_count INTEGER NOT NULL DEFAULT 0,
  has_messages INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT whatsapp_contacts_customer_fk FOREIGN KEY (linked_customer_id) REFERENCES customers (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_contacts_shop_phone_unique ON whatsapp_contacts ("shop_id", "phone");
CREATE INDEX IF NOT EXISTS whatsapp_contacts_customer_idx ON whatsapp_contacts ("linked_customer_id");

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NULL,
  remote_jid VARCHAR(128) NOT NULL,
  phone VARCHAR(32) NOT NULL DEFAULT '',
  direction VARCHAR(16) NOT NULL DEFAULT 'inbound',
  message_type VARCHAR(32) NOT NULL DEFAULT 'text',
  body TEXT NULL,
  media_path VARCHAR(512) NULL,
  media_mime VARCHAR(128) NULL,
  media_size INTEGER NULL,
  media_name VARCHAR(255) NULL,
  message_timestamp INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'received',
  error VARCHAR(500) NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'live',
  reaction VARCHAR(64) NULL,
  edited_at INTEGER NULL,
  deleted_at INTEGER NULL,
  starred INTEGER NOT NULL DEFAULT 0,
  quoted_provider_id VARCHAR(128) NULL,
  quoted_body TEXT NULL,
  forwarded INTEGER NOT NULL DEFAULT 0,
  view_once INTEGER NOT NULL DEFAULT 0,
  participant_phone VARCHAR(32) NULL,
  participant_jid VARCHAR(128) NULL,
  sender_name VARCHAR(255) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_provider_id_unique ON whatsapp_messages ("provider_message_id");
CREATE INDEX IF NOT EXISTS whatsapp_messages_shop_idx ON whatsapp_messages ("shop_id");
CREATE INDEX IF NOT EXISTS whatsapp_messages_phone_ts_idx ON whatsapp_messages ("phone", "message_timestamp");
CREATE INDEX IF NOT EXISTS whatsapp_messages_remote_jid_idx ON whatsapp_messages ("remote_jid");

CREATE TABLE IF NOT EXISTS whatsapp_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  call_id VARCHAR(128) NOT NULL,
  from_jid VARCHAR(128) NULL, phone VARCHAR(32) NULL,
  direction VARCHAR(16) NOT NULL DEFAULT 'incoming',
  is_video INTEGER NOT NULL DEFAULT 0, is_group INTEGER NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'offer',
  started_at INTEGER NOT NULL DEFAULT 0, ended_at INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_calls_call_id_unique ON whatsapp_calls (call_id);

-- WhatsApp product-inquiry automation, Phase A (2026-12-09):
-- deterministic engine store (see
-- migrations-sqlite/2026-12-09-whatsapp-automation.sql for the same tables).
CREATE TABLE IF NOT EXISTS whatsapp_automation_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NOT NULL,
  phone VARCHAR(32) NOT NULL,
  message_id INTEGER NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NULL,
  lease_token VARCHAR(64) NULL,
  claimed_at DATETIME NULL,
  worker_id VARCHAR(64) NULL,
  error TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_automation_queue_shop_provider_unique ON whatsapp_automation_queue ("shop_id", "provider_message_id");
CREATE INDEX IF NOT EXISTS whatsapp_automation_queue_status_next_idx ON whatsapp_automation_queue ("status", "next_attempt_at");
CREATE INDEX IF NOT EXISTS whatsapp_automation_queue_phone_idx ON whatsapp_automation_queue ("phone");

CREATE TABLE IF NOT EXISTS whatsapp_automation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  provider_message_id VARCHAR(128) NULL,
  phone VARCHAR(32) NOT NULL,
  incoming_message_id INTEGER NULL,
  intent VARCHAR(32) NULL,
  normalized_inquiry TEXT NULL,
  matching_method VARCHAR(32) NULL,
  candidate_product_ids TEXT NULL,
  selected_product_id INTEGER NULL,
  match_decision VARCHAR(32) NULL,
  available_units INTEGER NULL,
  available_packs INTEGER NULL,
  requested_quantity INTEGER NULL,
  requested_packs INTEGER NULL,
  pack_size INTEGER NULL,
  retail_unit_price DECIMAL(10,2) NULL,
  retail_pack_price DECIMAL(10,2) NULL,
  price_source VARCHAR(32) NULL,
  automation_enabled INTEGER NOT NULL DEFAULT 0,
  conversation_paused INTEGER NOT NULL DEFAULT 0,
  decision VARCHAR(32) NOT NULL,
  queue_job_id INTEGER NULL,
  outgoing_message_id INTEGER NULL,
  processing_ms INTEGER NULL,
  error_code VARCHAR(64) NULL,
  error_message TEXT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS whatsapp_automation_log_phone_idx ON whatsapp_automation_log ("phone");
CREATE INDEX IF NOT EXISTS whatsapp_automation_log_provider_idx ON whatsapp_automation_log ("provider_message_id");
CREATE INDEX IF NOT EXISTS whatsapp_automation_log_created_idx ON whatsapp_automation_log ("created_at");

-- WhatsApp product-inquiry automation, Phase A corrective pass 2
-- (2026-12-09): persistent reply rate limit + per-phone dispatch lock
-- (see migrations-sqlite/2026-12-09-whatsapp-automation-pass2.sql).
CREATE TABLE IF NOT EXISTS whatsapp_automation_rate_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  attempted_at DATETIME NOT NULL,
  queue_job_id INTEGER NULL,
  provider_message_id VARCHAR(128) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS whatsapp_automation_rate_attempts_phone_at_idx ON whatsapp_automation_rate_attempts ("phone", "attempted_at");

CREATE TABLE IF NOT EXISTS whatsapp_automation_dispatch_lock (
  phone VARCHAR(32) NOT NULL PRIMARY KEY,
  token VARCHAR(64) NOT NULL,
  acquired_at DATETIME NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- WhatsApp Roman Urdu unknown-token measurement, Phase B2.2-RU Phase 4
-- (2026-12-09): aggregate-only counts, disabled by default (see
-- migrations-sqlite/2026-12-09-whatsapp-roman-urdu-measurement.sql).
-- One row per (token, week). NEVER message text, phones, customer
-- IDs, message IDs, token sequences or sentence structure. Human
-- review decisions live in the reviews table and NEVER modify the
-- lexicon.
CREATE TABLE IF NOT EXISTS whatsapp_roman_urdu_unknown_tokens (
  shop_id INTEGER NOT NULL DEFAULT 1,
  token VARCHAR(64) NOT NULL,
  period_start DATE NOT NULL,
  token_count INTEGER NOT NULL DEFAULT 0,
  first_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (shop_id, token, period_start)
);

CREATE TABLE IF NOT EXISTS whatsapp_roman_urdu_token_reviews (
  token VARCHAR(64) NOT NULL PRIMARY KEY,
  review_status VARCHAR(16) NOT NULL DEFAULT 'new',
  suggested_canonical VARCHAR(64) NULL,
  review_note VARCHAR(255) NULL,
  reviewed_at DATETIME NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- WhatsApp conversation follow-up context, Phase B1 (2026-12-09):
-- one durable row per (shop_id, phone) holding the last unambiguously
-- identified product (see
-- migrations-sqlite/2026-12-09-whatsapp-conversation-context.sql).
CREATE TABLE IF NOT EXISTS whatsapp_conversation_context (
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  product_id INTEGER NOT NULL,
  product_name VARCHAR(255) NOT NULL,
  last_inquiry_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("shop_id", "phone")
);
CREATE INDEX IF NOT EXISTS whatsapp_conversation_context_expires_idx ON whatsapp_conversation_context ("expires_at");
CREATE INDEX IF NOT EXISTS whatsapp_conversation_context_product_idx ON whatsapp_conversation_context ("product_id");

-- WhatsApp pending product-variant selections, Phase B2.2-variant (2026-12-09):
-- one durable row per (shop_id, phone) holding the numbered list the bot
-- just sent (see migrations-sqlite/2026-12-09-whatsapp-pending-selections.sql).
-- Status is 'pending' | 'expired' only — there is no retained 'selected'
-- state: the claim atomically DELETEs the row.
CREATE TABLE IF NOT EXISTS whatsapp_pending_selections (
  shop_id INTEGER NOT NULL DEFAULT 1,
  phone VARCHAR(32) NOT NULL,
  product_ids TEXT NOT NULL,
  display_lines TEXT NOT NULL,
  inquiry TEXT NOT NULL,
  matched_query VARCHAR(255) NULL,
  requested_quantity INTEGER NULL,
  requested_unit VARCHAR(16) NULL,
  requested_unit_word VARCHAR(32) NULL,
  total_candidates INTEGER NOT NULL DEFAULT 0,
  list_message_id INTEGER NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  listed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("shop_id", "phone")
);
CREATE INDEX IF NOT EXISTS whatsapp_pending_selections_expires_idx ON whatsapp_pending_selections ("expires_at");
CREATE INDEX IF NOT EXISTS whatsapp_pending_selections_status_idx ON whatsapp_pending_selections ("status");

-- ---------- actor_events (multi-terminal Phase 0.3 audit log) ----------
-- Void/cancel, discount/credit override and drawer actions with the
-- acting user + terminal (terminal_id NULL = server/standalone; plain
-- integer, no FK — Phase 1 registry adopts it, history never cascades).
CREATE TABLE IF NOT EXISTS actor_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  user_id INTEGER NULL,
  terminal_id INTEGER NULL,
  action VARCHAR(60) NOT NULL,
  entity_type VARCHAR(120) NULL,
  entity_id INTEGER NULL,
  detail TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT actor_events_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_actor_events_user_id ON actor_events ("user_id");
CREATE INDEX IF NOT EXISTS idx_actor_events_terminal_id ON actor_events ("terminal_id");
CREATE INDEX IF NOT EXISTS idx_actor_events_entity ON actor_events ("entity_type", "entity_id");
CREATE INDEX IF NOT EXISTS idx_actor_events_action ON actor_events ("action");
CREATE INDEX IF NOT EXISTS idx_actor_events_created_at ON actor_events ("created_at");
CREATE TRIGGER IF NOT EXISTS trg_actor_events_updated_at AFTER UPDATE ON actor_events FOR EACH ROW BEGIN
  UPDATE actor_events SET updated_at = datetime('now') WHERE rowid = NEW.rowid;
END;

-- ---------- idempotency_records (multi-terminal Phase 0.5) ----------
-- Completed keyed financial mutations, scoped (user, terminal, operation,
-- key); terminal_id 0 = server/standalone. Inserted atomically with the
-- mutation; 72h expiry (epoch ms) with opportunistic cleanup. Sale/payment
-- create, PO receive and booker orders keep entity-column mechanisms.
CREATE TABLE IF NOT EXISTS idempotency_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  terminal_id INTEGER NOT NULL DEFAULT 0,
  operation VARCHAR(160) NOT NULL,
  idempotency_key VARCHAR(191) NOT NULL,
  payload_hash VARCHAR(64) NOT NULL,
  response_status INTEGER NOT NULL,
  response_body TEXT NULL,
  result_entity_type VARCHAR(160) NULL,
  result_entity_id INTEGER NULL,
  tombstoned_at BIGINT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  UNIQUE (user_id, terminal_id, operation, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idempotency_records_expires_idx ON idempotency_records (expires_at);

-- ---------- terminals (multi-terminal Phase 1A registry) ----------
-- Canonical statuses: pending / authorized / blocked / revoked.
-- kind='server' + server_key='server' is the shop server PC's own row
-- (seat 1, never blockable/revocable). credential_hash = sha256(secret).
CREATE TABLE IF NOT EXISTS terminals (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  uuid VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'counter',
  server_key VARCHAR(16) NULL,
  credential_hash VARCHAR(64) NULL,
  credential_version INTEGER NOT NULL DEFAULT 1,
  pending_credential_hash VARCHAR(64) NULL,
  pending_credential_expires_at TEXT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  hostname VARCHAR(255) NULL,
  shell_version VARCHAR(64) NULL,
  device_info TEXT NULL,
  printer_config TEXT NULL,
  whatsapp_toast INTEGER NOT NULL DEFAULT 0,
  fbr_pos_id VARCHAR(255) NULL,
  last_seen_at TEXT NULL,
  last_ip VARCHAR(45) NULL,
  authorized_at TEXT NULL,
  blocked_at TEXT NULL,
  revoked_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS terminals_uuid_unique ON terminals (uuid);
CREATE UNIQUE INDEX IF NOT EXISTS terminals_server_key_unique ON terminals (server_key);
CREATE INDEX IF NOT EXISTS idx_terminals_status ON terminals (status);

-- Multi-terminal Phase 1B pairing (codes + requests). Server TLS
-- identity lives in 0600 files outside the DB, never in a table.
CREATE TABLE IF NOT EXISTS terminal_pairing_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  code_hash VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  used_at TEXT NULL
);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_status ON terminal_pairing_codes (status);
CREATE TABLE IF NOT EXISTS terminal_pairing_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  terminal_id INTEGER NULL,
  device_uuid VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL,
  hostname VARCHAR(255) NULL,
  shell_version VARCHAR(64) NULL,
  pairing_secret_hash VARCHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  previously_revoked INTEGER NOT NULL DEFAULT 0,
  ip VARCHAR(45) NULL,
  expires_at TEXT NOT NULL,
  approved_at TEXT NULL,
  rejected_at TEXT NULL,
  delivered_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_pairing_requests_status ON terminal_pairing_requests (status);

-- Multi-terminal Phase 1E live billing transactional outbox.
CREATE TABLE IF NOT EXISTS live_billing_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  event_type VARCHAR(40) NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  entity_id INTEGER NULL,
  posted_number VARCHAR(255) NULL,
  user_id INTEGER NULL,
  terminal_id INTEGER NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  payment_method VARCHAR(60) NULL,
  item_count INTEGER NULL,
  discount_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  discount_percentage NUMERIC(15,2) NOT NULL DEFAULT 0,
  detail TEXT NULL,
  published_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_live_billing_unpublished ON live_billing_events (published_at, id);
CREATE INDEX IF NOT EXISTS idx_live_billing_created_at ON live_billing_events (created_at);
CREATE INDEX IF NOT EXISTS idx_live_billing_terminal ON live_billing_events (terminal_id);

-- Loyalty points ledger + FIFO lots (2026-12-14).
CREATE TABLE IF NOT EXISTS loyalty_points_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  sale_invoice_id INTEGER NULL,
  sale_return_id INTEGER NULL,
  entry_type VARCHAR(32) NOT NULL,
  points INTEGER NOT NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  balance_after INTEGER NOT NULL DEFAULT 0,
  idempotency_key VARCHAR(191) NOT NULL,
  reason TEXT NULL,
  detail TEXT NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT loyalty_ledger_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT loyalty_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS loyalty_ledger_idem_unique ON loyalty_points_ledger (idempotency_key);
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_customer ON loyalty_points_ledger (customer_id, id);
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_invoice ON loyalty_points_ledger (sale_invoice_id);
CREATE INDEX IF NOT EXISTS idx_loyalty_ledger_return ON loyalty_points_ledger (sale_return_id);
CREATE TABLE IF NOT EXISTS loyalty_points_lots (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  source_ledger_id INTEGER NULL,
  sale_invoice_id INTEGER NULL,
  points_total INTEGER NOT NULL,
  points_remaining INTEGER NOT NULL,
  expires_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT loyalty_lots_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT loyalty_lots_ledger_fk FOREIGN KEY (source_ledger_id) REFERENCES loyalty_points_ledger (id) ON DELETE SET NULL,
  CONSTRAINT loyalty_lots_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_loyalty_lots_customer ON loyalty_points_lots (customer_id, points_remaining, expires_at);
CREATE INDEX IF NOT EXISTS idx_loyalty_lots_expiry ON loyalty_points_lots (expires_at, points_remaining);

-- Clinical checks (gap #6, 2026-12-14): customer allergies + editable
-- drug interaction rules (seeded by the migration / runtime ensure with a
-- limited list of common major pairs — not a complete clinical database).
CREATE TABLE IF NOT EXISTS customer_allergies (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  allergen VARCHAR(255) NOT NULL,
  allergen_type VARCHAR(32) NOT NULL DEFAULT 'drug',
  severity VARCHAR(32) NOT NULL DEFAULT 'moderate',
  reaction TEXT NULL,
  notes TEXT NULL,
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT customer_allergies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT customer_allergies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_allergies_unique ON customer_allergies (customer_id, allergen, allergen_type);
CREATE TABLE IF NOT EXISTS drug_interaction_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  drug_a VARCHAR(255) NOT NULL,
  drug_a_type VARCHAR(16) NOT NULL DEFAULT 'drug',
  drug_b VARCHAR(255) NOT NULL,
  drug_b_type VARCHAR(16) NOT NULL DEFAULT 'drug',
  severity VARCHAR(32) NOT NULL DEFAULT 'major',
  message TEXT NULL,
  recommendation TEXT NULL,
  is_active INTEGER NOT NULL DEFAULT 1,
  source VARCHAR(16) NOT NULL DEFAULT 'custom',
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT drug_interaction_rules_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS drug_interaction_rules_unique ON drug_interaction_rules (drug_a, drug_a_type, drug_b, drug_b_type);
CREATE INDEX IF NOT EXISTS idx_drug_interaction_rules_active ON drug_interaction_rules (is_active);

-- Insurance / TPA gap #7 (2026-12-14); see migrations 2026-12-14-insurance-tpa.sql
CREATE TABLE IF NOT EXISTS insurance_payers (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          name VARCHAR(255) NOT NULL,
          type VARCHAR(32) NOT NULL DEFAULT 'insurer',
          contact_person VARCHAR(255) NULL,
          phone VARCHAR(50) NULL,
          email VARCHAR(255) NULL,
          address TEXT NULL,
          claim_submission_info TEXT NULL,
          is_active INTEGER NOT NULL DEFAULT 1,
          created_by INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_payers_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS customer_insurance_policies (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          customer_id INTEGER NOT NULL,
          payer_id INTEGER NOT NULL,
          member_no VARCHAR(100) NOT NULL,
          plan_name VARCHAR(255) NULL,
          copay_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
          per_claim_cap NUMERIC(15,2) NULL,
          annual_cap NUMERIC(15,2) NULL,
          valid_from TEXT NULL,
          valid_to TEXT NULL,
          is_primary INTEGER NOT NULL DEFAULT 0,
          is_active INTEGER NOT NULL DEFAULT 1,
          notes TEXT NULL,
          created_by INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_policies_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
          CONSTRAINT insurance_policies_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_policies_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS insurance_claims (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          sale_invoice_id INTEGER NULL,
          customer_id INTEGER NULL,
          policy_id INTEGER NULL,
          payer_id INTEGER NOT NULL,
          status VARCHAR(32) NOT NULL DEFAULT 'pending',
          claim_date TEXT NULL,
          bill_total NUMERIC(15,2) NOT NULL DEFAULT 0,
          patient_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          claim_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          approved_amount NUMERIC(15,2) NULL,
          paid_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          copay_percent NUMERIC(5,2) NULL,
          per_claim_cap NUMERIC(15,2) NULL,
          annual_cap NUMERIC(15,2) NULL,
          annual_available_snapshot NUMERIC(15,2) NULL,
          pre_auth_no VARCHAR(100) NULL,
          claim_no VARCHAR(100) NULL,
          submitted_at TEXT NULL,
          approved_at TEXT NULL,
          rejected_at TEXT NULL,
          paid_at TEXT NULL,
          rejection_reason TEXT NULL,
          notes TEXT NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_claims_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_policy_fk FOREIGN KEY (policy_id) REFERENCES customer_insurance_policies (id) ON DELETE SET NULL,
          CONSTRAINT insurance_claims_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_claims_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS insurance_claim_payments (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          claim_id INTEGER NOT NULL,
          payer_id INTEGER NOT NULL,
          amount NUMERIC(15,2) NOT NULL,
          payment_date TEXT NULL,
          payment_method VARCHAR(32) NOT NULL DEFAULT 'bank_transfer',
          account_id INTEGER NULL,
          reference VARCHAR(255) NULL,
          notes TEXT NULL,
          idempotency_key VARCHAR(191) NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_payments_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE CASCADE,
          CONSTRAINT insurance_payments_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_payments_account_fk FOREIGN KEY (account_id) REFERENCES accounts (id) ON DELETE SET NULL,
          CONSTRAINT insurance_payments_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE TABLE IF NOT EXISTS insurance_ledger (
          id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
          payer_id INTEGER NOT NULL,
          claim_id INTEGER NULL,
          sale_invoice_id INTEGER NULL,
          sale_return_id INTEGER NULL,
          entry_type VARCHAR(32) NOT NULL,
          amount NUMERIC(15,2) NOT NULL DEFAULT 0,
          balance_after NUMERIC(15,2) NOT NULL DEFAULT 0,
          idempotency_key VARCHAR(191) NOT NULL,
          reason TEXT NULL,
          detail TEXT NULL,
          created_by INTEGER NULL,
          terminal_id INTEGER NULL,
          created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
          CONSTRAINT insurance_ledger_payer_fk FOREIGN KEY (payer_id) REFERENCES insurance_payers (id) ON DELETE RESTRICT,
          CONSTRAINT insurance_ledger_claim_fk FOREIGN KEY (claim_id) REFERENCES insurance_claims (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_invoice_fk FOREIGN KEY (sale_invoice_id) REFERENCES sale_invoices (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_return_fk FOREIGN KEY (sale_return_id) REFERENCES sale_returns (id) ON DELETE SET NULL,
          CONSTRAINT insurance_ledger_user_fk FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL
        );
CREATE INDEX IF NOT EXISTS idx_insurance_policies_customer ON customer_insurance_policies (customer_id, is_active, is_primary);
CREATE INDEX IF NOT EXISTS idx_insurance_policies_payer ON customer_insurance_policies (payer_id);
CREATE INDEX IF NOT EXISTS idx_insurance_claims_payer_status ON insurance_claims (payer_id, status);
CREATE INDEX IF NOT EXISTS idx_insurance_claims_policy_date ON insurance_claims (policy_id, claim_date);
CREATE INDEX IF NOT EXISTS idx_insurance_claims_customer ON insurance_claims (customer_id);
CREATE INDEX IF NOT EXISTS idx_insurance_payments_claim ON insurance_claim_payments (claim_id);
CREATE INDEX IF NOT EXISTS idx_insurance_ledger_payer ON insurance_ledger (payer_id, id);
CREATE INDEX IF NOT EXISTS idx_insurance_ledger_claim ON insurance_ledger (claim_id);

-- Refill automation gap #10 (2026-12-14): detected/manual patient refill
-- plans + staff action events. WhatsApp is staff-triggered only.
CREATE TABLE IF NOT EXISTS refill_plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  cycle_days INTEGER NOT NULL DEFAULT 30,
  reminder_lead_days INTEGER NOT NULL DEFAULT 3,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  source VARCHAR(32) NOT NULL DEFAULT 'detected',
  manual_cycle INTEGER NOT NULL DEFAULT 0,
  last_purchase_date TEXT NULL,
  last_sale_invoice_id INTEGER NULL,
  next_due_date TEXT NULL,
  snoozed_until TEXT NULL,
  last_reminded_at TEXT NULL,
  notes TEXT NULL,
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT refill_plans_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
  CONSTRAINT refill_plans_product_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS refill_plans_customer_product_unique ON refill_plans (customer_id, product_id);
CREATE INDEX IF NOT EXISTS idx_refill_plans_due ON refill_plans (status, next_due_date);
CREATE TABLE IF NOT EXISTS refill_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  plan_id INTEGER NULL,
  customer_id INTEGER NOT NULL,
  product_id INTEGER NULL,
  action VARCHAR(48) NOT NULL,
  channel VARCHAR(32) NULL,
  message TEXT NULL,
  sale_invoice_id INTEGER NULL,
  revenue NUMERIC(15,2) NOT NULL DEFAULT 0,
  detail TEXT NULL,
  actor_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_refill_events_plan ON refill_events (plan_id, created_at);
CREATE INDEX IF NOT EXISTS idx_refill_events_action ON refill_events (action, created_at);

-- Retail/wholesale separation (2026-12-14)
CREATE TABLE IF NOT EXISTS customer_channel_prices (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  customer_id INTEGER NOT NULL,
  product_id INTEGER NOT NULL,
  channel VARCHAR(20) NOT NULL DEFAULT 'wholesale',
  price NUMERIC(15,2) NOT NULL DEFAULT 0,
  pack_price NUMERIC(15,2) NULL,
  discount_percentage NUMERIC(8,2) NOT NULL DEFAULT 0,
  source_invoice_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS ccp_unique ON customer_channel_prices (customer_id, product_id, channel);

-- ---------- advance tax 236H (2026-12-14) ----------
CREATE TABLE IF NOT EXISTS advance_tax_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  direction VARCHAR(16) NOT NULL,
  party_type VARCHAR(16) NULL,
  party_id INTEGER NULL,
  party_name VARCHAR(255) NULL,
  party_tax_number VARCHAR(255) NULL,
  invoice_type VARCHAR(24) NOT NULL,
  invoice_id INTEGER NULL,
  invoice_number VARCHAR(255) NULL,
  entry_date TEXT NOT NULL,
  section VARCHAR(16) NOT NULL DEFAULT '236H',
  atl_status VARCHAR(16) NULL,
  rate NUMERIC(5,2) NULL,
  base_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  mode VARCHAR(16) NULL,
  cpr_no VARCHAR(100) NULL,
  challan_no VARCHAR(100) NULL,
  deposited_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  deposit_date TEXT NULL,
  account_id INTEGER NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'pending',
  notes TEXT NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS advance_tax_deposits (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  deposit_date TEXT NOT NULL,
  amount NUMERIC(15,2) NOT NULL DEFAULT 0,
  challan_no VARCHAR(100) NULL,
  cpr_no VARCHAR(100) NULL,
  account_id INTEGER NULL,
  notes TEXT NULL,
  created_by INTEGER NULL,
  terminal_id INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_adv_tax_invoice ON advance_tax_entries (invoice_type, invoice_id);
CREATE INDEX IF NOT EXISTS idx_adv_tax_direction_date ON advance_tax_entries (direction, entry_date);
CREATE INDEX IF NOT EXISTS idx_adv_tax_party ON advance_tax_entries (party_type, party_id);

-- ---------- zakat snapshots (2026-12-14) ----------
CREATE TABLE IF NOT EXISTS zakat_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    snapshot_date TEXT NOT NULL,
    title VARCHAR(255) NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'draft',
    revision_of_id INTEGER NULL,
    revision_number INTEGER NOT NULL DEFAULT 1,
    valuation_basis VARCHAR(16) NOT NULL DEFAULT 'retail',
    nisab_basis VARCHAR(16) NOT NULL DEFAULT 'silver',
    silver_price_per_tola NUMERIC(15,2) NOT NULL DEFAULT 0,
    gold_price_per_tola NUMERIC(15,2) NOT NULL DEFAULT 0,
    metal_price_date TEXT NULL,
    metal_price_source VARCHAR(255) NULL,
    doubtful_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
    liabilities_mode VARCHAR(16) NOT NULL DEFAULT 'due_12m',
    include_advance_tax INTEGER NOT NULL DEFAULT 0,
    anniversary_type VARCHAR(16) NOT NULL DEFAULT 'hijri',
    anniversary_date TEXT NULL,
    rate_percent NUMERIC(6,3) NOT NULL DEFAULT 2.5,
    stock_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    stock_retail_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    stock_wholesale_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    stock_cost_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    expired_stock_value NUMERIC(15,2) NOT NULL DEFAULT 0,
    cash_bank_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    receivables_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    receivables_included NUMERIC(15,2) NOT NULL DEFAULT 0,
    advance_tax_receivable NUMERIC(15,2) NOT NULL DEFAULT 0,
    assets_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    supplier_payables_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    manual_liabilities_total NUMERIC(15,2) NOT NULL DEFAULT 0,
    liabilities_deducted NUMERIC(15,2) NOT NULL DEFAULT 0,
    zakatable_base NUMERIC(15,2) NOT NULL DEFAULT 0,
    nisab_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    nisab_met INTEGER NOT NULL DEFAULT 0,
    zakat_due NUMERIC(15,2) NOT NULL DEFAULT 0,
    notes TEXT NULL,
    created_by INTEGER NULL,
    finalised_by INTEGER NULL,
    finalised_at TEXT NULL,
    terminal_id INTEGER NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE TABLE IF NOT EXISTS zakat_snapshot_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    snapshot_id INTEGER NOT NULL,
    line_type VARCHAR(24) NOT NULL,
    label VARCHAR(255) NOT NULL,
    party_type VARCHAR(16) NULL,
    party_id INTEGER NULL,
    account_id INTEGER NULL,
    quantity NUMERIC(15,3) NULL,
    amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    included_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    due_date TEXT NULL,
    is_manual INTEGER NOT NULL DEFAULT 0,
    detail TEXT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE TABLE IF NOT EXISTS zakat_payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    snapshot_id INTEGER NOT NULL,
    payment_date TEXT NOT NULL,
    amount NUMERIC(15,2) NOT NULL DEFAULT 0,
    recipient VARCHAR(255) NULL,
    method VARCHAR(24) NOT NULL DEFAULT 'cash',
    account_id INTEGER NULL,
    reference VARCHAR(255) NULL,
    notes TEXT NULL,
    created_by INTEGER NULL,
    terminal_id INTEGER NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE INDEX IF NOT EXISTS idx_zakat_snap_status_date ON zakat_snapshots (status, snapshot_date);
CREATE INDEX IF NOT EXISTS idx_zakat_lines_snapshot ON zakat_snapshot_lines (snapshot_id);
CREATE INDEX IF NOT EXISTS idx_zakat_payments_snapshot ON zakat_payments (snapshot_id);

-- Home / Personal Use issue (2026-12-14)
CREATE TABLE IF NOT EXISTS home_issue_categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    name VARCHAR(120) NOT NULL,
    code VARCHAR(60) NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    description VARCHAR(500) NULL,
    is_system INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE TABLE IF NOT EXISTS home_issues (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    posted_number VARCHAR(30) NOT NULL,
    issue_date TEXT NOT NULL,
    category_id INTEGER NULL,
    category_name VARCHAR(120) NOT NULL,
    accounting_treatment VARCHAR(30) NOT NULL DEFAULT 'drawings',
    person_name VARCHAR(255) NOT NULL,
    employee_id INTEGER NULL,
    note TEXT NULL,
    total_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'posted',
    journal_entry_id INTEGER NULL,
    employee_advance_id INTEGER NULL,
    approved_by INTEGER NULL,
    approval_method VARCHAR(30) NULL,
    source VARCHAR(30) NOT NULL DEFAULT 'manual',
    migrated_from_invoice_id INTEGER NULL,
    user_id INTEGER NULL,
    terminal_id INTEGER NULL,
    reversed_by INTEGER NULL,
    reversed_at TEXT NULL,
    reversal_reason VARCHAR(500) NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT home_issues_category_id_fk FOREIGN KEY (category_id) REFERENCES home_issue_categories (id) ON DELETE SET NULL
  );
CREATE TABLE IF NOT EXISTS home_issue_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    home_issue_id INTEGER NOT NULL,
    product_id INTEGER NOT NULL,
    product_name VARCHAR(255) NULL,
    batch_number VARCHAR(255) NULL,
    expiry TEXT NULL,
    pack_size INTEGER NULL,
    pack_qty NUMERIC(15,2) NOT NULL DEFAULT 0,
    unit_qty INTEGER NOT NULL DEFAULT 0,
    quantity_units INTEGER NOT NULL DEFAULT 0,
    unit_cost NUMERIC(15,4) NOT NULL DEFAULT 0,
    total_cost NUMERIC(15,2) NOT NULL DEFAULT 0,
    unit_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    total_retail NUMERIC(15,2) NOT NULL DEFAULT 0,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT home_issue_items_issue_fk FOREIGN KEY (home_issue_id) REFERENCES home_issues (id) ON DELETE CASCADE
  );

-- ---------- AI image finder (2026-12-14): pending candidates + provenance ----------
CREATE TABLE IF NOT EXISTS image_finder_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    entity_type VARCHAR(16) NOT NULL,
    entity_id INTEGER NOT NULL,
    query VARCHAR(512) NULL,
    title VARCHAR(512) NULL,
    image_url VARCHAR(2048) NOT NULL,
    thumbnail_url VARCHAR(2048) NULL,
    source_url VARCHAR(2048) NULL,
    source_domain VARCHAR(255) NULL,
    provider VARCHAR(128) NOT NULL DEFAULT 'none',
    score NUMERIC(5,2) NOT NULL DEFAULT 0,
    confidence VARCHAR(16) NOT NULL DEFAULT 'low',
    low_confidence INTEGER NOT NULL DEFAULT 1,
    score_reasons TEXT NULL,
    ai_verdict VARCHAR(16) NULL,
    ai_score NUMERIC(5,2) NULL,
    ai_explanation TEXT NULL,
    ai_checked_by VARCHAR(128) NULL,
    ai_mismatches TEXT NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'pending',
    created_by INTEGER NULL,
    reviewed_by INTEGER NULL,
    reviewed_at TEXT NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE TABLE IF NOT EXISTS image_finder_provenance (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    entity_type VARCHAR(16) NOT NULL,
    entity_id INTEGER NOT NULL,
    candidate_id INTEGER NULL,
    stored_path VARCHAR(512) NOT NULL,
    source_url VARCHAR(2048) NULL,
    image_url VARCHAR(2048) NULL,
    provider VARCHAR(128) NULL,
    score NUMERIC(5,2) NULL,
    approved_by INTEGER NULL,
    created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
  );
CREATE INDEX IF NOT EXISTS idx_imgfind_cand_entity ON image_finder_candidates (entity_type, entity_id, status);
CREATE INDEX IF NOT EXISTS idx_imgfind_cand_status ON image_finder_candidates (status, score);
CREATE INDEX IF NOT EXISTS idx_imgfind_prov_entity ON image_finder_provenance (entity_type, entity_id);

-- ---------- City Pharmacy customer app (2026-12-15, Phase 1 Slice A) ----------
-- Settings/publish-log/blocklist only; order_requests channel columns live
-- in migrations-sqlite/2026-12-15-customer-app-phase1.sql (booker tables
-- are migration-only, not in this base schema). Ordering defaults OFF.
CREATE TABLE IF NOT EXISTS customer_app_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  ordering_enabled INTEGER NOT NULL DEFAULT 0,
  delivery_fee NUMERIC(15,2) NOT NULL DEFAULT 150,
  free_delivery_above NUMERIC(15,2) NOT NULL DEFAULT 2500,
  min_order NUMERIC(15,2) NOT NULL DEFAULT 300,
  pickup_enabled INTEGER NOT NULL DEFAULT 1,
  delivery_enabled INTEGER NOT NULL DEFAULT 1,
  shop_open_time VARCHAR(5) NOT NULL DEFAULT '08:00',
  shop_close_time VARCHAR(5) NOT NULL DEFAULT '23:00',
  accept_orders_24_7 INTEGER NOT NULL DEFAULT 1,
  keep_shop_pc_on_24_7 INTEGER NOT NULL DEFAULT 1,
  order_alert_whatsapp_enabled INTEGER NOT NULL DEFAULT 1,
  order_alert_whatsapp_phone VARCHAR(32) NULL,
  rx_listed INTEGER NOT NULL DEFAULT 1,
  strict_rx_pickup_only INTEGER NOT NULL DEFAULT 1,
  safety_buffer INTEGER NOT NULL DEFAULT 0,
  include_not_available INTEGER NOT NULL DEFAULT 1,
  hide_no_price INTEGER NOT NULL DEFAULT 1,
  excluded_category_ids TEXT NULL,
  stale_pause_hours INTEGER NOT NULL DEFAULT 12,
  prescription_retention_days INTEGER NOT NULL DEFAULT 365,
  per_phone_daily_cap INTEGER NOT NULL DEFAULT 5,
  high_value_confirm_threshold NUMERIC(15,2) NOT NULL DEFAULT 10000,
  delivery_areas_note TEXT NULL,
  display_name VARCHAR(255) NULL,
  tagline VARCHAR(255) NULL,
  display_phone VARCHAR(32) NULL,
  display_whatsapp VARCHAR(32) NULL,
  display_address TEXT NULL,
  show_license_number INTEGER NOT NULL DEFAULT 1,
  merchandising_json TEXT NULL,
  last_published_at TEXT NULL,
  last_published_version VARCHAR(64) NULL,
  last_published_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT OR IGNORE INTO customer_app_settings (id) VALUES (1);
CREATE TABLE IF NOT EXISTS customer_app_publish_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  version VARCHAR(64) NULL,
  published_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  product_count INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  result VARCHAR(20) NOT NULL DEFAULT 'success',
  error TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS customer_app_publish_log_published_idx ON customer_app_publish_log ("published_at");
CREATE TABLE IF NOT EXISTS customer_app_blocklist (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  phone VARCHAR(32) NOT NULL,
  reason TEXT NULL,
  created_by INTEGER NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_app_blocklist_phone_unique ON customer_app_blocklist ("phone");
-- Deals (2026-12-18): desktop-built customer-app offers; config_json
-- holds {buy,get,bundle}. Order deal columns live in
-- migrations-sqlite/2026-12-18-customer-app-deals.sql (order tables are
-- migration-only, not in this base schema).
CREATE TABLE IF NOT EXISTS customer_app_deals (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  title VARCHAR(255) NOT NULL,
  type VARCHAR(32) NOT NULL,
  config_json TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  starts_at TEXT NULL,
  ends_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS customer_app_deals_active_idx ON customer_app_deals ("active");
-- Coupons + feedback (2026-12-18 Phase 3-5): SQLite twin of the
-- schema.sql tables; see there / the phase345 migration.
CREATE TABLE IF NOT EXISTS customer_app_coupons (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  code VARCHAR(32) NOT NULL,
  title VARCHAR(255) NULL,
  type VARCHAR(16) NOT NULL DEFAULT 'percent',
  value NUMERIC(15,2) NOT NULL DEFAULT 0,
  min_order NUMERIC(15,2) NOT NULL DEFAULT 0,
  max_discount NUMERIC(15,2) NULL,
  active INTEGER NOT NULL DEFAULT 1,
  starts_at TEXT NULL,
  ends_at TEXT NULL,
  usage_limit_total INTEGER NULL,
  usage_limit_per_phone INTEGER NULL,
  used_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_app_coupons_code_unique ON customer_app_coupons ("code");
CREATE INDEX IF NOT EXISTS customer_app_coupons_active_idx ON customer_app_coupons ("active");
CREATE TABLE IF NOT EXISTS customer_app_feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  relay_doc_id VARCHAR(128) NULL,
  uid VARCHAR(128) NULL,
  customer_name VARCHAR(255) NULL,
  customer_phone VARCHAR(32) NULL,
  category VARCHAR(32) NOT NULL DEFAULT 'feedback',
  rating INTEGER NULL,
  message TEXT NOT NULL,
  order_reference VARCHAR(64) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'new',
  source VARCHAR(32) NOT NULL DEFAULT 'relay',
  read_by INTEGER NULL,
  read_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_app_feedback_relay_unique ON customer_app_feedback ("relay_doc_id");
CREATE INDEX IF NOT EXISTS customer_app_feedback_status_idx ON customer_app_feedback ("status");

CREATE TABLE IF NOT EXISTS ocr_product_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  invoice_name_raw VARCHAR(255) NOT NULL,
  normalized VARCHAR(255) NOT NULL,
  product_id INTEGER NOT NULL,
  times_used INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ocr_alias_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE,
  CONSTRAINT ocr_alias_product_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
);
-- ---------- ocr_supplier_templates + ocr_corrections (OCR Phase 3, 2026-12-23) ----------
CREATE TABLE IF NOT EXISTS ocr_supplier_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  format VARCHAR(32) NOT NULL,
  supplier_name_key VARCHAR(255) NULL,
  profile_json TEXT NULL,
  times_confirmed INTEGER NOT NULL DEFAULT 0,
  last_invoice_number VARCHAR(64) NULL,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ocr_template_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ocr_supplier_templates_supplier_format_unique ON ocr_supplier_templates ("supplier_id", "format");
CREATE INDEX IF NOT EXISTS ocr_supplier_templates_name_key_index ON ocr_supplier_templates ("supplier_name_key");
CREATE TABLE IF NOT EXISTS ocr_corrections (
  id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
  supplier_id INTEGER NOT NULL,
  normalized VARCHAR(255) NOT NULL,
  field VARCHAR(32) NOT NULL,
  scanned_value VARCHAR(255) NULL,
  corrected_value VARCHAR(255) NULL,
  times_seen INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT ocr_correction_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS ocr_corrections_unique ON ocr_corrections ("supplier_id", "normalized", "field", "scanned_value");

-- ---------- Distribution Module 1 (2026-12-27): towns/areas/salesmen/companies + customer documents ----------
CREATE TABLE IF NOT EXISTS distribution_salesmen (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        name VARCHAR(255) NOT NULL, mobile VARCHAR(60) NULL,
        role VARCHAR(32) NOT NULL DEFAULT 'salesman',
        commission_percent NUMERIC(5,2) NULL,
        user_id INTEGER NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_salesmen_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL);
CREATE TABLE IF NOT EXISTS distribution_towns (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
        supply_days VARCHAR(255) NULL, default_salesman_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_towns_salesman_fk FOREIGN KEY (default_salesman_id)
          REFERENCES distribution_salesmen (id) ON DELETE SET NULL);
CREATE TABLE IF NOT EXISTS distribution_areas (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        town_id INTEGER NOT NULL, name VARCHAR(255) NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_areas_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE CASCADE,
        CONSTRAINT dist_areas_unique UNIQUE (town_id, name));
CREATE TABLE IF NOT EXISTS distribution_salesman_towns (
        salesman_id INTEGER NOT NULL, town_id INTEGER NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (salesman_id, town_id),
        CONSTRAINT dist_st_salesman_fk FOREIGN KEY (salesman_id) REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
        CONSTRAINT dist_st_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS distribution_companies (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
        default_supplier_id INTEGER NULL, claim_contact VARCHAR(255) NULL,
        expiry_claim_policy TEXT NULL, notes TEXT NULL,
        email VARCHAR(255) NULL, whatsapp VARCHAR(60) NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_companies_supplier_fk FOREIGN KEY (default_supplier_id)
          REFERENCES suppliers (id) ON DELETE SET NULL);
CREATE TABLE IF NOT EXISTS distribution_company_brands (
        company_id INTEGER NOT NULL, brand_id INTEGER NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (company_id, brand_id),
        CONSTRAINT dist_cb_company_fk FOREIGN KEY (company_id) REFERENCES distribution_companies (id) ON DELETE CASCADE,
        CONSTRAINT dist_cb_brand_fk FOREIGN KEY (brand_id) REFERENCES brands (id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS customer_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        customer_id INTEGER NOT NULL, slot VARCHAR(32) NOT NULL,
        original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
        mime_type VARCHAR(100) NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        uploaded_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT cust_docs_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
        CONSTRAINT cust_docs_unique UNIQUE (customer_id, slot));
CREATE INDEX IF NOT EXISTS idx_customers_town ON customers (town_id);
CREATE INDEX IF NOT EXISTS idx_customers_dist_salesman ON customers (distribution_salesman_id);
CREATE INDEX IF NOT EXISTS idx_sale_inv_dist_salesman ON sale_invoices (distribution_salesman_id);
CREATE INDEX IF NOT EXISTS idx_sale_inv_dist_town ON sale_invoices (distribution_town_id);

CREATE TABLE IF NOT EXISTS phone_upload_inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        client_upload_id VARCHAR(80) NOT NULL,
        section VARCHAR(40) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'receiving',
        customer_id INTEGER NULL, supplier_id INTEGER NULL,
        target_label VARCHAR(255) NULL, note TEXT NULL,
        phone_id VARCHAR(80) NULL, phone_name VARCHAR(120) NULL,
        paired_by INTEGER NULL,
        file_count INTEGER NOT NULL DEFAULT 0,
        combined_sha256 VARCHAR(80) NULL, duplicate_of_id INTEGER NULL,
        direct_saved TINYINT(1) NOT NULL DEFAULT 0,
        reject_reason TEXT NULL, ocr_result TEXT NULL, ocr_error TEXT NULL,
        decided_by INTEGER NULL, decided_at TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT phone_upload_client_unique UNIQUE (client_upload_id));
CREATE TABLE IF NOT EXISTS phone_upload_files (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        inbox_id INTEGER NOT NULL, page_no INTEGER NOT NULL DEFAULT 1,
        original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
        mime_type VARCHAR(100) NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        sha256 VARCHAR(80) NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT phone_upload_file_inbox_fk FOREIGN KEY (inbox_id)
          REFERENCES phone_upload_inbox (id) ON DELETE CASCADE,
        CONSTRAINT phone_upload_file_page_unique UNIQUE (inbox_id, page_no));
CREATE INDEX IF NOT EXISTS idx_phone_upload_status ON phone_upload_inbox (status);

-- ---------- Distribution Module 2 (2026-12-27): claims / recovery / books / dead stock ----------
CREATE TABLE IF NOT EXISTS distribution_claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_number VARCHAR(40) NOT NULL, company_id INTEGER NOT NULL,
        supplier_id INTEGER NULL, claim_type VARCHAR(100) NOT NULL DEFAULT 'Expiry',
        status VARCHAR(20) NOT NULL DEFAULT 'draft',
        claim_date TEXT NOT NULL, sent_date TEXT NULL, approved_date TEXT NULL,
        settled_date TEXT NULL, rejected_date TEXT NULL,
        company_reference VARCHAR(255) NULL, purchase_invoice_id INTEGER NULL,
        claim_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        approved_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        settled_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1, is_opening TINYINT(1) NOT NULL DEFAULT 0,
        internally_approved TINYINT(1) NOT NULL DEFAULT 0,
        notes TEXT NULL, created_by INTEGER NULL, approved_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claims_number_unique UNIQUE (claim_number),
        CONSTRAINT dist_claims_company_fk FOREIGN KEY (company_id)
          REFERENCES distribution_companies (id) ON DELETE RESTRICT);
CREATE TABLE IF NOT EXISTS distribution_claim_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, product_id INTEGER NULL,
        product_name VARCHAR(255) NULL, batch_id INTEGER NULL,
        batch_number VARCHAR(255) NULL, expiry_date TEXT NULL,
        quantity NUMERIC(15,3) NOT NULL DEFAULT 0,
        rate NUMERIC(15,2) NOT NULL DEFAULT 0,
        claim_percent NUMERIC(7,2) NOT NULL DEFAULT 100,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_items_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS distribution_claim_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, phone_upload_inbox_id INTEGER NULL,
        source VARCHAR(20) NOT NULL DEFAULT 'upload',
        original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NULL,
        mime_type VARCHAR(100) NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        uploaded_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_docs_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS distribution_claim_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, event VARCHAR(40) NOT NULL,
        from_status VARCHAR(20) NULL, to_status VARCHAR(20) NULL,
        amount NUMERIC(15,2) NULL, note TEXT NULL, user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_events_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS distribution_claim_settlements (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        claim_id INTEGER NOT NULL, settlement_type VARCHAR(32) NOT NULL,
        amount NUMERIC(15,2) NOT NULL, applied_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        settlement_date TEXT NOT NULL, supplier_id INTEGER NULL,
        account_id INTEGER NULL, payment_id INTEGER NULL,
        account_transaction_id INTEGER NULL, purchase_invoice_id INTEGER NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'posted',
        reference VARCHAR(255) NULL, notes TEXT NULL, created_by INTEGER NULL,
        cancelled_by INTEGER NULL, cancelled_at TEXT NULL, cancel_reason TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_claim_settle_claim_fk FOREIGN KEY (claim_id)
          REFERENCES distribution_claims (id) ON DELETE RESTRICT);
CREATE TABLE IF NOT EXISTS distribution_recovery_collections (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        payment_id INTEGER NOT NULL, customer_id INTEGER NOT NULL,
        salesman_id INTEGER NULL, collection_date TEXT NOT NULL,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        advance_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        method VARCHAR(50) NOT NULL DEFAULT 'cash', notes TEXT NULL,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_recovery_payment_unique UNIQUE (payment_id));
CREATE TABLE IF NOT EXISTS distribution_saved_reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        user_id INTEGER NULL, name VARCHAR(255) NOT NULL,
        report_type VARCHAR(32) NOT NULL, group_by VARCHAR(32) NOT NULL,
        compare_mode VARCHAR(32) NOT NULL DEFAULT 'previous_month',
        filters TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS distribution_day_closes (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        close_date TEXT NOT NULL, account_id INTEGER NOT NULL,
        expected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        counted_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        difference NUMERIC(15,2) NOT NULL DEFAULT 0,
        difference_posted TINYINT(1) NOT NULL DEFAULT 0,
        account_transaction_id INTEGER NULL, note TEXT NULL,
        closed_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_day_close_unique UNIQUE (close_date, account_id));
CREATE TABLE IF NOT EXISTS distribution_action_drafts (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        kind VARCHAR(32) NOT NULL, status VARCHAR(20) NOT NULL DEFAULT 'draft',
        product_ids TEXT NULL, supplier_id INTEGER NULL, company_id INTEGER NULL,
        linked_type VARCHAR(40) NULL, linked_id INTEGER NULL,
        total_value NUMERIC(15,2) NOT NULL DEFAULT 0, notes TEXT NULL,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_dist_claims_company_status ON distribution_claims (company_id, status);
CREATE INDEX IF NOT EXISTS idx_dist_claims_status_sent ON distribution_claims (status, sent_date);
CREATE INDEX IF NOT EXISTS idx_dist_claim_items_claim ON distribution_claim_items (claim_id);
CREATE INDEX IF NOT EXISTS idx_dist_claim_settle_claim ON distribution_claim_settlements (claim_id, status);
CREATE INDEX IF NOT EXISTS idx_dist_recovery_date ON distribution_recovery_collections (collection_date, salesman_id);

-- Distribution Module 3 (2026-12-27): gatepass/supply + schemes & rates.
CREATE TABLE IF NOT EXISTS distribution_gatepasses (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        gatepass_number VARCHAR(40) NOT NULL,
        customer_id INTEGER NOT NULL,
        town_id INTEGER NULL,
        area_id INTEGER NULL,
        salesman_id INTEGER NULL,
        vehicle_no VARCHAR(50) NULL,
        driver_name VARCHAR(255) NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'booked',
        supply_date TEXT NOT NULL,
        packed_at TEXT NULL,
        issued_at TEXT NULL,
        out_at TEXT NULL,
        closed_at TEXT NULL,
        cancelled_at TEXT NULL,
        cartons INTEGER NOT NULL DEFAULT 0,
        goods_value NUMERIC(15,2) NOT NULL DEFAULT 0,
        to_collect NUMERIC(15,2) NOT NULL DEFAULT 0,
        collected_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        advance_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        short_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        transporter VARCHAR(255) NULL,
        builty_no VARCHAR(100) NULL,
        freight_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        freight_bearer VARCHAR(20) NOT NULL DEFAULT 'customer',
        freight_paid TINYINT(1) NOT NULL DEFAULT 0,
        freight_expense_id INTEGER NULL,
        builty_document_id INTEGER NULL,
        builty_document_name VARCHAR(255) NULL,
        notes TEXT NULL,
        cancel_reason VARCHAR(255) NULL,
        created_by INTEGER NULL,
        closed_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_gatepass_number_unique UNIQUE (gatepass_number));
CREATE INDEX IF NOT EXISTS idx_dist_gatepass_status_date ON distribution_gatepasses (status, supply_date);
CREATE INDEX IF NOT EXISTS idx_dist_gatepass_customer ON distribution_gatepasses (customer_id, supply_date);
CREATE TABLE IF NOT EXISTS distribution_gatepass_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        gatepass_id INTEGER NOT NULL,
        invoice_id INTEGER NOT NULL,
        invoice_item_id INTEGER NULL,
        product_id INTEGER NULL,
        product_name VARCHAR(255) NULL,
        batch_number VARCHAR(255) NULL,
        expiry TEXT NULL,
        qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        bonus_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        packed_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        carton_no VARCHAR(50) NULL,
        packed TINYINT(1) NOT NULL DEFAULT 0,
        short_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        short_reason VARCHAR(255) NULL,
        delivered_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        returned_good_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        returned_damaged_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        backorder_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        unit_price NUMERIC(15,2) NOT NULL DEFAULT 0,
        line_value NUMERIC(15,2) NOT NULL DEFAULT 0,
        sale_return_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT distribution_gatepass_items_gatepass_id_fk FOREIGN KEY (gatepass_id) REFERENCES distribution_gatepasses (id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS idx_dist_gp_items_gatepass ON distribution_gatepass_items (gatepass_id);
CREATE INDEX IF NOT EXISTS idx_dist_gp_items_invoice_item ON distribution_gatepass_items (invoice_item_id);
CREATE TABLE IF NOT EXISTS distribution_gatepass_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        gatepass_id INTEGER NOT NULL,
        event VARCHAR(40) NOT NULL,
        from_status VARCHAR(20) NULL,
        to_status VARCHAR(20) NULL,
        amount NUMERIC(15,2) NULL,
        note TEXT NULL,
        user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT distribution_gatepass_events_gatepass_id_fk FOREIGN KEY (gatepass_id) REFERENCES distribution_gatepasses (id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS idx_dist_gp_events_gatepass ON distribution_gatepass_events (gatepass_id);
CREATE TABLE IF NOT EXISTS distribution_backorders (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        customer_id INTEGER NOT NULL,
        gatepass_id INTEGER NULL,
        gatepass_item_id INTEGER NULL,
        invoice_id INTEGER NULL,
        product_id INTEGER NULL,
        product_name VARCHAR(255) NULL,
        qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        fulfilled_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'open',
        reason VARCHAR(255) NULL,
        created_by INTEGER NULL,
        cancelled_by INTEGER NULL,
        cancelled_at TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_dist_backorder_customer ON distribution_backorders (customer_id, status);
CREATE TABLE IF NOT EXISTS distribution_quarantine_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        gatepass_id INTEGER NULL,
        gatepass_item_id INTEGER NULL,
        product_id INTEGER NULL,
        product_name VARCHAR(255) NULL,
        batch_number VARCHAR(255) NULL,
        expiry TEXT NULL,
        qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        reason VARCHAR(255) NULL,
        status VARCHAR(24) NOT NULL DEFAULT 'quarantined',
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_dist_quarantine_status ON distribution_quarantine_items (status);
CREATE TABLE IF NOT EXISTS distribution_scheme_declarations (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        scheme_number VARCHAR(40) NOT NULL,
        name VARCHAR(255) NOT NULL,
        company_id INTEGER NULL,
        applies_scope VARCHAR(20) NOT NULL DEFAULT 'product',
        applies_id INTEGER NULL,
        customer_type VARCHAR(100) NULL,
        customer_id INTEGER NULL,
        kind VARCHAR(20) NOT NULL DEFAULT 'bonus',
        buy_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        get_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        percent NUMERIC(7,2) NOT NULL DEFAULT 0,
        rs_off NUMERIC(15,2) NOT NULL DEFAULT 0,
        special_rate NUMERIC(15,2) NOT NULL DEFAULT 0,
        valid_from TEXT NULL,
        valid_to TEXT NULL,
        approval_status VARCHAR(20) NOT NULL DEFAULT 'approved',
        combinable TINYINT(1) NOT NULL DEFAULT 0,
        rest_end_rule VARCHAR(24) NOT NULL DEFAULT 'carry_forward',
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        notes TEXT NULL,
        created_by INTEGER NULL,
        approved_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_scheme_number_unique UNIQUE (scheme_number));
CREATE INDEX IF NOT EXISTS idx_dist_scheme_active ON distribution_scheme_declarations (is_active, approval_status, kind);
CREATE TABLE IF NOT EXISTS distribution_rest_bonus_balances (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        customer_id INTEGER NOT NULL,
        product_id INTEGER NOT NULL,
        scheme_id INTEGER NOT NULL,
        progress_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        owed_units NUMERIC(15,3) NOT NULL DEFAULT 0,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_rest_bonus_unique UNIQUE (customer_id, product_id, scheme_id));
CREATE INDEX IF NOT EXISTS idx_dist_rest_customer ON distribution_rest_bonus_balances (customer_id);
CREATE TABLE IF NOT EXISTS distribution_scheme_applications (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        invoice_id INTEGER NOT NULL,
        invoice_item_id INTEGER NULL,
        customer_id INTEGER NULL,
        product_id INTEGER NULL,
        scheme_id INTEGER NULL,
        kind VARCHAR(20) NOT NULL,
        rate_source VARCHAR(20) NOT NULL DEFAULT 'default',
        paid_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        bonus_units NUMERIC(15,3) NOT NULL DEFAULT 0,
        bonus_clawed NUMERIC(15,3) NOT NULL DEFAULT 0,
        discount_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        bonus_value NUMERIC(15,2) NOT NULL DEFAULT 0,
        rest_before NUMERIC(15,3) NOT NULL DEFAULT 0,
        rest_after NUMERIC(15,3) NOT NULL DEFAULT 0,
        last_progress NUMERIC(15,3) NOT NULL DEFAULT 0,
        returned_qty NUMERIC(15,3) NOT NULL DEFAULT 0,
        status VARCHAR(24) NOT NULL DEFAULT 'applied',
        manual_override TINYINT(1) NOT NULL DEFAULT 0,
        created_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_dist_scheme_app_invoice ON distribution_scheme_applications (invoice_id);
CREATE INDEX IF NOT EXISTS idx_dist_scheme_app_scheme ON distribution_scheme_applications (scheme_id, status);
CREATE TABLE IF NOT EXISTS distribution_scheme_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        invoice_id INTEGER NULL,
        customer_id INTEGER NULL,
        product_id INTEGER NULL,
        scheme_id INTEGER NULL,
        event VARCHAR(40) NOT NULL,
        detail TEXT NULL,
        user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_dist_scheme_audit_invoice ON distribution_scheme_audit (invoice_id);
CREATE TABLE IF NOT EXISTS distribution_late_discounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        document_number VARCHAR(40) NOT NULL,
        customer_id INTEGER NOT NULL,
        company_id INTEGER NULL,
        scheme_id INTEGER NULL,
        discount_date TEXT NOT NULL,
        kind VARCHAR(20) NOT NULL DEFAULT 'percent',
        percent NUMERIC(7,2) NOT NULL DEFAULT 0,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        bonus_units NUMERIC(15,3) NOT NULL DEFAULT 0,
        status VARCHAR(20) NOT NULL DEFAULT 'draft',
        payment_id INTEGER NULL,
        claim_id INTEGER NULL,
        notes TEXT NULL,
        created_by INTEGER NULL,
        approved_by INTEGER NULL,
        posted_at TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_late_discount_number_unique UNIQUE (document_number));
CREATE INDEX IF NOT EXISTS idx_dist_late_customer ON distribution_late_discounts (customer_id, status);
CREATE TABLE IF NOT EXISTS distribution_late_discount_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        late_discount_id INTEGER NOT NULL,
        invoice_id INTEGER NULL,
        product_id INTEGER NULL,
        base_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        amount NUMERIC(15,2) NOT NULL DEFAULT 0,
        bonus_units NUMERIC(15,3) NOT NULL DEFAULT 0,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT distribution_late_discount_items_late_discount_id_fk FOREIGN KEY (late_discount_id) REFERENCES distribution_late_discounts (id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS idx_dist_late_items_doc ON distribution_late_discount_items (late_discount_id);
CREATE TABLE IF NOT EXISTS distribution_periods (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        period VARCHAR(7) NOT NULL,
        status VARCHAR(20) NOT NULL DEFAULT 'open',
        closed_by INTEGER NULL,
        closed_at TEXT NULL,
        reopened_by INTEGER NULL,
        reopened_at TEXT NULL,
        unlock_authorized_by INTEGER NULL,
        unlock_reason TEXT NULL,
        close_count INTEGER NOT NULL DEFAULT 0,
        unlock_count INTEGER NOT NULL DEFAULT 0,
        receivable_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        payable_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        stock_value_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        cash_bank_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        claims_waiting_total NUMERIC(15,2) NOT NULL DEFAULT 0,
        opening_snapshot TEXT NULL,
        backup_ref VARCHAR(255) NULL,
        notes TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_period_unique UNIQUE (period));
CREATE INDEX IF NOT EXISTS idx_dist_period_status ON distribution_periods (status, period);
CREATE TABLE IF NOT EXISTS distribution_period_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        period VARCHAR(7) NOT NULL,
        event VARCHAR(40) NOT NULL,
        user_id INTEGER NULL,
        authorizer_id INTEGER NULL,
        reason TEXT NULL,
        before_snapshot TEXT NULL,
        after_snapshot TEXT NULL,
        detail TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_dist_period_events_period ON distribution_period_events (period, id);
CREATE TABLE IF NOT EXISTS distribution_year_closes (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        year INTEGER NOT NULL,
        closed_by INTEGER NULL,
        closed_at TEXT NULL,
        opening_snapshot TEXT NULL,
        notes TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_year_close_unique UNIQUE (year));
CREATE TABLE IF NOT EXISTS distribution_excel_pack_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        company_id INTEGER NULL,
        company_name VARCHAR(255) NULL,
        period_from TEXT NULL,
        period_to TEXT NULL,
        sheets VARCHAR(255) NULL,
        channel VARCHAR(20) NOT NULL DEFAULT 'download',
        recipient VARCHAR(255) NULL,
        totals TEXT NULL,
        generated_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE INDEX IF NOT EXISTS idx_dist_excel_pack_company ON distribution_excel_pack_logs (company_id, created_at);
