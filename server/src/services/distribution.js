// Distribution Module 1 (2026-12-27, Malik-approved design): paid add-on
// module, Business Mode retail/distribution/both, distribution masters
// (towns/areas/salesmen/companies), customer licence/NTN identity +
// documents, invoice snapshot, licence Off/Warn/Enforce (Warn default —
// never force a busy supply desk; retail counter never affected).
//
// Entitlement: the signed licence payload must carry the extra module
// 'distribution' (not in any tier), OR the shop is grandfathered: a
// legacy install whose sale_system was already wholesale /
// retail_wholesale when this module first arrived keeps distribution
// without the add-on (migration / first-read derivation below). Fresh
// installs seeded after this module carry an explicit business_mode
// with grandfathered = 0, so the add-on stays a paid extra for them.
'use strict';

const bcrypt = require('bcryptjs');
const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

const BUSINESS_MODES = ['retail', 'distribution', 'both'];
const LICENCE_MODES = ['off', 'warn', 'enforce'];
const DEFAULT_CUSTOMER_TYPES = [
  'Retail Pharmacy', 'Wholesale', 'Doctor',
  'Institute / Hospital', 'Distributor', 'Stockist',
];
const DEFAULT_DOCTOR_LABEL = 'PMDC Registration';
const DISTRIBUTION_PERMISSIONS = [
  'distribution.view',
  'distribution.manage',
  'distribution.documents.view',
  'distribution.documents.manage',
  // Block & Zone Routes (proposal Module 2).
  'distribution.routes',
  'distribution.routes.view',
  'distribution.routes.manage',
  // Med Rep / Doctor / SPO (proposal Module 3).
  'distribution.medrep',
  'distribution.medrep.view',
  'distribution.medrep.manage',
  'distribution.medrep.convert',
];

// ---- Pure helpers (unit-tested) ----

// Legacy sale_system -> Business Mode and back. Unknown/empty reads as
// the historical default (both channels), matching channelSeparation.
function businessModeFromSaleSystem(saleSystem) {
  const v = String(saleSystem || '').trim().toLowerCase();
  if (v === 'retail') return 'retail';
  if (v === 'wholesale') return 'distribution';
  return 'both'; // retail_wholesale and anything legacy/unknown
}
function saleSystemFromBusinessMode(mode) {
  const v = String(mode || '').trim().toLowerCase();
  if (v === 'retail') return 'retail';
  if (v === 'distribution') return 'wholesale';
  return 'retail_wholesale';
}
function normalizeBusinessMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return BUSINESS_MODES.includes(v) ? v : null;
}
function normalizeLicenceMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return LICENCE_MODES.includes(v) ? v : 'warn';
}
function normalizeWarnDays(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 3650) return 30;
  return n;
}
function parseCustomerTypes(raw) {
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch (_) { list = null; }
  }
  if (!Array.isArray(list)) return [...DEFAULT_CUSTOMER_TYPES];
  const cleaned = [...new Set(list.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 50);
  return cleaned.length ? cleaned : [...DEFAULT_CUSTOMER_TYPES];
}

// The customer's primary licence/registration: drug licence for
// pharmacy/wholesale/institute, PMDC registration for doctors. Whichever
// is recorded wins (drug licence first); expiry pairs with its number.
function primaryLicence(customer) {
  const c = customer || {};
  const drugNo = String(c.drug_licence_no || '').trim();
  if (drugNo) {
    return { no: drugNo, expiry: c.drug_licence_expiry ? String(c.drug_licence_expiry).slice(0, 10) : null, kind: 'drug_licence' };
  }
  const regNo = String(c.registration_no || '').trim();
  if (regNo) {
    return { no: regNo, expiry: c.registration_expiry ? String(c.registration_expiry).slice(0, 10) : null, kind: 'registration' };
  }
  return { no: null, expiry: null, kind: null };
}

function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// valid | expiring | expired | missing. Missing = no licence number, or
// a number with no expiry date recorded (expiry drives the warnings, so
// an undated licence cannot be shown as valid).
function licenceStatus(customer, { warnDays = 30, today = todayStr() } = {}) {
  const lic = primaryLicence(customer);
  if (!lic.no || !lic.expiry || !isCalendarDate(lic.expiry)) return 'missing';
  if (lic.expiry < today) return 'expired';
  if (lic.expiry <= addDays(today, normalizeWarnDays(warnDays))) return 'expiring';
  return 'valid';
}

// Enforce gate decision (pure): only distribution/both business mode +
// wholesale sale + enforce mode can block, and only on expired/missing
// licence or missing NTN. Warn/off and retail never block.
function licenceEnforceDecision({ businessMode, saleType, licenceMode, customer, warnDays = 30, today = todayStr() }) {
  const status = licenceStatus(customer, { warnDays, today });
  const ntn = String(customer?.tax_number || '').trim();
  const problems = [];
  if (status === 'expired') problems.push('licence_expired');
  if (status === 'missing') problems.push('licence_missing');
  if (!ntn) problems.push('ntn_missing');
  const applies = ['distribution', 'both'].includes(businessMode)
    && saleType === 'wholesale'
    && normalizeLicenceMode(licenceMode) === 'enforce';
  return { blocked: applies && problems.length > 0, applies, status, problems, ntn_missing: !ntn };
}

