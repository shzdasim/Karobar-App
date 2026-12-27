-- Distribution Module 3 (2026-12-27, Malik-approved design + decisions):
-- Gatepass / Supply + Schemes & Rates. Additive only. Stock deducts on
-- the distribution invoice; a gatepass never deducts stock again.
-- Scheme bonus units deduct stock at Rs 0 on the invoice; rest-bonus
-- updates only on invoice save and reverses exactly on cancel/return.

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
INSERT OR IGNORE INTO permissions (name, guard_name) VALUES ('gatepass.view', 'sanctum'), ('gatepass.create', 'sanctum'), ('gatepass.pack', 'sanctum'), ('gatepass.issue', 'sanctum'), ('gatepass.close', 'sanctum'), ('gatepass.collect', 'sanctum'), ('gatepass.cancel', 'sanctum'), ('schemes.view', 'sanctum'), ('schemes.declare', 'sanctum'), ('schemes.approve', 'sanctum'), ('schemes.manual-override', 'sanctum'), ('rates.declare', 'sanctum'), ('late_discount.view', 'sanctum'), ('late_discount.create', 'sanctum'), ('late_discount.approve', 'sanctum');
INSERT OR IGNORE INTO role_has_permissions (permission_id, role_id)
  SELECT p.id, r.id FROM permissions p, roles r
   WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
     AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
     AND p.name IN ('gatepass.view', 'gatepass.create', 'gatepass.pack', 'gatepass.issue', 'gatepass.close', 'gatepass.collect', 'gatepass.cancel', 'schemes.view', 'schemes.declare', 'schemes.approve', 'schemes.manual-override', 'rates.declare', 'late_discount.view', 'late_discount.create', 'late_discount.approve');