// Snapshot copied onto a distribution invoice at save time, so history
// stays true if the customer later moves town/salesman or renews.
function buildInvoiceSnapshot({ customer, town, area, salesman, zone = null, block = null, medrepTags = null }) {
  const lic = primaryLicence(customer);
  return {
    distribution_zone_id: zone ? Number(zone.id) : null,
    distribution_block_id: block ? Number(block.id) : null,
    distribution_zone_name: zone ? zone.name : null,
    distribution_block_name: block ? block.name : null,
    distribution_town_id: town ? Number(town.id) : null,
    distribution_area_id: area ? Number(area.id) : null,
    distribution_salesman_id: salesman ? Number(salesman.id) : null,
    distribution_town_name: town ? town.name : null,
    distribution_area_name: area ? area.name : (customer?.area_name ? String(customer.area_name) : null),
    distribution_salesman_name: salesman ? salesman.name : null,
    customer_licence_no: lic.no,
    customer_licence_expiry: lic.expiry,
    customer_ntn: String(customer?.tax_number || '').trim() || null,
    // Module 2 group-by dimension snapshot (history never rewrites).
    distribution_customer_type: String(customer?.distribution_customer_type || '').trim() || null,
    // Med Rep / Doctor / SPO tags + commission-rate snapshot.
    distribution_med_rep_id: medrepTags?.distribution_med_rep_id ?? null,
    distribution_med_rep_name: medrepTags?.distribution_med_rep_name ?? null,
    distribution_doctor_id: medrepTags?.distribution_doctor_id ?? null,
    distribution_doctor_name: medrepTags?.distribution_doctor_name ?? null,
    distribution_spo_id: medrepTags?.distribution_spo_id ?? null,
    distribution_spo_number: medrepTags?.distribution_spo_number ?? null,
    distribution_company_id: medrepTags?.distribution_company_id ?? null,
    distribution_company_name: medrepTags?.distribution_company_name ?? null,
    distribution_commission_percent: medrepTags?.distribution_commission_percent ?? null,
  };
}
const EMPTY_SNAPSHOT = Object.freeze({
  distribution_zone_id: null, distribution_block_id: null,
  distribution_zone_name: null, distribution_block_name: null,
  distribution_town_id: null, distribution_area_id: null, distribution_salesman_id: null,
  distribution_town_name: null, distribution_area_name: null, distribution_salesman_name: null,
  customer_licence_no: null, customer_licence_expiry: null, customer_ntn: null,
  distribution_customer_type: null,
  distribution_med_rep_id: null, distribution_med_rep_name: null,
  distribution_doctor_id: null, distribution_doctor_name: null,
  distribution_spo_id: null, distribution_spo_number: null,
  distribution_company_id: null, distribution_company_name: null,
  distribution_commission_percent: null,
});

// Customer document upload validation (pure): two slots, JPG/PNG/PDF,
// max 10 MB, magic bytes must match the extension (a renamed file is
// refused, same rule as prescription attachments).
const DOCUMENT_SLOTS = ['licence', 'ntn_certificate'];
const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
const DOCUMENT_TYPES = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.png': 'image/png', '.pdf': 'application/pdf',
};
function sniffDocumentMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.toString('ascii', 0, 4) === '%PDF') return 'application/pdf';
  return null;
}
function validateDocumentUpload({ slot, originalName, size, head }) {
  if (!DOCUMENT_SLOTS.includes(String(slot || ''))) {
    return { ok: false, message: 'Document slot must be licence or ntn_certificate.' };
  }
  const name = String(originalName || '');
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : '';
  const expected = DOCUMENT_TYPES[ext];
  if (!expected) return { ok: false, message: 'Document must be a JPG, PNG or PDF file.' };
  if (!Number.isFinite(Number(size)) || Number(size) <= 0) {
    return { ok: false, message: 'Document file is empty.' };
  }
  if (Number(size) > DOCUMENT_MAX_BYTES) {
    return { ok: false, message: 'Document is too large. Maximum size is 10 MB.' };
  }
  if (head && sniffDocumentMime(head) !== expected) {
    return { ok: false, message: 'File contents do not match its type. Upload a real JPG, PNG or PDF.' };
  }
  return { ok: true, ext, mime: expected };
}

// ---- Schema (runtime ensure; migrator + schema files are the record) ----

const CUSTOMER_COLUMNS = [
  ['distribution_customer_type', 'VARCHAR(100) NULL'],
  ['proprietor_name', 'VARCHAR(255) NULL'],
  ['landmark', 'VARCHAR(255) NULL'],
  ['mobile', 'VARCHAR(60) NULL'],
  ['contact_person', 'VARCHAR(255) NULL'],
  ['contact_mobile', 'VARCHAR(60) NULL'],
  ['town_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['area_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['area_name', 'VARCHAR(255) NULL'],
  ['distribution_salesman_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['supply_day', 'VARCHAR(32) NULL'],
  ['route_sequence', 'INT NULL'],
  ['route_day', 'VARCHAR(32) NULL'],
  ['price_list', 'VARCHAR(100) NULL'],
  ['drug_licence_no', 'VARCHAR(100) NULL'],
  ['drug_licence_category', 'VARCHAR(100) NULL'],
  ['drug_licence_expiry', isSqlite ? 'TEXT NULL' : 'DATE NULL'],
  ['registration_no', 'VARCHAR(100) NULL'],
  ['registration_expiry', isSqlite ? 'TEXT NULL' : 'DATE NULL'],
  ['strn', 'VARCHAR(100) NULL'],
  ['cnic', 'VARCHAR(50) NULL'],
  ['specialisation', 'VARCHAR(255) NULL'],
];
const SALE_INVOICE_COLUMNS = [
  ['distribution_zone_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_block_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_zone_name', 'VARCHAR(255) NULL'],
  ['distribution_block_name', 'VARCHAR(255) NULL'],
  ['distribution_town_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_area_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_salesman_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_town_name', 'VARCHAR(255) NULL'],
  ['distribution_area_name', 'VARCHAR(255) NULL'],
  ['distribution_salesman_name', 'VARCHAR(255) NULL'],
  ['customer_licence_no', 'VARCHAR(100) NULL'],
  ['customer_licence_expiry', isSqlite ? 'TEXT NULL' : 'DATE NULL'],
  ['customer_ntn', 'VARCHAR(100) NULL'],
  ['distribution_customer_type', 'VARCHAR(100) NULL'],
  ['distribution_med_rep_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_med_rep_name', 'VARCHAR(255) NULL'],
  ['distribution_doctor_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_doctor_name', 'VARCHAR(255) NULL'],
  ['distribution_spo_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_spo_number', 'VARCHAR(32) NULL'],
  ['distribution_company_id', isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL'],
  ['distribution_company_name', 'VARCHAR(255) NULL'],
  ['distribution_commission_percent', isSqlite ? 'NUMERIC(5,2) NULL' : 'DECIMAL(5,2) NULL'],
];
const SETTINGS_COLUMNS = [
  ['business_mode', 'VARCHAR(32) NULL'],
  ['distribution_licence_mode', "VARCHAR(16) NOT NULL DEFAULT 'warn'"],
  ['distribution_licence_warn_days', 'INT NOT NULL DEFAULT 30'],
  ['distribution_customer_types', 'TEXT NULL'],
  ['distribution_doctor_label', `VARCHAR(255) NULL DEFAULT '${DEFAULT_DOCTOR_LABEL}'`],
  ['distribution_print_licence_ntn', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['distribution_grandfathered', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_require_route_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
  ['distribution_medrep_commission_percent', isSqlite ? 'NUMERIC(5,2) NOT NULL DEFAULT 0' : 'DECIMAL(5,2) NOT NULL DEFAULT 0'],
  ['distribution_require_medrep_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
];

function tableDdl() {
  if (isSqlite) {
    return [
      `CREATE TABLE IF NOT EXISTS distribution_salesmen (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        name VARCHAR(255) NOT NULL, mobile VARCHAR(60) NULL,
        role VARCHAR(32) NOT NULL DEFAULT 'salesman',
        commission_percent NUMERIC(5,2) NULL,
        user_id INTEGER NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_salesmen_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL)`,
      `CREATE TABLE IF NOT EXISTS distribution_towns (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
        supply_days VARCHAR(255) NULL, default_salesman_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_towns_salesman_fk FOREIGN KEY (default_salesman_id)
          REFERENCES distribution_salesmen (id) ON DELETE SET NULL)`,
      `CREATE TABLE IF NOT EXISTS distribution_areas (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        town_id INTEGER NOT NULL, name VARCHAR(255) NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_areas_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE CASCADE,
        CONSTRAINT dist_areas_unique UNIQUE (town_id, name))`,
      `CREATE TABLE IF NOT EXISTS distribution_salesman_towns (
        salesman_id INTEGER NOT NULL, town_id INTEGER NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (salesman_id, town_id),
        CONSTRAINT dist_st_salesman_fk FOREIGN KEY (salesman_id) REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
        CONSTRAINT dist_st_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS distribution_companies (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
        default_supplier_id INTEGER NULL, claim_contact VARCHAR(255) NULL,
        expiry_claim_policy TEXT NULL, notes TEXT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_companies_supplier_fk FOREIGN KEY (default_supplier_id)
          REFERENCES suppliers (id) ON DELETE SET NULL)`,
      `CREATE TABLE IF NOT EXISTS distribution_company_brands (
        company_id INTEGER NOT NULL, brand_id INTEGER NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (company_id, brand_id),
        CONSTRAINT dist_cb_company_fk FOREIGN KEY (company_id) REFERENCES distribution_companies (id) ON DELETE CASCADE,
        CONSTRAINT dist_cb_brand_fk FOREIGN KEY (brand_id) REFERENCES brands (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS distribution_company_sync_exclusions (
        brand_id INTEGER NOT NULL PRIMARY KEY,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_sync_excl_brand_fk FOREIGN KEY (brand_id)
          REFERENCES brands (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS customer_documents (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        customer_id INTEGER NOT NULL, slot VARCHAR(32) NOT NULL,
        original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
        mime_type VARCHAR(100) NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0,
        uploaded_by INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT cust_docs_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE,
        CONSTRAINT cust_docs_unique UNIQUE (customer_id, slot))`,
    ];
  }
  return [
    `CREATE TABLE IF NOT EXISTS distribution_salesmen (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL, mobile VARCHAR(60) NULL,
      role VARCHAR(32) NOT NULL DEFAULT 'salesman',
      commission_percent DECIMAL(5,2) NULL,
      user_id BIGINT UNSIGNED NULL, is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_salesmen_user (user_id),
      CONSTRAINT dist_salesmen_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_towns (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
      supply_days VARCHAR(255) NULL, default_salesman_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_towns_salesman (default_salesman_id),
      CONSTRAINT dist_towns_salesman_fk FOREIGN KEY (default_salesman_id)
        REFERENCES distribution_salesmen (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_areas (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      town_id BIGINT UNSIGNED NOT NULL, name VARCHAR(255) NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY dist_areas_unique (town_id, name),
      CONSTRAINT dist_areas_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_salesman_towns (
      salesman_id BIGINT UNSIGNED NOT NULL, town_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (salesman_id, town_id),
      KEY idx_dist_st_town (town_id),
      CONSTRAINT dist_st_salesman_fk FOREIGN KEY (salesman_id) REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
      CONSTRAINT dist_st_town_fk FOREIGN KEY (town_id) REFERENCES distribution_towns (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_companies (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
      default_supplier_id BIGINT UNSIGNED NULL, claim_contact VARCHAR(255) NULL,
      expiry_claim_policy TEXT NULL, notes TEXT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_companies_supplier (default_supplier_id),
      CONSTRAINT dist_companies_supplier_fk FOREIGN KEY (default_supplier_id)
        REFERENCES suppliers (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_company_brands (
      company_id BIGINT UNSIGNED NOT NULL, brand_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (company_id, brand_id),
      KEY idx_dist_cb_brand (brand_id),
      CONSTRAINT dist_cb_company_fk FOREIGN KEY (company_id) REFERENCES distribution_companies (id) ON DELETE CASCADE,
      CONSTRAINT dist_cb_brand_fk FOREIGN KEY (brand_id) REFERENCES brands (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_company_sync_exclusions (
      brand_id BIGINT UNSIGNED NOT NULL PRIMARY KEY,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      CONSTRAINT dist_sync_excl_brand_fk FOREIGN KEY (brand_id)
        REFERENCES brands (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS customer_documents (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      customer_id BIGINT UNSIGNED NOT NULL, slot VARCHAR(32) NOT NULL,
      original_name VARCHAR(255) NOT NULL, stored_path VARCHAR(500) NOT NULL,
      mime_type VARCHAR(100) NOT NULL, size_bytes BIGINT NOT NULL DEFAULT 0,
      uploaded_by BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY cust_docs_unique (customer_id, slot),
      CONSTRAINT cust_docs_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  ];
}

let schemaReady = null;
function ensureDistributionSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const ddl of tableDdl()) {
        try { await pool.query(ddl); } catch (_) { /* migrator backstop */ }
      }
      const addColumns = async (table, cols) => {
        try {
          const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
          const have = new Set(existing.map((c) => c.Field));
          for (const [col, def] of cols) {
            if (!have.has(col)) {
              try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* backstop */ }
            }
          }
        } catch (_) { /* table absent on a bare DB */ }
      };
      await addColumns('customers', CUSTOMER_COLUMNS);
      await addColumns('sale_invoices', SALE_INVOICE_COLUMNS);
      await addColumns('settings', SETTINGS_COLUMNS);
      // Block & Zone Routes masters/columns (lazy require: the routes
      // service must not load this file at module scope).
      try {
        await require('./distributionRoutes').ensureRouteSchema();
      } catch (_) { /* migrator backstop */ }
      // Permissions: create once + grant Admin (existing custom roles are
      // untouched — grant deliberately in Roles, same as lane-D).
      for (const name of DISTRIBUTION_PERMISSIONS) {
        try {
          await pool.query(
            "INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')", [name]);
        } catch (_) { /* permissions table absent on bare DB */ }
      }
      try {
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.guard_name = 'sanctum' AND r.name = 'Admin' AND r.guard_name = 'sanctum'
              AND p.name IN (${DISTRIBUTION_PERMISSIONS.map(() => '?').join(', ')})`,
          DISTRIBUTION_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

// ---- Context / entitlement ----

async function licenceEntitled(conn = pool) {
  try {
    const [rows] = await conn.query('SELECT * FROM licenses ORDER BY id DESC LIMIT 1');
    if (!rows.length) return false;
    const { licenseRecordStatus, resolveModules } = require('./licenseVerifier');
    if (licenseRecordStatus(rows[0]) !== 'valid') return false;
    let payload = null;
    try { payload = rows[0].payload ? JSON.parse(rows[0].payload) : null; } catch (_) { payload = null; }
    if (!payload) return false;
    if (payload.exp && Number(payload.exp) > 0 && Date.now() > Number(payload.exp) * 1000) return false;
    return resolveModules(payload).includes('distribution');
  } catch (_) {
    return false; // no licences table yet: not entitled, never crash a read
  }
}

// Load settings row, deriving + persisting business_mode / grandfathered
// on first read for legacy rows (business_mode NULL). Returns the row
// (possibly {} when no settings row exists yet).
async function loadSettingsRow(conn = pool) {
  await ensureDistributionSchema().catch(() => {});
  let row = null;
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    row = rows[0] || null;
  } catch (_) { row = null; }
  if (!row) return {};
  if (!normalizeBusinessMode(row.business_mode)) {
    const mode = businessModeFromSaleSystem(row.sale_system);
    const grandfathered = mode === 'retail' ? Number(row.distribution_grandfathered || 0) : 1;
    try {
      await conn.query(
        'UPDATE settings SET business_mode = ?, distribution_grandfathered = ? WHERE id = 1',
        [mode, grandfathered]);
    } catch (_) { /* read still answers with derived values */ }
    row = { ...row, business_mode: mode, distribution_grandfathered: grandfathered };
  }
  return row;
}

async function distributionContext(conn = pool) {
  const s = await loadSettingsRow(conn);
  const businessMode = normalizeBusinessMode(s.business_mode)
    || businessModeFromSaleSystem(s.sale_system);
  // Module 5: one add-on state machine (active / trial / grace /
  // read-only / grandfathered / not included). entitled stays true
  // in read-only so menus + viewing remain; can_write gates posting.
  const m5 = require('./distributionModule5');
  const addon = await m5.addonStateFor(conn, s).catch(() => null);
  const grandfathered = addon ? addon.grandfathered
    : Number(s.distribution_grandfathered || 0) === 1;
  const entitled = addon ? addon.entitled
    : (grandfathered || await licenceEntitled(conn));
  return {
    business_mode: businessMode,
    entitled,
    grandfathered,
    addon_status: addon?.status || (entitled ? 'active' : 'not_included'),
    can_write_distribution: addon ? addon.can_write : entitled,
    distribution_read_only: addon ? addon.read_only : false,
    addon_expires_at: addon?.expires_at || null,
    addon_days_left: addon?.days_left ?? null,
    addon_warning_level: addon?.warning_level ?? null,
    addon_message: addon?.message || null,
    trial: addon?.trial || null,
    bookers_included: addon?.bookers_included ?? 0,
    licence_mode: normalizeLicenceMode(s.distribution_licence_mode),
    require_route_mode: require('./distributionRoutes')
      .normalizeRequireRouteMode(s.distribution_require_route_mode),
    medrep_commission_percent: require('./distributionMedRep')
      .normalizeCommission(s.distribution_medrep_commission_percent, 0) || 0,
    require_medrep_mode: require('./distributionMedRep')
      .normalizeRequireMode(s.distribution_require_medrep_mode),
    warn_days: normalizeWarnDays(s.distribution_licence_warn_days ?? 30),
    customer_types: parseCustomerTypes(s.distribution_customer_types),
    doctor_label: String(s.distribution_doctor_label || '').trim() || DEFAULT_DOCTOR_LABEL,
    print_licence_ntn: Number(s.distribution_print_licence_ntn ?? 1) === 1,
    sale_system: s.sale_system || saleSystemFromBusinessMode(businessMode),
  };
}

// ---- Invoice snapshot + enforce (sale create/update) ----

async function resolveMaster(conn, table, id, field) {
  if (id === undefined || id === null || id === '') return null;
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) {
    const err = new Error(`The ${field} must be a valid id.`);
    err.status = 422;
    err.body = { message: err.message, errors: { [field]: [err.message] } };
    throw err;
  }
  const extra = table === 'distribution_areas' ? ', town_id'
    : table === 'distribution_towns' ? ', zone_id, block_id'
      : table === 'distribution_blocks' ? ', zone_id' : '';
  const [rows] = await conn.query(`SELECT id, name${extra} FROM ${table} WHERE id = ? LIMIT 1`, [n]);
  if (!rows.length) {
    const err = new Error(`The selected ${field} does not exist.`);
    err.status = 422;
    err.body = { message: err.message, errors: { [field]: [err.message] } };
    throw err;
  }
  return rows[0];
}

// Manager PIN override: same operator_pins mechanism as Rx/clinical
// (module sale_invoice or all), owner must be an active user who is
// Admin or holds distribution.manage.
async function resolveLicencePinAuthorizer(conn, pin) {
  const value = String(pin || '').trim();
  if (!/^\d{4}$/.test(value)) return null;
  let rows;
  try {
    [rows] = await conn.query(
      "SELECT owner_type, owner_id, pin_hash FROM operator_pins WHERE module IN ('sale_invoice', 'all')");
  } catch (_) { return null; }
  for (const row of rows) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await bcrypt.compare(value, row.pin_hash))) continue;
    let userId = null;
    if (row.owner_type === 'user') userId = Number(row.owner_id);
    else if (row.owner_type === 'employee') {
      const [emp] = await conn.query('SELECT user_id FROM employees WHERE id = ? LIMIT 1', [row.owner_id]);
      userId = emp[0]?.user_id ? Number(emp[0].user_id) : null;
    }
    if (!userId) continue;
    const [urows] = await conn.query('SELECT id, name, status FROM users WHERE id = ? LIMIT 1', [userId]);
    const u = urows[0];
    if (!u || (u.status || 'active') !== 'active') continue;
    const [roles] = await conn.query(
      `SELECT r.name FROM roles r JOIN model_has_roles mhr ON mhr.role_id = r.id
        WHERE mhr.model_type IN (?, ?) AND mhr.model_id = ?`,
      ['App\\Models\\User', 'AppModelsUser', userId]).catch(() => [[]]);
    if (roles.some((r) => ['Admin', 'admin', 'super-admin'].includes(r.name))) {
      return { id: u.id, name: u.name };
    }
    const [perms] = await conn.query(
      `SELECT p.name FROM permissions p
        WHERE p.name = 'distribution.manage' AND (
          p.id IN (SELECT permission_id FROM model_has_permissions WHERE model_type IN (?, ?) AND model_id = ?)
          OR p.id IN (SELECT permission_id FROM role_has_permissions WHERE role_id IN
            (SELECT role_id FROM model_has_roles WHERE model_type IN (?, ?) AND model_id = ?)))`,
      ['App\\Models\\User', 'AppModelsUser', userId, 'App\\Models\\User', 'AppModelsUser', userId]).catch(() => [[]]);
    if (perms.length) return { id: u.id, name: u.name };
  }
  return null;
}

function readOnlyError(ctx) {
  const message = ctx.addon_message
    || 'Distribution is read-only. Renew the add-on to make new distribution bills.';
  const err = new Error(message);
  err.status = 403;
  err.body = { message, code: 'distribution_read_only', addon_status: ctx.addon_status };
  return err;
}

// Fix E-B2: delete / reverse / meta-edit of a wholesale bill is also
// blocked while distribution is read-only (expired add-on/trial).
// Retail bills, viewing, printing, collecting dues and exporting
// stay allowed. Throws {status:403, body} when blocked.
async function assertWholesaleWritable(conn, invoice) {
  if (!invoice || invoice.sale_type !== 'wholesale') return;
  const ctx = await distributionContext(conn);
  if (ctx.distribution_read_only) throw readOnlyError(ctx);
}

// Resolve + validate the distribution snapshot for a sale save and run
// the licence enforce gate. Retail always returns the empty snapshot
// and is never blocked. Wholesale defaults town/area/salesman from the
// customer when the payload omits them; on update, omitted fields keep
// the invoice's existing snapshot ids (legacy edit forms), explicit
// null clears. Throws {status:422, body} on a blocked/invalid save.
async function prepareDistributionSale(conn, { data, existingInvoice = null }) {
  await ensureDistributionSchema().catch(() => {});
  // Fix E-B2: read-only distribution blocks EDITING a wholesale bill
  // too (including wholesale->retail retype), not only new bills.
  if (data.sale_type !== 'wholesale' && existingInvoice?.sale_type === 'wholesale') {
    const ctx = await distributionContext(conn);
    if (ctx.distribution_read_only) throw readOnlyError(ctx);
    return { snapshot: { ...EMPTY_SNAPSHOT }, override: null, licence_status: null };
  }
  if (data.sale_type !== 'wholesale') {
    return { snapshot: { ...EMPTY_SNAPSHOT }, override: null, licence_status: null };
  }
  const [custRows] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
  const customer = custRows[0] || {};
  const pick = (field, customerField, existingField) => {
    if (data[field] !== undefined) return data[field];
    if (existingInvoice && existingInvoice[existingField]) return existingInvoice[existingField];
    return customer[customerField] ?? null;
  };
  const town = await resolveMaster(conn, 'distribution_towns',
    pick('distribution_town_id', 'town_id', 'distribution_town_id'), 'distribution_town_id');
  const area = await resolveMaster(conn, 'distribution_areas',
    pick('distribution_area_id', 'area_id', 'distribution_area_id'), 'distribution_area_id');
  const salesman = await resolveMaster(conn, 'distribution_salesmen',
    pick('distribution_salesman_id', 'distribution_salesman_id', 'distribution_salesman_id'),
    'distribution_salesman_id');
  if (area && town && Number(area.town_id) !== Number(town.id)) {
    const err = new Error('The selected area does not belong to the selected town.');
    err.status = 422;
    err.body = { message: err.message, errors: { distribution_area_id: [err.message] } };
    throw err;
  }
  // Block & Zone snapshot: explicit payload wins, else the town's
  // assignment, else the existing invoice's (legacy edit forms).
  // Optional at every level — unassigned is a valid snapshot.
  const routeSvc = require('./distributionRoutes');
  const block = await resolveMaster(conn, 'distribution_blocks',
    data.distribution_block_id !== undefined
      ? data.distribution_block_id
      : (town?.block_id ?? existingInvoice?.distribution_block_id ?? null),
    'distribution_block_id');
  const zone = await resolveMaster(conn, 'distribution_zones',
    data.distribution_zone_id !== undefined
      ? data.distribution_zone_id
      : (town?.zone_id ?? block?.zone_id ?? existingInvoice?.distribution_zone_id ?? null),
    'distribution_zone_id');
  const hierErr = routeSvc.hierarchyError({ townZoneId: zone?.id, block });
  if (hierErr) {
    const err = new Error(hierErr);
    err.status = 422;
    err.body = { message: err.message, errors: { distribution_block_id: [err.message] } };
    throw err;
  }
  const ctx = await distributionContext(conn);
  // Module 5: expired add-on/trial past grace = distribution
  // read-only. New wholesale (distribution) bills pause with a plain
  // message; retail never reaches here, collecting old dues and
  // viewing/export stay allowed, data is never deleted.
  if (ctx.distribution_read_only) throw readOnlyError(ctx);
  // Require block/zone (Off default): Enforce refuses a wholesale
  // bill with no block/zone; Warn reports only. Retail never here.
  const routeGate = routeSvc.routeGateDecision({
    businessMode: ctx.business_mode, saleType: 'wholesale',
    mode: ctx.require_route_mode, zoneId: zone?.id, blockId: block?.id,
  });
  if (routeGate.blocked) {
    const missing = routeGate.problems
      .map((p) => (p === 'block_missing' ? 'block' : 'zone')).join(' and ');
    const message = `Cannot save this distribution invoice: no ${missing} is set for this customer/town. `
      + 'Assign the town to a block/zone under Towns, Blocks & Zones, or set '
      + 'Settings > Distribution > Block/Zone on invoice to Warn or Off.';
    const err = new Error(message);
    err.status = 422;
    err.body = {
      message, requires_route: true, problems: routeGate.problems,
      errors: { distribution_block_id: [message] },
    };
    throw err;
  }
  // Med Rep / Doctor / SPO tags (proposal Module 3): explicit payload
  // wins, SPO fills rep/doctor/company, update keeps existing tags.
  // Require rep/doctor (Off default): Enforce refuses a wholesale bill
  // with no rep/doctor; Warn reports only. Retail never reaches here.
  const medrepSvc = require('./distributionMedRep');
  const medrepSettings = await medrepSvc.medrepSettings(conn);
  const medrepTags = await medrepSvc.resolveSaleTags(conn, {
    data, existingInvoice, settings: medrepSettings,
  });
  const medrepGate = medrepSvc.medrepGateDecision({
    businessMode: ctx.business_mode, saleType: 'wholesale',
    mode: medrepSettings.require_mode,
    medRepId: medrepTags.medRepId, doctorId: medrepTags.doctorId,
  });
  if (medrepGate.blocked) {
    const missing = medrepGate.problems
      .map((p) => (p === 'med_rep_missing' ? 'med rep' : 'doctor')).join(' and ');
    const message = `Cannot save this distribution invoice: no ${missing} is selected. `
      + 'Pick the med rep and doctor on the invoice, or set '
      + 'Settings > Distribution > Med Rep / Doctor on invoice to Warn or Off.';
    const err = new Error(message);
    err.status = 422;
    err.body = {
      message, requires_medrep: true, problems: medrepGate.problems,
      errors: { distribution_med_rep_id: [message] },
    };
    throw err;
  }
  const decision = licenceEnforceDecision({
    businessMode: ctx.business_mode, saleType: 'wholesale',
    licenceMode: ctx.licence_mode, customer, warnDays: ctx.warn_days,
  });
  let override = null;
  if (decision.blocked) {
    const pin = data.distribution_licence_override_pin || data.manager_pin || data.operator_pin;
    const authorizer = await resolveLicencePinAuthorizer(conn, pin);
    if (!authorizer) {
      const reasons = decision.problems.map((p) => ({
        licence_expired: 'drug licence/registration has expired',
        licence_missing: 'drug licence/registration number or expiry is missing',
        ntn_missing: 'NTN is missing',
      }[p])).join('; ');
      const message = `Cannot save this distribution invoice: customer ${reasons}. `
        + 'Update the customer licence/NTN details, or enter a manager PIN to override.';
      const err = new Error(message);
      err.status = 422;
      err.body = {
        message,
        requires_distribution_licence_override: true,
        licence_status: decision.status,
        problems: decision.problems,
        errors: { distribution_licence: [message] },
      };
      throw err;
    }
    override = { authorizingUser: authorizer, problems: decision.problems, status: decision.status };
  }
  return {
    snapshot: buildInvoiceSnapshot({
      customer, town, area, salesman, zone, block,
      medrepTags: medrepTags.snapshot,
    }),
    override,
    licence_status: decision.status,
    route_warnings: routeGate.warned ? routeGate.problems : [],
    medrep_warnings: medrepGate.warned ? medrepGate.problems : [],
  };
}

// ---- Principal master sync from product companies/brands ----
// Products carry their company as brand_id; the principal master
// (distribution_companies) started empty, so Claims / Principal Excel /
// scheme company dropdowns showed nothing although every product had a
// company. Sync: every brand that has products gets a principal of the
// same name with the brand linked. A principal a person already made
// under that name (any case) adopts the brand instead of duplicating.
// Deliberate delete/unlink records an exclusion so sync never resurrects
// it; manually re-adding/re-linking clears the exclusion.
const normalizeCompanyName = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();

async function recordCompanySyncExclusions(brandIds, conn = pool) {
  const ids = [...new Set((brandIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    await conn.query(
      'INSERT IGNORE INTO distribution_company_sync_exclusions (brand_id) VALUES (?)', [id]);
  }
}
async function clearCompanySyncExclusions(brandIds, conn = pool) {
  const ids = [...new Set((brandIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return;
  await conn.query(
    `DELETE FROM distribution_company_sync_exclusions
      WHERE brand_id IN (${ids.map(() => '?').join(', ')})`, ids);
}
// Manual create/rename to a brand's name is a person re-adding that
// principal: clear its exclusion so sync links the brand to it.
async function clearCompanySyncExclusionForName(name, conn = pool) {
  const wanted = normalizeCompanyName(name);
  if (!wanted) return;
  const [brands] = await conn.query('SELECT id, name FROM brands');
  const ids = brands.filter((b) => normalizeCompanyName(b.name) === wanted)
    .map((b) => Number(b.id));
  await clearCompanySyncExclusions(ids, conn);
}

let principalSyncChain = Promise.resolve();
function syncPrincipalsFromProductBrands(conn = pool) {
  const run = async () => {
    await ensureDistributionSchema().catch(() => {});
    const [brands] = await conn.query(
      `SELECT b.id, b.name FROM brands b
        WHERE EXISTS (SELECT 1 FROM products p WHERE p.brand_id = b.id)
        ORDER BY b.name`);
    if (!brands.length) return { created: 0, linked: 0 };
    const [links] = await conn.query(
      'SELECT brand_id FROM distribution_company_brands');
    const linkedBrandIds = new Set(links.map((r) => Number(r.brand_id)));
    let excluded = new Set();
    try {
      const [rows] = await conn.query(
        'SELECT brand_id FROM distribution_company_sync_exclusions');
      excluded = new Set(rows.map((r) => Number(r.brand_id)));
    } catch (_) { /* table not migrated yet: nothing excluded */ }
    const [companies] = await conn.query(
      'SELECT id, name FROM distribution_companies ORDER BY id');
    const companyByName = new Map();
    for (const c of companies) {
      const key = normalizeCompanyName(c.name);
      if (key && !companyByName.has(key)) companyByName.set(key, Number(c.id));
    }
    let created = 0;
    let linked = 0;
    for (const brand of brands) {
      const brandId = Number(brand.id);
      const name = String(brand.name || '').trim();
      if (!name || linkedBrandIds.has(brandId) || excluded.has(brandId)) continue;
      let companyId = companyByName.get(normalizeCompanyName(name));
      if (!companyId) {
        // eslint-disable-next-line no-await-in-loop
        const [ins] = await conn.query(
          'INSERT INTO distribution_companies (name) VALUES (?)', [name.slice(0, 255)]);
        companyId = Number(ins.insertId);
        companyByName.set(normalizeCompanyName(name), companyId);
        created += 1;
      }
      // eslint-disable-next-line no-await-in-loop
      await conn.query(
        'INSERT IGNORE INTO distribution_company_brands (company_id, brand_id) VALUES (?, ?)',
        [companyId, brandId]);
      linkedBrandIds.add(brandId);
      linked += 1;
    }
    return { created, linked };
  };
  // Serialize in-process so two dropdown reads cannot race-create the
  // same principal (company name has no unique constraint).
  principalSyncChain = principalSyncChain.then(run, run);
  return principalSyncChain;
}

module.exports = {
  BUSINESS_MODES,
  LICENCE_MODES,
  DEFAULT_CUSTOMER_TYPES,
  DEFAULT_DOCTOR_LABEL,
  DISTRIBUTION_PERMISSIONS,
  DOCUMENT_SLOTS,
  DOCUMENT_MAX_BYTES,
  EMPTY_SNAPSHOT,
  businessModeFromSaleSystem,
  saleSystemFromBusinessMode,
  normalizeBusinessMode,
  normalizeLicenceMode,
  normalizeWarnDays,
  parseCustomerTypes,
  primaryLicence,
  licenceStatus,
  licenceEnforceDecision,
  buildInvoiceSnapshot,
  validateDocumentUpload,
  sniffDocumentMime,
  ensureDistributionSchema,
  _tableDdl: tableDdl,
  _columns: { CUSTOMER_COLUMNS, SALE_INVOICE_COLUMNS, SETTINGS_COLUMNS },
  licenceEntitled,
  loadSettingsRow,
  distributionContext,
  resolveLicencePinAuthorizer,
  prepareDistributionSale,
  assertWholesaleWritable,
  syncPrincipalsFromProductBrands,
  recordCompanySyncExclusions,
  clearCompanySyncExclusions,
  clearCompanySyncExclusionForName,
};
