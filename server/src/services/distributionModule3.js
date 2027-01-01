// Distribution Module 3 (2026-12-27, Malik-approved design + decisions):
// Gatepass / Supply (booked -> packed -> issued -> out -> delivered /
// partial / returned / cancelled) and Schemes & Rates (declarations,
// rate precedence, rest-bonus, late discount, scheme report).
//
// MONEY / STOCK RULES (core, test-pinned):
// - Stock deducts ONCE, on the distribution invoice (existing wholesale
//   path, bonus units included at Rs 0). A gatepass NEVER deducts stock
//   again; it only moves already-sold goods and proves delivery.
// - Returned good goods restock the SAME batch through an auto
//   sale-return (credit allocated to that invoice). Damaged goods go to
//   quarantine (distribution_quarantine_items) and NEVER become saleable
//   stock; their paid value is credited on the same return document.
// - Freight: We Pay + paid = transport expense (cash out once, linked);
//   We Pay + unpaid = payable note, no cash; Customer Pays = challan
//   note only; Added in Invoice = shown, never recharged.
// - Collection on close uses the Module 2 recovery engine
//   (oldest-bill-first); short stays in the ledger, over = advance.
// - Schemes: precedence Customer > Customer Type > Company > Default,
//   one scheme per line unless marked combinable (then one bonus + one
//   rate scheme may stack). A manually typed rate is never silently
//   overridden: it needs the manual-override permission and is audited.
//   Rest-bonus updates only on invoice save; invoice reverse / edit /
//   sale-return reverses applications + rest-bonus exactly (recomputed
//   from net paid quantity, so partial returns claw bonus back only
//   when the remaining quantity no longer earns it).
// - Late discount posts a customer credit; the original invoice is
//   untouched. Raising a Module 2 Scheme claim from it is receivable
//   tracking only — the credit posts once, never twice.
'use strict';

const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');
const dist = require('./distribution');
const m2 = require('./distributionModule2');
const paymentsSvc = require('./payments');
const { deposit, withdraw, resolveAccount } = require('../routes/accounts');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const r3 = (v) => Math.round(n(v) * 1000) / 1000;
const dateOnly = (v) => (v === null || v === undefined ? null : String(v).slice(0, 10));
function fail(status, message, errors) {
  const e = new Error(message);
  e.status = status;
  e.body = { message, ...(errors ? { errors } : {}) };
  throw e;
}
const vfail = (field, message) => fail(422, message, { [field]: [message] });
const cleanStr = (v, max = 255) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s.slice(0, max);
};
const cleanId = (v) => {
  if (v === undefined || v === null || v === '') return null;
  const x = Number(v);
  return Number.isInteger(x) && x > 0 ? x : NaN;
};
const cleanDate = (v, fallback = todayStr()) => {
  const s = v ? String(v).slice(0, 10) : fallback;
  return isCalendarDate(s) ? s : null;
};
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

// ---- Settings (Settings -> Distribution tab) ----
const MODES = ['off', 'warn', 'enforce'];
const REST_END_RULES = ['carry_forward', 'expire', 'give_discount'];
const MODULE3_SETTINGS_COLUMNS = [
  ['distribution_gatepass_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['distribution_gatepass_cartons_mode', "VARCHAR(16) NOT NULL DEFAULT 'warn'"],
  ['distribution_gatepass_freight_mode', "VARCHAR(16) NOT NULL DEFAULT 'warn'"],
  ['distribution_gatepass_number_prefix', "VARCHAR(16) NOT NULL DEFAULT 'GP'"],
  ['distribution_gatepass_number_next', 'INT NOT NULL DEFAULT 1'],
  ['distribution_gatepass_print_a4_copies', 'INT NOT NULL DEFAULT 2'],
  ['distribution_gatepass_print_thermal_copies', 'INT NOT NULL DEFAULT 1'],
  ['distribution_schemes_enabled', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['distribution_scheme_auto_apply', 'TINYINT(1) NOT NULL DEFAULT 1'],
  ['distribution_scheme_approval_required', 'TINYINT(1) NOT NULL DEFAULT 0'],
  ['distribution_scheme_manual_override_permission', "VARCHAR(100) NOT NULL DEFAULT 'schemes.manual-override'"],
  ['distribution_scheme_rest_end_rule', "VARCHAR(24) NOT NULL DEFAULT 'carry_forward'"],
  ['distribution_late_discount_approval_required', 'TINYINT(1) NOT NULL DEFAULT 1'],
];
const MODULE3_PERMISSIONS = [
  'gatepass.view', 'gatepass.create', 'gatepass.pack', 'gatepass.issue',
  'gatepass.close', 'gatepass.collect', 'gatepass.cancel',
  'schemes.view', 'schemes.declare', 'schemes.approve',
  'schemes.manual-override', 'rates.declare',
  'late_discount.view', 'late_discount.create', 'late_discount.approve',
];

function module3Settings(row = {}) {
  const mode = (v, dflt) => (MODES.includes(String(v || '').toLowerCase())
    ? String(v).toLowerCase() : dflt);
  const intIn = (v, dflt, min, max) => {
    const x = Number(v);
    return Number.isInteger(x) && x >= min && x <= max ? x : dflt;
  };
  const prefix = String(row.distribution_gatepass_number_prefix || 'GP')
    .trim().replace(/[^A-Za-z0-9-]/g, '').slice(0, 16) || 'GP';
  return {
    gatepass_enabled: Number(row.distribution_gatepass_enabled ?? 1) === 1,
    gatepass_cartons_mode: mode(row.distribution_gatepass_cartons_mode, 'warn'),
    gatepass_freight_mode: mode(row.distribution_gatepass_freight_mode, 'warn'),
    gatepass_number_prefix: prefix,
    gatepass_number_next: intIn(row.distribution_gatepass_number_next, 1, 1, 999999999),
    gatepass_print_a4_copies: intIn(row.distribution_gatepass_print_a4_copies, 2, 0, 10),
    gatepass_print_thermal_copies: intIn(row.distribution_gatepass_print_thermal_copies, 1, 0, 10),
    schemes_enabled: Number(row.distribution_schemes_enabled ?? 1) === 1,
    scheme_auto_apply: Number(row.distribution_scheme_auto_apply ?? 1) === 1,
    scheme_approval_required: Number(row.distribution_scheme_approval_required ?? 0) === 1,
    scheme_manual_override_permission:
      cleanStr(row.distribution_scheme_manual_override_permission, 100) || 'schemes.manual-override',
    scheme_rest_end_rule: REST_END_RULES.includes(row.distribution_scheme_rest_end_rule)
      ? row.distribution_scheme_rest_end_rule : 'carry_forward',
    late_discount_approval_required:
      Number(row.distribution_late_discount_approval_required ?? 1) === 1,
  };
}
async function loadModule3Settings(conn = pool) {
  await ensureModule3Schema().catch(() => {});
  let row = {};
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    row = rows[0] || {};
  } catch (_) { row = {}; }
  return module3Settings(row);
}

// ---- Schema (one spec -> SQLite + MySQL DDL, migrations, schema files) ----
// Column spec: [name, kind, tail]. kind: ref|money|qty|pct|date|datetime|
// int|bool|text|strNN. FKs are declared only where the parent table is
// guaranteed; cross-module links (invoice, expense, claim, payment) stay
// plain ids so a gatepass/scheme history row can never block deleting
// the money document it references (audit trail, Module 2 precedent).
const TABLES = [
  {
    name: 'distribution_gatepasses',
    cols: [
      ['gatepass_number', 'str40', 'NOT NULL'],
      ['customer_id', 'ref', 'NOT NULL'],
      ['town_id', 'ref', 'NULL'], ['area_id', 'ref', 'NULL'],
      ['salesman_id', 'ref', 'NULL'],
      ['vehicle_no', 'str50', 'NULL'], ['driver_name', 'str255', 'NULL'],
      ['status', 'str20', "NOT NULL DEFAULT 'booked'"],
      ['supply_date', 'date', 'NOT NULL'],
      ['packed_at', 'datetime', 'NULL'], ['issued_at', 'datetime', 'NULL'],
      ['out_at', 'datetime', 'NULL'], ['closed_at', 'datetime', 'NULL'],
      ['cancelled_at', 'datetime', 'NULL'],
      ['cartons', 'int', 'NOT NULL DEFAULT 0'],
      ['goods_value', 'money', 'NOT NULL DEFAULT 0'],
      ['to_collect', 'money', 'NOT NULL DEFAULT 0'],
      ['collected_amount', 'money', 'NOT NULL DEFAULT 0'],
      ['advance_amount', 'money', 'NOT NULL DEFAULT 0'],
      ['short_amount', 'money', 'NOT NULL DEFAULT 0'],
      ['transporter', 'str255', 'NULL'], ['builty_no', 'str100', 'NULL'],
      ['freight_amount', 'money', 'NOT NULL DEFAULT 0'],
      ['freight_bearer', 'str20', "NOT NULL DEFAULT 'customer'"],
      ['freight_paid', 'bool', 'NOT NULL DEFAULT 0'],
      ['freight_expense_id', 'ref', 'NULL'],
      ['builty_document_id', 'ref', 'NULL'],
      ['builty_document_name', 'str255', 'NULL'],
      ['notes', 'text', 'NULL'], ['cancel_reason', 'str255', 'NULL'],
      ['created_by', 'ref', 'NULL'], ['closed_by', 'ref', 'NULL'],
    ],
    uniques: [['dist_gatepass_number_unique', 'gatepass_number']],
    indexes: [
      ['idx_dist_gatepass_status_date', 'status, supply_date'],
      ['idx_dist_gatepass_customer', 'customer_id, supply_date'],
    ],
  },
  {
    name: 'distribution_gatepass_items',
    cols: [
      ['gatepass_id', 'ref', 'NOT NULL'],
      ['invoice_id', 'ref', 'NOT NULL'], ['invoice_item_id', 'ref', 'NULL'],
      ['product_id', 'ref', 'NULL'], ['product_name', 'str255', 'NULL'],
      ['batch_number', 'str255', 'NULL'], ['expiry', 'date', 'NULL'],
      ['qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['bonus_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['packed_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['carton_no', 'str50', 'NULL'], ['packed', 'bool', 'NOT NULL DEFAULT 0'],
      ['short_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['short_reason', 'str255', 'NULL'],
      ['delivered_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['returned_good_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['returned_damaged_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['backorder_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['unit_price', 'money', 'NOT NULL DEFAULT 0'],
      ['line_value', 'money', 'NOT NULL DEFAULT 0'],
      ['sale_return_id', 'ref', 'NULL'],
    ],
    indexes: [
      ['idx_dist_gp_items_gatepass', 'gatepass_id'],
      ['idx_dist_gp_items_invoice_item', 'invoice_item_id'],
    ],
    fks: [['gatepass_id', 'distribution_gatepasses', 'CASCADE']],
  },
  {
    name: 'distribution_gatepass_events',
    cols: [
      ['gatepass_id', 'ref', 'NOT NULL'], ['event', 'str40', 'NOT NULL'],
      ['from_status', 'str20', 'NULL'], ['to_status', 'str20', 'NULL'],
      ['amount', 'money', 'NULL'], ['note', 'text', 'NULL'],
      ['user_id', 'ref', 'NULL'],
    ],
    indexes: [['idx_dist_gp_events_gatepass', 'gatepass_id']],
    fks: [['gatepass_id', 'distribution_gatepasses', 'CASCADE']],
  },
  {
    name: 'distribution_backorders',
    cols: [
      ['customer_id', 'ref', 'NOT NULL'], ['gatepass_id', 'ref', 'NULL'],
      ['gatepass_item_id', 'ref', 'NULL'], ['invoice_id', 'ref', 'NULL'],
      ['product_id', 'ref', 'NULL'], ['product_name', 'str255', 'NULL'],
      ['qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['fulfilled_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['status', 'str20', "NOT NULL DEFAULT 'open'"],
      ['reason', 'str255', 'NULL'],
      ['created_by', 'ref', 'NULL'], ['cancelled_by', 'ref', 'NULL'],
      ['cancelled_at', 'datetime', 'NULL'],
    ],
    indexes: [['idx_dist_backorder_customer', 'customer_id, status']],
  },
  {
    name: 'distribution_quarantine_items',
    cols: [
      ['gatepass_id', 'ref', 'NULL'], ['gatepass_item_id', 'ref', 'NULL'],
      ['product_id', 'ref', 'NULL'], ['product_name', 'str255', 'NULL'],
      ['batch_number', 'str255', 'NULL'], ['expiry', 'date', 'NULL'],
      ['qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['reason', 'str255', 'NULL'],
      ['status', 'str24', "NOT NULL DEFAULT 'quarantined'"],
      ['created_by', 'ref', 'NULL'],
    ],
    indexes: [['idx_dist_quarantine_status', 'status']],
  },
  {
    name: 'distribution_scheme_declarations',
    cols: [
      ['scheme_number', 'str40', 'NOT NULL'], ['name', 'str255', 'NOT NULL'],
      ['company_id', 'ref', 'NULL'],
      ['applies_scope', 'str20', "NOT NULL DEFAULT 'product'"],
      ['applies_id', 'ref', 'NULL'],
      ['customer_type', 'str100', 'NULL'], ['customer_id', 'ref', 'NULL'],
      ['kind', 'str20', "NOT NULL DEFAULT 'bonus'"],
      ['buy_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['get_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['percent', 'pct', 'NOT NULL DEFAULT 0'],
      ['rs_off', 'money', 'NOT NULL DEFAULT 0'],
      ['special_rate', 'money', 'NOT NULL DEFAULT 0'],
      ['valid_from', 'date', 'NULL'], ['valid_to', 'date', 'NULL'],
      ['approval_status', 'str20', "NOT NULL DEFAULT 'approved'"],
      ['combinable', 'bool', 'NOT NULL DEFAULT 0'],
      ['rest_end_rule', 'str24', "NOT NULL DEFAULT 'carry_forward'"],
      ['is_active', 'bool', 'NOT NULL DEFAULT 1'],
      ['notes', 'text', 'NULL'],
      ['created_by', 'ref', 'NULL'], ['approved_by', 'ref', 'NULL'],
    ],
    uniques: [['dist_scheme_number_unique', 'scheme_number']],
    indexes: [['idx_dist_scheme_active', 'is_active, approval_status, kind']],
  },
  {
    name: 'distribution_rest_bonus_balances',
    cols: [
      ['customer_id', 'ref', 'NOT NULL'], ['product_id', 'ref', 'NOT NULL'],
      ['scheme_id', 'ref', 'NOT NULL'],
      ['progress_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['owed_units', 'qty', 'NOT NULL DEFAULT 0'],
    ],
    uniques: [['dist_rest_bonus_unique', 'customer_id, product_id, scheme_id']],
    indexes: [['idx_dist_rest_customer', 'customer_id']],
  },
  {
    name: 'distribution_scheme_applications',
    cols: [
      ['invoice_id', 'ref', 'NOT NULL'], ['invoice_item_id', 'ref', 'NULL'],
      ['customer_id', 'ref', 'NULL'], ['product_id', 'ref', 'NULL'],
      ['scheme_id', 'ref', 'NULL'], ['kind', 'str20', 'NOT NULL'],
      ['rate_source', 'str20', "NOT NULL DEFAULT 'default'"],
      ['paid_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['bonus_units', 'qty', 'NOT NULL DEFAULT 0'],
      ['bonus_clawed', 'qty', 'NOT NULL DEFAULT 0'],
      ['discount_amount', 'money', 'NOT NULL DEFAULT 0'],
      ['bonus_value', 'money', 'NOT NULL DEFAULT 0'],
      ['rest_before', 'qty', 'NOT NULL DEFAULT 0'],
      ['rest_after', 'qty', 'NOT NULL DEFAULT 0'],
      ['last_progress', 'qty', 'NOT NULL DEFAULT 0'],
      ['returned_qty', 'qty', 'NOT NULL DEFAULT 0'],
      ['status', 'str24', "NOT NULL DEFAULT 'applied'"],
      ['manual_override', 'bool', 'NOT NULL DEFAULT 0'],
      ['created_by', 'ref', 'NULL'],
    ],
    indexes: [
      ['idx_dist_scheme_app_invoice', 'invoice_id'],
      ['idx_dist_scheme_app_scheme', 'scheme_id, status'],
    ],
  },
  {
    name: 'distribution_scheme_audit',
    cols: [
      ['invoice_id', 'ref', 'NULL'], ['customer_id', 'ref', 'NULL'],
      ['product_id', 'ref', 'NULL'], ['scheme_id', 'ref', 'NULL'],
      ['event', 'str40', 'NOT NULL'], ['detail', 'text', 'NULL'],
      ['user_id', 'ref', 'NULL'],
    ],
    indexes: [['idx_dist_scheme_audit_invoice', 'invoice_id']],
  },
  {
    name: 'distribution_late_discounts',
    cols: [
      ['document_number', 'str40', 'NOT NULL'],
      ['customer_id', 'ref', 'NOT NULL'], ['company_id', 'ref', 'NULL'],
      ['scheme_id', 'ref', 'NULL'],
      ['discount_date', 'date', 'NOT NULL'],
      ['kind', 'str20', "NOT NULL DEFAULT 'percent'"],
      ['percent', 'pct', 'NOT NULL DEFAULT 0'],
      ['amount', 'money', 'NOT NULL DEFAULT 0'],
      ['bonus_units', 'qty', 'NOT NULL DEFAULT 0'],
      ['status', 'str20', "NOT NULL DEFAULT 'draft'"],
      ['payment_id', 'ref', 'NULL'], ['claim_id', 'ref', 'NULL'],
      ['notes', 'text', 'NULL'],
      ['created_by', 'ref', 'NULL'], ['approved_by', 'ref', 'NULL'],
      ['posted_at', 'datetime', 'NULL'],
    ],
    uniques: [['dist_late_discount_number_unique', 'document_number']],
    indexes: [['idx_dist_late_customer', 'customer_id, status']],
  },
  {
    name: 'distribution_late_discount_items',
    cols: [
      ['late_discount_id', 'ref', 'NOT NULL'], ['invoice_id', 'ref', 'NULL'],
      ['product_id', 'ref', 'NULL'],
      ['base_amount', 'money', 'NOT NULL DEFAULT 0'],
      ['amount', 'money', 'NOT NULL DEFAULT 0'],
      ['bonus_units', 'qty', 'NOT NULL DEFAULT 0'],
    ],
    indexes: [['idx_dist_late_items_doc', 'late_discount_id']],
    fks: [['late_discount_id', 'distribution_late_discounts', 'CASCADE']],
  },
];

function colType(kind, driver) {
  const sqlite = driver === 'sqlite';
  if (kind === 'ref') return sqlite ? 'INTEGER' : 'BIGINT UNSIGNED';
  if (kind === 'money') return sqlite ? 'NUMERIC(15,2)' : 'DECIMAL(15,2)';
  if (kind === 'qty') return sqlite ? 'NUMERIC(15,3)' : 'DECIMAL(15,3)';
  if (kind === 'pct') return sqlite ? 'NUMERIC(7,2)' : 'DECIMAL(7,2)';
  if (kind === 'date') return sqlite ? 'TEXT' : 'DATE';
  if (kind === 'datetime') return sqlite ? 'TEXT' : 'DATETIME';
  if (kind === 'int') return sqlite ? 'INTEGER' : 'INT';
  if (kind === 'bool') return 'TINYINT(1)';
  if (kind === 'text') return 'TEXT';
  const m = kind.match(/^str(\d+)$/);
  if (m) return `VARCHAR(${m[1]})`;
  return 'TEXT';
}
function tableDdl(driver = isSqlite ? 'sqlite' : 'mysql') {
  const sqlite = driver === 'sqlite';
  const out = [];
  for (const t of TABLES) {
    const cols = t.cols.map(([name, kind, tail]) =>
      `${name} ${colType(kind, driver)} ${tail}`);
    const extra = [];
    for (const [uname, ucols] of t.uniques || []) {
      extra.push(sqlite
        ? `CONSTRAINT ${uname} UNIQUE (${ucols})`
        : `UNIQUE KEY ${uname} (${ucols})`);
    }
    if (!sqlite) {
      for (const [iname, icols] of t.indexes || []) {
        extra.push(`KEY ${iname} (${icols})`);
      }
    }
    for (const [col, parent, onDelete] of t.fks || []) {
      extra.push(`CONSTRAINT ${t.name}_${col}_fk FOREIGN KEY (${col}) `
        + `REFERENCES ${parent} (id) ON DELETE ${onDelete}`);
    }
    if (sqlite) {
      out.push(`CREATE TABLE IF NOT EXISTS ${t.name} (\n`
        + '        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,\n        '
        + [...cols,
          'created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP',
          'updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP',
          ...extra].join(',\n        ')
        + ')');
      for (const [iname, icols] of t.indexes || []) {
        out.push(`CREATE INDEX IF NOT EXISTS ${iname} ON ${t.name} (${icols})`);
      }
    } else {
      out.push(`CREATE TABLE IF NOT EXISTS ${t.name} (\n`
        + '      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,\n      '
        + [...cols,
          'created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP',
          'updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP',
          ...extra].join(',\n      ')
        + '\n    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
    }
  }
  return out;
}

let schemaReady = null;
function ensureModule3Schema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      await dist.ensureDistributionSchema().catch(() => {});
      await m2.ensureModule2Schema().catch(() => {});
      for (const ddl of tableDdl()) {
        try { await pool.query(ddl); } catch (_) { /* migrator backstop */ }
      }
      try {
        const [existing] = await pool.query('SHOW COLUMNS FROM settings');
        const have = new Set(existing.map((c) => c.Field));
        for (const [col, def] of MODULE3_SETTINGS_COLUMNS) {
          if (!have.has(col)) {
            try { await pool.query(`ALTER TABLE settings ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* backstop */ }
          }
        }
      } catch (_) { /* settings absent on bare DB */ }
      for (const name of MODULE3_PERMISSIONS) {
        try {
          await pool.query("INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')", [name]);
        } catch (_) { /* permissions absent on bare DB */ }
      }
      try {
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
              AND r.name IN ('Admin', 'admin', 'super-admin', 'Manager', 'manager')
              AND p.name IN (${MODULE3_PERMISSIONS.map(() => '?').join(', ')})`,
          MODULE3_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

async function withTx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const out = await fn(conn);
    await conn.commit();
    return out;
  } catch (e) {
    await conn.rollback().catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}
async function requireDistributionMode(conn = pool) {
  return m2.requireDistributionMode(conn);
}
async function existsRow(conn, table, id) {
  if (!id) return true;
  const [rows] = await conn.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [id]);
  return rows.length > 0;
}
function isAdminUser(user) {
  return (user?.roles || []).some((r) => ['Admin', 'admin', 'super-admin'].includes(r.name));
}
function canUser(user, ...names) {
  if (!user) return false;
  if (isAdminUser(user)) return true;
  const set = new Set(user.permissions || []);
  return names.some((x) => set.has(x));
}

// ============================ GATEPASS / SUPPLY ============================
const GATEPASS_STATUSES = ['booked', 'packed', 'issued', 'out', 'delivered', 'partial', 'returned', 'cancelled'];
const GATEPASS_LABELS = {
  booked: 'Booked', packed: 'Packed', issued: 'Gatepass Issued',
  out: 'Out for Delivery', delivered: 'Delivered',
  partial: 'Partial Delivered', returned: 'Returned', cancelled: 'Cancelled',
};
const FREIGHT_BEARERS = ['we', 'customer', 'invoice'];
const FREIGHT_LABELS = {
  we: 'We Pay', customer: 'Customer Pays', invoice: 'Added in Invoice',
};

async function nextGatepassNumber(conn, settings) {
  const prefix = settings.gatepass_number_prefix;
  const [rows] = await conn.query(
    'SELECT gatepass_number FROM distribution_gatepasses WHERE gatepass_number LIKE ?',
    [`${prefix}-%`]);
  let maxSeq = 0;
  for (const r of rows) {
    const m = String(r.gatepass_number).match(/-(\d+)$/);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  const seq = Math.max(maxSeq + 1, settings.gatepass_number_next);
  const year = todayStr().slice(0, 4);
  try {
    await conn.query(
      'UPDATE settings SET distribution_gatepass_number_next = ? WHERE id = 1', [seq + 1]);
  } catch (_) { /* settings row may not exist yet */ }
  return `${prefix}-${year}-${String(seq).padStart(5, '0')}`;
}

async function recordGatepassEvent(conn, gatepassId, event, { from = null, to = null, amount = null, note = null, userId = null } = {}) {
  await conn.query(
    `INSERT INTO distribution_gatepass_events
       (gatepass_id, event, from_status, to_status, amount, note, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [gatepassId, event, from, to, amount, note, userId]);
}

function serializeGatepass(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    customer_id: Number(row.customer_id),
    town_id: row.town_id ? Number(row.town_id) : null,
    zone_id: row.zone_id ? Number(row.zone_id) : null,
    block_id: row.block_id ? Number(row.block_id) : null,
    zone_name: row.zone_name || row.route_zone_name || null,
    block_name: row.block_name || row.route_block_name || null,
    area_id: row.area_id ? Number(row.area_id) : null,
    salesman_id: row.salesman_id ? Number(row.salesman_id) : null,
    supply_date: dateOnly(row.supply_date),
    status_label: GATEPASS_LABELS[row.status] || row.status,
    cartons: Number(row.cartons || 0),
    goods_value: r2(row.goods_value),
    to_collect: r2(row.to_collect),
    collected_amount: r2(row.collected_amount),
    advance_amount: r2(row.advance_amount),
    short_amount: r2(row.short_amount),
    freight_amount: r2(row.freight_amount),
    freight_bearer_label: FREIGHT_LABELS[row.freight_bearer] || row.freight_bearer,
    freight_paid: Number(row.freight_paid || 0) === 1,
    freight_expense_id: row.freight_expense_id ? Number(row.freight_expense_id) : null,
    builty_document_id: row.builty_document_id ? Number(row.builty_document_id) : null,
  };
}

async function gatepassRow(conn, id, { lock = false } = {}) {
  const [rows] = await conn.query(
    `SELECT g.*, c.name AS customer_name, c.phone AS customer_phone,
            c.drug_licence_no AS customer_licence_no, c.tax_number AS customer_ntn,
            c.distribution_customer_type AS customer_type,
            t.name AS town_name, a.name AS area_name, s.name AS salesman_name,
            z.name AS route_zone_name, b.name AS route_block_name
       FROM distribution_gatepasses g
       JOIN customers c ON c.id = g.customer_id
       LEFT JOIN distribution_towns t ON t.id = g.town_id
       LEFT JOIN distribution_zones z ON z.id = COALESCE(g.zone_id, t.zone_id)
       LEFT JOIN distribution_blocks b ON b.id = COALESCE(g.block_id, t.block_id)
       LEFT JOIN distribution_areas a ON a.id = g.area_id
       LEFT JOIN distribution_salesmen s ON s.id = g.salesman_id
      WHERE g.id = ? LIMIT 1${lock && !isSqlite ? ' FOR UPDATE' : ''}`, [id]);
  return rows[0] || null;
}

async function gatepassDetail(conn, id) {
  const row = await gatepassRow(conn, id);
  if (!row) return null;
  const [items] = await conn.query(
    `SELECT gi.*, si.posted_number AS invoice_number
       FROM distribution_gatepass_items gi
       LEFT JOIN sale_invoices si ON si.id = gi.invoice_id
      WHERE gi.gatepass_id = ? ORDER BY gi.id`, [id]);
  const [events] = await conn.query(
    'SELECT * FROM distribution_gatepass_events WHERE gatepass_id = ? ORDER BY id', [id]);
  const [backorders] = await conn.query(
    'SELECT * FROM distribution_backorders WHERE gatepass_id = ? ORDER BY id', [id]);
  const invoiceIds = [...new Set(items.map((i) => Number(i.invoice_id)))];
  let invoices = [];
  if (invoiceIds.length) {
    const [invRows] = await conn.query(
      `SELECT id, posted_number, date, total, total_receive, status
         FROM sale_invoices WHERE id IN (${invoiceIds.map(() => '?').join(',')})`,
      invoiceIds);
    invoices = invRows.map((inv) => ({
      id: Number(inv.id), posted_number: inv.posted_number,
      date: dateOnly(inv.date), total: r2(inv.total),
      total_receive: r2(inv.total_receive),
      due: r2(Math.max(n(inv.total) - n(inv.total_receive), 0)),
      status: inv.status,
    }));
  }
  const settings = await loadModule3Settings(conn);
  return {
    ...serializeGatepass(row),
    items: items.map((i) => ({
      ...i, id: Number(i.id), gatepass_id: Number(i.gatepass_id),
      invoice_id: Number(i.invoice_id),
      invoice_item_id: i.invoice_item_id ? Number(i.invoice_item_id) : null,
      product_id: i.product_id ? Number(i.product_id) : null,
      qty: r3(i.qty), bonus_qty: r3(i.bonus_qty), packed_qty: r3(i.packed_qty),
      packed: Number(i.packed || 0) === 1,
      short_qty: r3(i.short_qty), delivered_qty: r3(i.delivered_qty),
      returned_good_qty: r3(i.returned_good_qty),
      returned_damaged_qty: r3(i.returned_damaged_qty),
      backorder_qty: r3(i.backorder_qty),
      unit_price: r2(i.unit_price), line_value: r2(i.line_value),
      expiry: dateOnly(i.expiry),
    })),
    invoices, events, backorders,
    print_copies: {
      a4: settings.gatepass_print_a4_copies,
      thermal: settings.gatepass_print_thermal_copies,
    },
    totals: {
      cartons: Number(row.cartons || 0),
      goods_value: r2(row.goods_value),
      to_collect: r2(row.to_collect),
      collected: r2(row.collected_amount),
      advance: r2(row.advance_amount),
      short: r2(row.short_amount),
      items: items.length,
      units: r3(items.reduce((s, i) => s + n(i.qty), 0)),
      packed_units: r3(items.reduce((s, i) => s + n(i.packed_qty), 0)),
    },
  };
}

// Invoices that can still go on a gatepass for a customer, with the
// quantity not yet assigned to a live gatepass per line.
async function gatepassCandidates(conn, customerId) {
  const [invoices] = await conn.query(
    `SELECT si.*, c.name AS customer_name FROM sale_invoices si
       JOIN customers c ON c.id = si.customer_id
      WHERE si.customer_id = ? AND si.sale_type = 'wholesale'
        AND (si.status IS NULL OR si.status != 'reversed')
      ORDER BY si.date ASC, si.id ASC LIMIT 200`, [customerId]);
  const out = [];
  for (const inv of invoices) {
    const [items] = await conn.query(
      `SELECT sii.*, p.name AS product_name FROM sale_invoice_items sii
         LEFT JOIN products p ON p.id = sii.product_id
        WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [inv.id]);
    const lines = [];
    let remainingUnits = 0;
    for (const it of items) {
      const totalUnits = r3(n(it.quantity) + Math.max(0, n(it.bonus)));
      const [[assigned]] = await conn.query(
        `SELECT COALESCE(SUM(gi.qty), 0) AS q FROM distribution_gatepass_items gi
           JOIN distribution_gatepasses g ON g.id = gi.gatepass_id
          WHERE gi.invoice_item_id = ? AND g.status != 'cancelled'`, [it.id]);
      const remaining = r3(Math.max(totalUnits - n(assigned.q), 0));
      remainingUnits += remaining;
      lines.push({
        invoice_item_id: Number(it.id), product_id: Number(it.product_id),
        product_name: it.product_name, batch_number: it.batch_number,
        expiry: dateOnly(it.expiry), quantity: r3(it.quantity),
        bonus: r3(it.bonus), total_units: totalUnits,
        assigned_qty: r3(assigned.q), remaining_qty: remaining,
        price: r2(it.price), sub_total: r2(it.sub_total),
      });
    }
    if (remainingUnits > 0) {
      out.push({
        invoice_id: Number(inv.id), posted_number: inv.posted_number,
        date: dateOnly(inv.date), total: r2(inv.total),
        due: r2(Math.max(n(inv.total) - n(inv.total_receive), 0)),
        lines,
      });
    }
  }
  return out;
}

async function createGatepass(conn, body, user) {
  const settings = await loadModule3Settings(conn);
  if (!settings.gatepass_enabled) {
    vfail('gatepass', 'Supply / Gatepass is turned off in Settings > Distribution.');
  }
  const customerId = cleanId(body.customer_id);
  if (!customerId || Number.isNaN(customerId)) vfail('customer_id', 'Choose the customer for this supply.');
  const [custRows] = await conn.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [customerId]);
  if (!custRows.length) vfail('customer_id', 'The selected customer does not exist.');
  const customer = custRows[0];

  // Accept invoices: [{invoice_id, items:[{invoice_item_id, qty}]}] or
  // plain invoice_ids (all remaining quantity).
  let invoiceSpecs = [];
  if (Array.isArray(body.invoices) && body.invoices.length) {
    invoiceSpecs = body.invoices.map((s) => ({
      invoice_id: cleanId(s.invoice_id ?? s.id),
      items: Array.isArray(s.items) ? s.items : null,
    }));
  } else if (Array.isArray(body.invoice_ids) && body.invoice_ids.length) {
    invoiceSpecs = body.invoice_ids.map((id) => ({ invoice_id: cleanId(id), items: null }));
  }
  if (!invoiceSpecs.length || invoiceSpecs.some((s) => !s.invoice_id || Number.isNaN(s.invoice_id))) {
    vfail('invoices', 'Pick at least one distribution invoice for this gatepass.');
  }

  const lines = [];
  let goodsValue = 0;
  let toCollect = 0;
  const seenInvoices = new Set();
  for (const spec of invoiceSpecs) {
    if (seenInvoices.has(spec.invoice_id)) continue;
    seenInvoices.add(spec.invoice_id);
    const [invRows] = await conn.query('SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [spec.invoice_id]);
    const inv = invRows[0];
    if (!inv) vfail('invoices', `Invoice #${spec.invoice_id} does not exist.`);
    if (Number(inv.customer_id) !== customerId) {
      vfail('invoices', `Invoice ${inv.posted_number} belongs to another customer. One gatepass is one customer, one trip.`);
    }
    if (inv.sale_type !== 'wholesale') {
      vfail('invoices', `Invoice ${inv.posted_number} is not a distribution invoice.`);
    }
    if ((inv.status || 'posted') === 'reversed') {
      vfail('invoices', `Invoice ${inv.posted_number} is reversed and cannot go on a gatepass.`);
    }
    const [items] = await conn.query(
      `SELECT sii.*, p.name AS product_name FROM sale_invoice_items sii
         LEFT JOIN products p ON p.id = sii.product_id
        WHERE sii.sale_invoice_id = ? ORDER BY sii.id`, [inv.id]);
    const wanted = new Map();
    if (spec.items) {
      for (const w of spec.items) {
        wanted.set(Number(w.invoice_item_id ?? w.id), r3(w.qty ?? w.quantity));
      }
    }
    let invoiceLineValue = 0;
    for (const it of items) {
      const totalUnits = r3(n(it.quantity) + Math.max(0, n(it.bonus)));
      const [[assigned]] = await conn.query(
        `SELECT COALESCE(SUM(gi.qty), 0) AS q FROM distribution_gatepass_items gi
           JOIN distribution_gatepasses g ON g.id = gi.gatepass_id
          WHERE gi.invoice_item_id = ? AND g.status != 'cancelled'`, [it.id]);
      const remaining = r3(Math.max(totalUnits - n(assigned.q), 0));
      const qty = spec.items
        ? (wanted.has(Number(it.id)) ? wanted.get(Number(it.id)) : 0)
        : remaining;
      if (!(qty > 0)) continue;
      if (qty > remaining + 0.0005) {
        vfail('invoices',
          `${it.product_name || 'Item'} on ${inv.posted_number}: only ${remaining} unit(s) left to send, ${qty} asked. Gatepass quantities across trips must add up to the invoice.`);
      }
      const bonusShare = totalUnits > 0
        ? r3(Math.min(qty, Math.max(0, qty - n(it.quantity)) + (n(it.bonus) * qty / totalUnits) * 0))
        : 0;
      const lineValue = totalUnits > 0 ? r2(n(it.sub_total) * qty / totalUnits) : 0;
      invoiceLineValue = r2(invoiceLineValue + lineValue);
      lines.push({
        invoice_id: Number(inv.id), invoice_item_id: Number(it.id),
        product_id: Number(it.product_id), product_name: it.product_name,
        batch_number: it.batch_number, expiry: dateOnly(it.expiry),
        qty, bonus_qty: bonusShare, unit_price: r2(it.price), line_value: lineValue,
      });
    }
    if (!(invoiceLineValue > 0) && !lines.some((l) => l.invoice_id === Number(inv.id))) {
      vfail('invoices', `Invoice ${inv.posted_number} has nothing left to send (already on a gatepass).`);
    }
    goodsValue = r2(goodsValue + invoiceLineValue);
    const due = r2(Math.max(n(inv.total) - n(inv.total_receive), 0));
    const share = n(inv.total) > 0 ? Math.min(1, invoiceLineValue / n(inv.total)) : 1;
    toCollect = r2(toCollect + due * share);
  }
  if (!lines.length) vfail('invoices', 'Nothing to send on this gatepass.');

  const supplyDate = cleanDate(body.supply_date ?? body.date);
  if (!supplyDate) vfail('supply_date', 'Supply date is not a valid date.');
  const townId = cleanId(body.town_id ?? customer.town_id);
  const areaId = cleanId(body.area_id ?? customer.area_id);
  const salesmanId = cleanId(body.salesman_id ?? body.supply_man_id ?? customer.distribution_salesman_id);
  for (const [field, table, val] of [
    ['town_id', 'distribution_towns', townId],
    ['area_id', 'distribution_areas', areaId],
    ['salesman_id', 'distribution_salesmen', salesmanId],
  ]) {
    if (Number.isNaN(val)) vfail(field, `The ${field} is invalid.`);
    if (val && !(await existsRow(conn, table, val))) vfail(field, `The selected ${field} does not exist.`);
  }
  // Block & Zone snapshot from the town (explicit override allowed,
  // hierarchy validated; unassigned stays null, never blocks).
  const routeSvc = require('./distributionRoutes');
  let townRoute = null;
  if (townId) {
    const [trows] = await conn.query(
      'SELECT zone_id, block_id FROM distribution_towns WHERE id = ? LIMIT 1', [townId]);
    townRoute = trows[0] || null;
  }
  const effRoute = await routeSvc.validateTownRoute(conn, {
    zoneId: body.zone_id !== undefined ? body.zone_id : townRoute?.zone_id,
    blockId: body.block_id !== undefined ? body.block_id : townRoute?.block_id,
  }).catch((e) => { throw e; });
  let zoneName = null; let blockName = null;
  if (effRoute.zone_id) {
    const [zr] = await conn.query('SELECT name FROM distribution_zones WHERE id = ? LIMIT 1', [effRoute.zone_id]);
    zoneName = zr[0]?.name || null;
  }
  if (effRoute.block_id) {
    const [br] = await conn.query('SELECT name FROM distribution_blocks WHERE id = ? LIMIT 1', [effRoute.block_id]);
    blockName = br[0]?.name || null;
  }
  const freight = normalizeFreight(body, {});
  const number = await nextGatepassNumber(conn, settings);
  const [ins] = await conn.query(
    `INSERT INTO distribution_gatepasses
       (gatepass_number, customer_id, town_id, area_id, salesman_id,
        zone_id, block_id, zone_name, block_name, vehicle_no,
        driver_name, status, supply_date, cartons, goods_value, to_collect,
        transporter, builty_no, freight_amount, freight_bearer, freight_paid,
        builty_document_id, builty_document_name, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'booked', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [number, customerId, townId, areaId, salesmanId,
      effRoute.zone_id, effRoute.block_id, zoneName, blockName,
      cleanStr(body.vehicle_no, 50), cleanStr(body.driver_name),
      supplyDate, Math.max(0, Math.trunc(n(body.cartons)) || 0),
      goodsValue, toCollect,
      freight.transporter, freight.builty_no, freight.freight_amount,
      freight.freight_bearer, freight.freight_paid ? 1 : 0,
      freight.builty_document_id, freight.builty_document_name,
      cleanStr(body.notes, 2000), user ? user.id : null]);
  const gatepassId = ins.insertId;
  for (const l of lines) {
    await conn.query(
      `INSERT INTO distribution_gatepass_items
         (gatepass_id, invoice_id, invoice_item_id, product_id, product_name,
          batch_number, expiry, qty, bonus_qty, unit_price, line_value)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [gatepassId, l.invoice_id, l.invoice_item_id, l.product_id, l.product_name,
        l.batch_number, l.expiry, l.qty, l.bonus_qty, l.unit_price, l.line_value]);
  }
  await recordGatepassEvent(conn, gatepassId, 'booked', {
    to: 'booked', amount: goodsValue,
    note: `Booked from ${seenInvoices.size} invoice(s). Stock already deducted on invoice; gatepass never deducts again.`,
    userId: user ? user.id : null,
  });
  await postFreightIfNeeded(conn, gatepassId, user);
  return gatepassDetail(conn, gatepassId);
}

function normalizeFreight(body, existing) {
  const bearer = String(body.freight_bearer ?? existing.freight_bearer ?? 'customer').toLowerCase();
  if (!FREIGHT_BEARERS.includes(bearer)) {
    vfail('freight_bearer', 'Freight paid by must be We Pay, Customer Pays or Added in Invoice.');
  }
  const amount = body.freight_amount !== undefined
    ? r2(body.freight_amount) : r2(existing.freight_amount);
  if (amount < 0) vfail('freight_amount', 'Freight amount cannot be negative.');
  return {
    transporter: body.transporter !== undefined ? cleanStr(body.transporter) : (existing.transporter ?? null),
    builty_no: body.builty_no !== undefined ? cleanStr(body.builty_no, 100) : (existing.builty_no ?? null),
    freight_amount: amount,
    freight_bearer: bearer,
    freight_paid: body.freight_paid !== undefined
      ? (body.freight_paid === true || body.freight_paid === 1 || body.freight_paid === '1')
      : Number(existing.freight_paid || 0) === 1,
    builty_document_id: body.builty_document_id !== undefined
      ? cleanId(body.builty_document_id) : (existing.builty_document_id ?? null),
    builty_document_name: body.builty_document_name !== undefined
      ? cleanStr(body.builty_document_name) : (existing.builty_document_name ?? null),
  };
}

// We Pay + paid posts ONE transport expense and moves cash once.
// Unpaid = payable note. Customer Pays / Added in Invoice move nothing.
async function postFreightIfNeeded(conn, gatepassId, user) {
  const row = await gatepassRow(conn, gatepassId);
  if (!row) return null;
  if (row.freight_bearer !== 'we' || Number(row.freight_paid || 0) !== 1
    || !(n(row.freight_amount) > 0) || row.freight_expense_id) return null;
  let [[category]] = await conn.query(
    "SELECT * FROM expense_categories WHERE LOWER(name) LIKE '%transport%' OR LOWER(name) LIKE '%freight%' ORDER BY id LIMIT 1");
  if (!category) {
    const [insCat] = await conn.query(
      "INSERT INTO expense_categories (name, code, description, is_active) VALUES ('Transport / Freight', 'TRANS', 'Gatepass freight paid by shop', 1)");
    [[category]] = await conn.query('SELECT * FROM expense_categories WHERE id = ?', [insCat.insertId]);
  }
  const account = await resolveAccount(conn, null, 'cash');
  const dateStr = todayStr();
  const prefix = `EXP-${dateStr.replace(/-/g, '')}-`;
  const [expRows] = await conn.query(
    'SELECT expense_number FROM expenses WHERE expense_number LIKE ? ORDER BY id DESC LIMIT 1',
    [`${prefix}%`]);
  let seq = 1;
  if (expRows.length) seq = (parseInt(String(expRows[0].expense_number).slice(prefix.length), 10) || 0) + 1;
  const expenseNumber = prefix + String(seq).padStart(4, '0');
  const [ins] = await conn.query(
    `INSERT INTO expenses (expense_number, expense_category_id, account_id, user_id,
       amount, date, payment_method, reference_number, payee, description, is_recurring)
     VALUES (?, ?, ?, ?, ?, ?, 'cash', ?, ?, ?, 0)`,
    [expenseNumber, category.id, account.id, user ? user.id : null,
      r2(row.freight_amount), dateStr, row.builty_no || row.gatepass_number,
      row.transporter, `Freight (We Pay) — Gatepass ${row.gatepass_number}`]);
  await withdraw(conn, account, r2(row.freight_amount), 'App\\Models\\Expense', ins.insertId,
    `Expense: ${category.name} - ${expenseNumber} (${row.transporter || 'freight'})`,
    user ? user.id : null, { allowNegative: account.type === 'cash' });
  await conn.query(
    'UPDATE distribution_gatepasses SET freight_expense_id = ? WHERE id = ?',
    [ins.insertId, gatepassId]);
  await recordGatepassEvent(conn, gatepassId, 'freight_paid', {
    amount: r2(row.freight_amount),
    note: `Freight We Pay posted as transport expense ${expenseNumber}.`,
    userId: user ? user.id : null,
  });
  return ins.insertId;
}

async function reverseFreightExpense(conn, row, user) {
  if (!row.freight_expense_id) return;
  const [[expense]] = await conn.query(
    'SELECT * FROM expenses WHERE id = ? LIMIT 1', [row.freight_expense_id]);
  if (expense && !expense.deleted_at) {
    const [[account]] = await conn.query(
      'SELECT * FROM accounts WHERE id = ? LIMIT 1', [expense.account_id]);
    if (account) {
      await deposit(conn, account, r2(expense.amount), 'gatepass_freight_reversal',
        row.id, `Freight reversal — Gatepass ${row.gatepass_number} cancelled`,
        user ? user.id : null);
    }
    await conn.query(
      'UPDATE expenses SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?', [expense.id])
      .catch(async () => {
        await conn.query('DELETE FROM expenses WHERE id = ?', [expense.id]);
      });
  }
  await conn.query(
    'UPDATE distribution_gatepasses SET freight_expense_id = NULL WHERE id = ?', [row.id]);
}

async function updateGatepassFreight(conn, id, body, user) {
  const row = await gatepassRow(conn, id, { lock: true });
  if (!row) fail(404, 'Gatepass not found');
  if (['delivered', 'partial', 'returned', 'cancelled'].includes(row.status)) {
    vfail('status', `Gatepass is ${GATEPASS_LABELS[row.status]}; freight can no longer change.`);
  }
  const freight = normalizeFreight(body, row);
  if (row.freight_expense_id
    && (freight.freight_bearer !== 'we' || !freight.freight_paid
      || freight.freight_amount !== r2(row.freight_amount))) {
    vfail('freight', 'Freight expense is already posted. Cancel the gatepass (before Out) to reverse it; do not edit posted freight silently.');
  }
  if (freight.builty_document_id
    && !(await existsRow(conn, 'phone_upload_inbox', freight.builty_document_id).catch(() => false))) {
    vfail('builty_document_id', 'The linked builty document was not found in Phone Upload.');
  }
  await conn.query(
    `UPDATE distribution_gatepasses SET transporter = ?, builty_no = ?,
       freight_amount = ?, freight_bearer = ?, freight_paid = ?,
       builty_document_id = ?, builty_document_name = ?,
       vehicle_no = ?, driver_name = ?, cartons = ?
     WHERE id = ?`,
    [freight.transporter, freight.builty_no, freight.freight_amount,
      freight.freight_bearer, freight.freight_paid ? 1 : 0,
      freight.builty_document_id, freight.builty_document_name,
      body.vehicle_no !== undefined ? cleanStr(body.vehicle_no, 50) : row.vehicle_no,
      body.driver_name !== undefined ? cleanStr(body.driver_name) : row.driver_name,
      body.cartons !== undefined ? Math.max(0, Math.trunc(n(body.cartons)) || 0) : row.cartons,
      id]);
  await postFreightIfNeeded(conn, id, user);
  await recordGatepassEvent(conn, id, 'freight_updated', {
    amount: freight.freight_amount,
    note: `Freight ${FREIGHT_LABELS[freight.freight_bearer]} Rs ${freight.freight_amount.toFixed(2)}${freight.freight_paid ? ' (paid)' : ' (not paid)'}.`,
    userId: user ? user.id : null,
  });
  return gatepassDetail(conn, id);
}

async function upsertBackorder(conn, { customerId, gatepassId, item, qty, reason, user }) {
  const [existing] = await conn.query(
    `SELECT * FROM distribution_backorders
      WHERE gatepass_item_id = ? AND status = 'open' ORDER BY id LIMIT 1`, [item.id]);
  if (qty > 0) {
    if (existing.length) {
      await conn.query('UPDATE distribution_backorders SET qty = ?, reason = ? WHERE id = ?',
        [r3(qty), reason, existing[0].id]);
      return existing[0].id;
    }
    const [ins] = await conn.query(
      `INSERT INTO distribution_backorders
         (customer_id, gatepass_id, gatepass_item_id, invoice_id, product_id,
          product_name, qty, status, reason, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      [customerId, gatepassId, item.id, item.invoice_id, item.product_id,
        item.product_name, r3(qty), reason, user ? user.id : null]);
    return ins.insertId;
  }
  if (existing.length) {
    await conn.query(
      "UPDATE distribution_backorders SET status = 'cancelled', cancelled_at = CURRENT_TIMESTAMP WHERE id = ?",
      [existing[0].id]);
  }
  return null;
}

async function packGatepass(conn, id, body, user) {
  const row = await gatepassRow(conn, id, { lock: true });
  if (!row) fail(404, 'Gatepass not found');
  if (!['booked', 'packed'].includes(row.status)) {
    vfail('status', `Gatepass is ${GATEPASS_LABELS[row.status]}; packing is only before Issue.`);
  }
  const [items] = await conn.query(
    'SELECT * FROM distribution_gatepass_items WHERE gatepass_id = ? ORDER BY id', [id]);
  const byId = new Map(items.map((i) => [Number(i.id), i]));
  const specs = Array.isArray(body.items) && body.items.length
    ? body.items
    : items.map((i) => ({ id: i.id, packed_qty: i.qty, carton_no: body.carton_no || '1' }));
  for (const spec of specs) {
    const item = byId.get(Number(spec.id ?? spec.gatepass_item_id));
    if (!item) vfail('items', 'A packing line does not belong to this gatepass.');
    if (spec.batch_number !== undefined && cleanStr(spec.batch_number)
      && String(spec.batch_number).trim() !== String(item.batch_number || '').trim()) {
      vfail('items',
        `${item.product_name}: packed batch ${spec.batch_number} does not match invoice batch ${item.batch_number || '(none)'}. Pack the same batch that was billed.`);
    }
    const packedQty = spec.packed_qty !== undefined ? r3(spec.packed_qty) : r3(item.qty);
    if (packedQty < 0 || packedQty > n(item.qty) + 0.0005) {
      vfail('items', `${item.product_name}: packed quantity must be between 0 and ${r3(item.qty)}.`);
    }
    const shortQty = r3(Math.max(n(item.qty) - packedQty, 0));
    const reason = cleanStr(spec.short_reason ?? spec.reason);
    if (shortQty > 0 && !reason) {
      vfail('items', `${item.product_name} is short ${shortQty}. Write the reason (stock shortage / damaged) — it becomes a backorder.`);
    }
    await conn.query(
      `UPDATE distribution_gatepass_items
          SET packed_qty = ?, carton_no = ?, packed = ?, short_qty = ?,
              short_reason = ?, backorder_qty = ?
        WHERE id = ?`,
      [packedQty, cleanStr(spec.carton_no, 50) ?? item.carton_no,
        packedQty > 0 || shortQty > 0 ? 1 : 0, shortQty, reason,
        shortQty, item.id]);
    await upsertBackorder(conn, {
      customerId: row.customer_id, gatepassId: id, item,
      qty: shortQty, reason, user,
    });
  }
  const [fresh] = await conn.query(
    'SELECT * FROM distribution_gatepass_items WHERE gatepass_id = ?', [id]);
  const allAccounted = fresh.every((i) => n(i.packed_qty) + n(i.short_qty) >= n(i.qty) - 0.0005);
  const cartons = body.cartons !== undefined
    ? Math.max(0, Math.trunc(n(body.cartons)) || 0)
    : new Set(fresh.map((i) => i.carton_no).filter(Boolean)).size || Number(row.cartons || 0);
  const toStatus = allAccounted ? 'packed' : row.status;
  await conn.query(
    `UPDATE distribution_gatepasses SET status = ?, cartons = ?,
       packed_at = ${allAccounted ? 'CURRENT_TIMESTAMP' : 'packed_at'} WHERE id = ?`,
    [toStatus, cartons, id]);
  await recordGatepassEvent(conn, id, 'packed', {
    from: row.status, to: toStatus,
    note: allAccounted
      ? `Packed in ${cartons} carton(s). Short lines are backorders; invoice unchanged.`
      : 'Packing saved (not every line accounted yet).',
    userId: user ? user.id : null,
  });
  return gatepassDetail(conn, id);
}

function issueWarnings(row, settings) {
  const warnings = [];
  if (!(Number(row.cartons || 0) > 0)) warnings.push('Carton count is not written.');
  if (!row.transporter || !row.builty_no) {
    warnings.push('Transporter / builty number is not written.');
  }
  return warnings;
}

async function issueGatepass(conn, id, body, user) {
  const settings = await loadModule3Settings(conn);
  let row = await gatepassRow(conn, id, { lock: true });
  if (!row) fail(404, 'Gatepass not found');
  if (row.status !== 'packed') {
    vfail('status', `Gatepass is ${GATEPASS_LABELS[row.status]}; pack it first, then Issue.`);
  }
  if (body && (body.transporter !== undefined || body.builty_no !== undefined
    || body.freight_amount !== undefined || body.freight_bearer !== undefined
    || body.freight_paid !== undefined || body.cartons !== undefined
    || body.vehicle_no !== undefined)) {
    await updateGatepassFreight(conn, id, body, user);
    row = await gatepassRow(conn, id, { lock: true });
  }
  const warnings = [];
  if (settings.gatepass_cartons_mode !== 'off' && !(Number(row.cartons || 0) > 0)) {
    if (settings.gatepass_cartons_mode === 'enforce') {
      vfail('cartons', 'Write the carton count before issuing (Settings: cartons Enforce).');
    }
    warnings.push('Carton count is not written.');
  }
  if (settings.gatepass_freight_mode !== 'off' && (!row.transporter || !row.builty_no)) {
    if (settings.gatepass_freight_mode === 'enforce') {
      vfail('builty_no', 'Write transporter and builty number before issuing (Settings: freight Enforce).');
    }
    warnings.push('Transporter / builty number is not written.');
  }
  await conn.query(
    "UPDATE distribution_gatepasses SET status = 'issued', issued_at = CURRENT_TIMESTAMP WHERE id = ?",
    [id]);
  await recordGatepassEvent(conn, id, 'issued', {
    from: 'packed', to: 'issued',
    note: `Challan issued. Print A4 x${settings.gatepass_print_a4_copies} + Thermal x${settings.gatepass_print_thermal_copies}.`,
    userId: user ? user.id : null,
  });
  const detail = await gatepassDetail(conn, id);
  detail.warnings = warnings;
  return detail;
}

async function outGatepass(conn, id, body, user) {
  const row = await gatepassRow(conn, id, { lock: true });
  if (!row) fail(404, 'Gatepass not found');
  if (row.status !== 'issued') {
    vfail('status', `Gatepass is ${GATEPASS_LABELS[row.status]}; Issue it first, then mark Out for Delivery.`);
  }
  await conn.query(
    `UPDATE distribution_gatepasses SET status = 'out', out_at = CURRENT_TIMESTAMP,
       vehicle_no = ?, driver_name = ? WHERE id = ?`,
    [body.vehicle_no !== undefined ? cleanStr(body.vehicle_no, 50) : row.vehicle_no,
      body.driver_name !== undefined ? cleanStr(body.driver_name) : row.driver_name, id]);
  await recordGatepassEvent(conn, id, 'out', {
    from: 'issued', to: 'out', note: 'Vehicle left. Cancel is blocked from here; close with returns if goods come back.',
    userId: user ? user.id : null,
  });
  return gatepassDetail(conn, id);
}

async function cancelGatepass(conn, id, body, user) {
  const row = await gatepassRow(conn, id, { lock: true });
  if (!row) fail(404, 'Gatepass not found');
  if (!['booked', 'packed', 'issued'].includes(row.status)) {
    vfail('status',
      `Gatepass is ${GATEPASS_LABELS[row.status]}. After Out for Delivery it cannot be cancelled — close it with returns instead.`);
  }
  await reverseFreightExpense(conn, row, user);
  await conn.query(
    `UPDATE distribution_backorders SET status = 'cancelled',
       cancelled_by = ?, cancelled_at = CURRENT_TIMESTAMP
     WHERE gatepass_id = ? AND status = 'open'`,
    [user ? user.id : null, id]);
  await conn.query(
    `UPDATE distribution_gatepasses SET status = 'cancelled',
       cancelled_at = CURRENT_TIMESTAMP, cancel_reason = ? WHERE id = ?`,
    [cleanStr(body.reason ?? body.cancel_reason), id]);
  await recordGatepassEvent(conn, id, 'cancelled', {
    from: row.status, to: 'cancelled',
    note: cleanStr(body.reason ?? body.cancel_reason) || 'Cancelled before Out. Invoices are free for a new gatepass; no stock moved.',
    userId: user ? user.id : null,
  });
  return gatepassDetail(conn, id);
}

// Restock one product/batch (returns.js applyStockDeltaSmart precedent).
async function applyStockDelta(conn, productId, batchNo, expiry, deltaUnits) {
  const batch = String(batchNo || '').trim();
  if (batch) {
    const [rows] = await conn.query(
      'SELECT * FROM batches WHERE product_id = ? AND batch_number = ? ORDER BY id LIMIT 1',
      [productId, batch]);
    if (rows.length) {
      await conn.query('UPDATE batches SET quantity = quantity + ? WHERE id = ?',
        [deltaUnits, rows[0].id]);
    }
  }
  await conn.query('UPDATE products SET quantity = COALESCE(quantity, 0) + ? WHERE id = ?',
    [deltaUnits, productId]);
}

// Auto sale-return for goods that came back on a gatepass. Good goods
// restock the same batch; damaged goods are credited but quarantined
// (never saleable). Credit allocates to the source invoice first.
async function createGatepassSaleReturn(conn, { invoice, lines, gatepass, user }) {
  const total = r2(lines.reduce((s, l) => s + l.value, 0));
  const dateStr = todayStr();
  const [numRows] = await conn.query(
    "SELECT posted_number FROM sale_returns WHERE posted_number LIKE 'SLRET-%' ORDER BY id DESC LIMIT 1");
  let seq = 1;
  if (numRows.length) {
    const m = String(numRows[0].posted_number).match(/SLRET-(\d+)/);
    if (m) seq = Number(m[1]) + 1;
  }
  let posted = `SLRET-${String(seq).padStart(6, '0')}`;
  const [dup] = await conn.query('SELECT id FROM sale_returns WHERE posted_number = ? LIMIT 1', [posted]);
  if (dup.length) posted = `SLRET-${String(seq + 1).padStart(6, '0')}`;
  const [ins] = await conn.query(
    `INSERT INTO sale_returns (user_id, customer_id, sale_invoice_id, posted_number, date,
       gross_total, discount_percentage, discount_amount, tax_percentage, tax_amount,
       total, remarks, settlement_mode, payment_method, credited_amount)
     VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, 'invoice_offset', 'cash', ?)`,
    [user ? user.id : null, invoice.customer_id, invoice.id, posted, dateStr,
      total, total,
      `Gatepass ${gatepass.gatepass_number} — goods returned on delivery`,
      total]);
  const returnId = ins.insertId;
  for (const l of lines) {
    const returnQty = r3(l.good_qty + l.damaged_qty);
    await conn.query(
      `INSERT INTO sale_return_items (sale_return_id, product_id, batch_number, expiry,
         unit_sale_quantity, unit_return_quantity, unit_sale_price,
         item_discount_percentage, sub_total, cost_price_snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [returnId, l.product_id, l.batch_number, l.expiry,
        l.invoice_qty || 0, returnQty,
        returnQty > 0 ? r2(l.value / returnQty) : 0, l.value,
        l.cost_price_snapshot ?? null]);
    if (l.good_qty > 0) {
      await applyStockDelta(conn, l.product_id, l.batch_number, l.expiry, l.good_qty);
    }
    if (l.damaged_qty > 0) {
      await conn.query(
        `INSERT INTO distribution_quarantine_items
           (gatepass_id, gatepass_item_id, product_id, product_name, batch_number,
            expiry, qty, reason, status, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'Damaged on delivery — never saleable', 'quarantined', ?)`,
        [gatepass.id, l.gatepass_item_id, l.product_id, l.product_name,
          l.batch_number, l.expiry, l.damaged_qty, user ? user.id : null]);
    }
    if (l.gatepass_item_id) {
      await conn.query(
        'UPDATE distribution_gatepass_items SET sale_return_id = ? WHERE id = ?',
        [returnId, l.gatepass_item_id]);
    }
  }
  if (total > 0) {
    // Credit-note payment allocated to the source invoice (invoice_offset
    // precedent in returns.js), remainder stays unapplied credit.
    const paymentNumber = `CN-${posted}`;
    const [payIns] = await conn.query(
      `INSERT INTO payments (payment_number, party_type, party_id, payment_date, amount,
         allocated_amount, unapplied_amount, payment_method, reference, status, notes,
         idempotency_key, created_by_id)
       VALUES (?, 'customer', ?, ?, ?, 0, ?, 'credit_note', ?, 'posted', ?, ?, ?)`,
      [paymentNumber, invoice.customer_id, dateStr, total, total, posted,
        `Credit Note from Sale Return #${posted} (Gatepass ${gatepass.gatepass_number})`,
        `sale_return:${returnId}`, user ? user.id : null]);
    const paymentId = payIns.insertId;
    const [[invNow]] = await conn.query(
      'SELECT total, total_receive FROM sale_invoices WHERE id = ? LIMIT 1', [invoice.id]);
    const due = r2(Math.max(n(invNow.total) - n(invNow.total_receive), 0));
    const allocated = r2(Math.min(total, due));
    if (allocated > 0) {
      await conn.query(
        "INSERT INTO payment_allocations (payment_id, invoice_type, invoice_id, amount) VALUES (?, 'sale_invoice', ?, ?)",
        [paymentId, invoice.id, allocated]);
      await conn.query(
        'UPDATE sale_invoices SET total_receive = ROUND(total_receive + ?, 2) WHERE id = ?',
        [allocated, invoice.id]);
    }
    await conn.query(
      'UPDATE payments SET allocated_amount = ?, unapplied_amount = ? WHERE id = ?',
      [allocated, r2(total - allocated), paymentId]);
    await conn.query(
      `INSERT INTO customer_ledgers (customer_id, sale_invoice_id, entry_type, is_manual,
         entry_date, posted_number, invoice_total, total_received, balance_remaining,
         credited_amount, payment_ref, description, created_by, payment_id)
       VALUES (?, NULL, 'payment', 0, ?, ?, 0, 0, 0, ?, ?, ?, ?, ?)`,
      [invoice.customer_id, dateStr, posted, total, posted,
        `Invoice Offset - Sale Return #${posted} (Inv #${invoice.posted_number})`,
        user ? user.id : null, paymentId]);
  }
  return { id: returnId, posted_number: posted, total };
}

async function closeGatepass(conn, id, body, user) {
  const row = await gatepassRow(conn, id, { lock: true });
  if (!row) fail(404, 'Gatepass not found');
  if (row.status !== 'out') {
    vfail('status', `Gatepass is ${GATEPASS_LABELS[row.status]}; only an Out for Delivery gatepass can be closed.`);
  }
  const [items] = await conn.query(
    'SELECT * FROM distribution_gatepass_items WHERE gatepass_id = ? ORDER BY id', [id]);
  const specs = new Map((Array.isArray(body.items) ? body.items : [])
    .map((s) => [Number(s.id ?? s.gatepass_item_id), s]));
  const returnLinesByInvoice = new Map();
  let deliveredUnits = 0;
  let returnedUnits = 0;
  let packedUnits = 0;
  for (const item of items) {
    const spec = specs.get(Number(item.id)) || {};
    const packed = n(item.packed_qty);
    packedUnits += packed;
    const good = r3(spec.returned_good_qty ?? 0);
    const damaged = r3(spec.returned_damaged_qty ?? 0);
    let delivered = spec.delivered_qty !== undefined
      ? r3(spec.delivered_qty) : r3(Math.max(packed - good - damaged, 0));
    if (good < 0 || damaged < 0 || delivered < 0) {
      vfail('items', `${item.product_name}: delivered / returned quantities cannot be negative.`);
    }
    if (delivered + good + damaged > packed + 0.0005) {
      vfail('items',
        `${item.product_name}: delivered ${delivered} + returned good ${good} + damaged ${damaged} is more than packed ${r3(packed)}.`);
    }
    const short = r3(Math.max(packed - delivered - good - damaged, 0));
    deliveredUnits += delivered;
    returnedUnits += good + damaged;
    await conn.query(
      `UPDATE distribution_gatepass_items
          SET delivered_qty = ?, returned_good_qty = ?, returned_damaged_qty = ?,
              backorder_qty = ?
        WHERE id = ?`,
      [delivered, good, damaged, r3(n(item.short_qty) + short), item.id]);
    await upsertBackorder(conn, {
      customerId: row.customer_id, gatepassId: id, item,
      qty: r3(n(item.short_qty) + short),
      reason: short > 0 ? (cleanStr(spec.short_reason) || 'Short / refused on delivery') : item.short_reason,
      user,
    });
    if (good + damaged > 0) {
      const [invItemRows] = item.invoice_item_id
        ? await conn.query('SELECT * FROM sale_invoice_items WHERE id = ? LIMIT 1', [item.invoice_item_id])
        : [[]];
      const invItem = invItemRows[0] || {};
      const paidQty = n(invItem.quantity);
      const totalUnits = paidQty + Math.max(0, n(invItem.bonus));
      // Paid units carry the money; bonus units come back at Rs 0.
      const paidReturned = totalUnits > 0
        ? Math.min(good + damaged, paidQty * (n(item.qty) / totalUnits) + (good + damaged))
        : good + damaged;
      const value = r2(Math.min(good + damaged, paidQty || (good + damaged))
        * n(invItem.price || item.unit_price)
        * (1 - n(invItem.item_discount_percentage) / 100));
      const key = Number(item.invoice_id);
      if (!returnLinesByInvoice.has(key)) returnLinesByInvoice.set(key, []);
      returnLinesByInvoice.get(key).push({
        gatepass_item_id: Number(item.id), product_id: Number(item.product_id),
        product_name: item.product_name, batch_number: item.batch_number,
        expiry: dateOnly(item.expiry), good_qty: good, damaged_qty: damaged,
        paid_returned_qty: r3(Math.min(good + damaged, paidQty || (good + damaged))),
        invoice_qty: paidQty, value,
        cost_price_snapshot: invItem.cost_price_snapshot ?? null,
      });
    }
  }
  const saleReturns = [];
  for (const [invoiceId, lines] of returnLinesByInvoice) {
    const [[invoice]] = await conn.query(
      'SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [invoiceId]);
    if (!invoice) continue;
    const sr = await createGatepassSaleReturn(conn, {
      invoice, lines, gatepass: row, user,
    });
    saleReturns.push(sr);
    // Scheme rest-bonus / bonus clawback for the paid quantity returned.
    await reverseSchemeForReturn(conn, invoiceId,
      lines.map((l) => ({ product_id: l.product_id, paid_qty: l.paid_returned_qty })));
  }

  // Collection through the Module 2 recovery engine (oldest first).
  let collection = null;
  const collectBody = body.collection || {};
  const collectAmount = r2(body.collected_amount ?? collectBody.amount ?? 0);
  if (collectAmount > 0) {
    collection = await m2.collectPayment(conn, {
      customer_id: row.customer_id,
      amount: collectAmount,
      date: collectBody.date || body.date || todayStr(),
      method: collectBody.method || body.payment_method || 'cash',
      account_id: collectBody.account_id ?? body.account_id ?? null,
      cheque_number: collectBody.cheque_number ?? body.cheque_number ?? null,
      bank_name: collectBody.bank_name ?? body.bank_name ?? null,
      cheque_date: collectBody.cheque_date ?? body.cheque_date ?? null,
      salesman_id: row.salesman_id,
      notes: `Gatepass ${row.gatepass_number} collection`,
      allocation_mode: 'oldest_first',
    }, user);
  }
  const collected = collection ? r2(collection.payment.amount) : 0;
  const advance = collection ? r2(collection.advance) : 0;
  const returnsCredit = r2(saleReturns.reduce((s, x) => s + x.total, 0));
  const shortAmount = r2(Math.max(n(row.to_collect) - collected - returnsCredit, 0));
  const toStatus = deliveredUnits <= 0 && returnedUnits > 0
    ? 'returned'
    : (deliveredUnits >= packedUnits - 0.0005 && returnedUnits <= 0 ? 'delivered' : 'partial');
  await conn.query(
    `UPDATE distribution_gatepasses SET status = ?, closed_at = CURRENT_TIMESTAMP,
       collected_amount = ?, advance_amount = ?, short_amount = ?, closed_by = ?
     WHERE id = ?`,
    [toStatus, collected, advance, shortAmount, user ? user.id : null, id]);
  await recordGatepassEvent(conn, id, 'closed', {
    from: 'out', to: toStatus, amount: collected,
    note: `Closed ${GATEPASS_LABELS[toStatus]}. Collected Rs ${collected.toFixed(2)}`
      + (advance > 0 ? `, advance Rs ${advance.toFixed(2)}` : '')
      + (shortAmount > 0 ? `, short Rs ${shortAmount.toFixed(2)} stays in ledger / Recovery` : '')
      + (saleReturns.length ? `, sale return ${saleReturns.map((x) => x.posted_number).join(', ')}` : '')
      + '.',
    userId: user ? user.id : null,
  });
  const detail = await gatepassDetail(conn, id);
  detail.collection = collection;
  detail.sale_returns = saleReturns;
  return detail;
}

async function listGatepasses(conn, { status = null, date = null, customerId = null, zoneId = null, blockId = null, search = '' } = {}) {
  const where = [];
  const params = [];
  if (status) { where.push('g.status = ?'); params.push(status); }
  if (date) { where.push('g.supply_date = ?'); params.push(date); }
  if (customerId) { where.push('g.customer_id = ?'); params.push(customerId); }
  if (zoneId) { where.push('COALESCE(g.zone_id, t.zone_id) = ?'); params.push(zoneId); }
  if (blockId) { where.push('COALESCE(g.block_id, t.block_id) = ?'); params.push(blockId); }
  if (search) {
    where.push('(g.gatepass_number LIKE ? OR c.name LIKE ? OR g.vehicle_no LIKE ? OR g.builty_no LIKE ?)');
    params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }
  const [rows] = await conn.query(
    `SELECT g.*, c.name AS customer_name, t.name AS town_name,
            s.name AS salesman_name,
            z.name AS route_zone_name, b.name AS route_block_name,
            (SELECT COUNT(*) FROM distribution_gatepass_items gi WHERE gi.gatepass_id = g.id) AS item_count
       FROM distribution_gatepasses g
       JOIN customers c ON c.id = g.customer_id
       LEFT JOIN distribution_towns t ON t.id = g.town_id
       LEFT JOIN distribution_zones z ON z.id = COALESCE(g.zone_id, t.zone_id)
       LEFT JOIN distribution_blocks b ON b.id = COALESCE(g.block_id, t.block_id)
       LEFT JOIN distribution_salesmen s ON s.id = g.salesman_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY g.supply_date DESC, g.id DESC LIMIT 500`, params);
  return rows.map((r) => ({ ...serializeGatepass(r), item_count: Number(r.item_count || 0) }));
}

async function supplyBoard(conn, { date = todayStr(), zoneId = null, blockId = null } = {}) {
  const [rows] = await conn.query(
    `SELECT g.*, c.name AS customer_name, t.name AS town_name,
            s.name AS salesman_name,
            z.name AS route_zone_name, b.name AS route_block_name
       FROM distribution_gatepasses g
       JOIN customers c ON c.id = g.customer_id
       LEFT JOIN distribution_towns t ON t.id = g.town_id
       LEFT JOIN distribution_zones z ON z.id = COALESCE(g.zone_id, t.zone_id)
       LEFT JOIN distribution_blocks b ON b.id = COALESCE(g.block_id, t.block_id)
       LEFT JOIN distribution_salesmen s ON s.id = g.salesman_id
      WHERE (g.supply_date = ? OR g.status IN ('booked', 'packed', 'issued', 'out'))
        ${zoneId ? 'AND COALESCE(g.zone_id, t.zone_id) = ?' : ''}
        ${blockId ? 'AND COALESCE(g.block_id, t.block_id) = ?' : ''}
      ORDER BY COALESCE(z.name, ''), COALESCE(b.name, ''), COALESCE(t.name, ''),
               COALESCE(g.vehicle_no, ''), g.id`,
    [date, ...(zoneId ? [zoneId] : []), ...(blockId ? [blockId] : [])]);
  const gatepasses = rows.map((r) => serializeGatepass(r));
  const group = (keyFn) => {
    const map = new Map();
    for (const g of gatepasses) {
      const key = keyFn(g) || 'Not Set';
      if (!map.has(key)) {
        map.set(key, { label: key, gatepasses: [], cartons: 0, goods_value: 0, to_collect: 0 });
      }
      const bucket = map.get(key);
      bucket.gatepasses.push(g);
      bucket.cartons += g.cartons;
      bucket.goods_value = r2(bucket.goods_value + g.goods_value);
      bucket.to_collect = r2(bucket.to_collect + g.to_collect);
    }
    return [...map.values()];
  };
  const open = gatepasses.filter((g) => ['booked', 'packed', 'issued', 'out'].includes(g.status));
  return {
    date,
    gatepasses,
    by_town: group((g) => g.town_name),
    by_zone: group((g) => g.zone_name),
    by_block: group((g) => g.block_name),
    by_vehicle: group((g) => g.vehicle_no),
    by_supply_man: group((g) => g.salesman_name),
    totals: {
      supplies_today: gatepasses.filter((g) => g.supply_date === date).length,
      pending: open.length,
      packing: gatepasses.filter((g) => ['booked', 'packed'].includes(g.status)).length,
      out: gatepasses.filter((g) => g.status === 'out').length,
      delivered_today: gatepasses.filter((g) => ['delivered', 'partial', 'returned'].includes(g.status)
        && g.supply_date === date).length,
      cartons: open.reduce((s, g) => s + g.cartons, 0),
      goods_value: r2(open.reduce((s, g) => s + g.goods_value, 0)),
      to_collect: r2(open.reduce((s, g) => s + g.to_collect, 0)),
    },
  };
}

async function listBackorders(conn, { customerId = null, status = 'open' } = {}) {
  const where = [];
  const params = [];
  if (status) { where.push('b.status = ?'); params.push(status); }
  if (customerId) { where.push('b.customer_id = ?'); params.push(customerId); }
  const [rows] = await conn.query(
    `SELECT b.*, c.name AS customer_name, g.gatepass_number
       FROM distribution_backorders b
       JOIN customers c ON c.id = b.customer_id
       LEFT JOIN distribution_gatepasses g ON g.id = b.gatepass_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY b.id DESC LIMIT 500`, params);
  return rows.map((r) => ({
    ...r, id: Number(r.id), qty: r3(r.qty), fulfilled_qty: r3(r.fulfilled_qty),
  }));
}

async function cancelBackorder(conn, id, user) {
  const [[row]] = await conn.query(
    'SELECT * FROM distribution_backorders WHERE id = ? LIMIT 1', [id]);
  if (!row) fail(404, 'Backorder not found');
  if (row.status !== 'open') vfail('status', `Backorder is already ${row.status}.`);
  await conn.query(
    `UPDATE distribution_backorders SET status = 'cancelled', cancelled_by = ?,
       cancelled_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [user ? user.id : null, id]);
  return { id: Number(id), status: 'cancelled' };
}

function challanHtml(detail, { format = 'a4', shopName = 'Karobar' } = {}) {
  const thermal = format === 'thermal';
  const rows = detail.items.map((i, idx) => thermal
    ? `<tr><td>${idx + 1}. ${escHtml(i.product_name)}<br><small>${escHtml(i.batch_number || '')} ${escHtml(i.expiry || '')} · Carton ${escHtml(i.carton_no || '-')}</small></td><td style="text-align:right">${i.qty}</td><td style="text-align:right">${i.line_value.toFixed(2)}</td></tr>`
    : `<tr><td>${idx + 1}</td><td>${escHtml(i.product_name)}</td><td>${escHtml(i.invoice_number || '')}</td><td>${escHtml(i.batch_number || '')}</td><td>${escHtml(i.expiry || '')}</td><td style="text-align:center">${escHtml(i.carton_no || '-')}</td><td style="text-align:right">${i.qty}</td><td style="text-align:right">${i.unit_price.toFixed(2)}</td><td style="text-align:right">${i.line_value.toFixed(2)}</td></tr>`).join('');
  const freightLine = detail.freight_amount > 0
    ? `<p>Freight: Rs ${detail.freight_amount.toFixed(2)} — ${escHtml(detail.freight_bearer_label)}${detail.freight_bearer === 'invoice' ? ' (already in invoice, not charged again)' : ''}${detail.freight_bearer === 'we' ? (detail.freight_paid ? ' (paid)' : ' (payable)') : ''}</p>`
    : '';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Gatepass ${escHtml(detail.gatepass_number)}</title>
<style>body{font-family:Arial,sans-serif;color:#111;margin:${thermal ? '4mm' : '12mm'};${thermal ? 'width:72mm;font-size:11px' : 'font-size:13px'}}
table{width:100%;border-collapse:collapse}th,td{border-bottom:1px solid #ccc;padding:4px;text-align:left}
h1{font-size:${thermal ? '15px' : '20px'};margin:0}.muted{color:#555}small{color:#555}
.totals{margin-top:10px;font-weight:bold}.sign{margin-top:28px;display:flex;justify-content:space-between}
@media print{button{display:none}}</style></head><body>
<h1>${escHtml(shopName)}</h1>
<p><strong>Gatepass / Delivery Challan ${escHtml(detail.gatepass_number)}</strong> · ${escHtml(detail.status_label)} · ${escHtml(detail.supply_date)}</p>
<p>Customer: <strong>${escHtml(detail.customer_name)}</strong>${detail.town_name ? ` · ${escHtml(detail.town_name)}` : ''}${detail.customer_licence_no ? `<br>Drug Licence: ${escHtml(detail.customer_licence_no)}` : ''}${detail.customer_ntn ? ` · NTN: ${escHtml(detail.customer_ntn)}` : ''}
<br>Supply man: ${escHtml(detail.salesman_name || '-')} · Vehicle: ${escHtml(detail.vehicle_no || '-')} · Driver: ${escHtml(detail.driver_name || '-')}
<br>Transporter: ${escHtml(detail.transporter || '-')} · Builty: ${escHtml(detail.builty_no || '-')}</p>
<table><thead><tr>${thermal
    ? '<th>Product</th><th style="text-align:right">Qty</th><th style="text-align:right">Value</th>'
    : '<th>#</th><th>Product</th><th>Invoice</th><th>Batch</th><th>Expiry</th><th>Carton</th><th style="text-align:right">Qty</th><th style="text-align:right">Rate</th><th style="text-align:right">Value</th>'}</tr></thead>
<tbody>${rows}</tbody></table>
<div class="totals">
<p>Cartons: ${detail.totals.cartons} · Units: ${detail.totals.units} · Goods value: Rs ${detail.totals.goods_value.toFixed(2)}</p>
<p>To collect on delivery: Rs ${detail.totals.to_collect.toFixed(2)}</p>
${freightLine}
<p class="muted">Print copies: A4 x${detail.print_copies.a4} + Thermal x${detail.print_copies.thermal}. Stock was deducted on invoice; this challan does not deduct stock.</p>
</div>
<div class="sign"><span>Packed by: __________</span><span>Driver sign: __________</span><span>Customer sign: __________</span></div>
<script>window.onload=()=>window.print()</script></body></html>`;
}

function loadSheetHtml(board, { shopName = 'Karobar' } = {}) {
  const sections = board.by_vehicle.map((bucket) => `
<h2>Vehicle: ${escHtml(bucket.label)} · Cartons ${bucket.cartons} · To collect Rs ${bucket.to_collect.toFixed(2)}</h2>
<table><thead><tr><th>Gatepass</th><th>Customer</th><th>Town</th><th>Supply man</th><th>Cartons</th><th>Goods value</th><th>To collect</th><th>Status</th><th>Sign</th></tr></thead>
<tbody>${bucket.gatepasses.map((g) => `<tr><td>${escHtml(g.gatepass_number)}</td><td>${escHtml(g.customer_name)}</td><td>${escHtml(g.town_name || '')}</td><td>${escHtml(g.salesman_name || '')}</td><td>${g.cartons}</td><td style="text-align:right">${g.goods_value.toFixed(2)}</td><td style="text-align:right">${g.to_collect.toFixed(2)}</td><td>${escHtml(g.status_label)}</td><td></td></tr>`).join('')}</tbody></table>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Load Sheet ${escHtml(board.date)}</title>
<style>body{font-family:Arial,sans-serif;margin:12mm;font-size:13px}table{width:100%;border-collapse:collapse}
th,td{border-bottom:1px solid #ccc;padding:5px;text-align:left}</style></head><body>
<h1>${escHtml(shopName)} — Load Sheet ${escHtml(board.date)}</h1>
<p>Supplies today: ${board.totals.supplies_today} · Pending: ${board.totals.pending} · Cartons: ${board.totals.cartons} · To collect: Rs ${board.totals.to_collect.toFixed(2)}</p>
${sections || '<p>No supplies.</p>'}
<script>window.onload=()=>window.print()</script></body></html>`;
}

// ============================ SCHEMES & RATES ============================
const SCHEME_KINDS = ['bonus', 'percent', 'rs_off', 'special_rate'];
const SCHEME_KIND_LABELS = {
  bonus: 'Bonus Buy-X-Get-Y', percent: 'Percent Discount',
  rs_off: 'Rs Off per Pack', special_rate: 'Special Rate',
};
const SCHEME_SCOPES = ['product', 'group', 'brand', 'company', 'all'];
const RATE_SOURCES = ['customer', 'customer_type', 'company', 'default', 'manual'];

function serializeScheme(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    company_id: row.company_id ? Number(row.company_id) : null,
    applies_id: row.applies_id ? Number(row.applies_id) : null,
    customer_id: row.customer_id ? Number(row.customer_id) : null,
    buy_qty: r3(row.buy_qty), get_qty: r3(row.get_qty),
    percent: r2(row.percent), rs_off: r2(row.rs_off),
    special_rate: r2(row.special_rate),
    valid_from: dateOnly(row.valid_from), valid_to: dateOnly(row.valid_to),
    combinable: Number(row.combinable || 0) === 1,
    is_active: Number(row.is_active ?? 1) === 1,
    kind_label: SCHEME_KIND_LABELS[row.kind] || row.kind,
    offer_label: schemeOfferLabel(row),
  };
}
function schemeOfferLabel(s) {
  if (s.kind === 'bonus') return `Buy ${r3(s.buy_qty)} Get ${r3(s.get_qty)} Free`;
  if (s.kind === 'percent') return `${r2(s.percent)}% off`;
  if (s.kind === 'rs_off') return `Rs ${r2(s.rs_off)} off per pack`;
  if (s.kind === 'special_rate') return `Special rate Rs ${r2(s.special_rate)} / pack`;
  return s.kind;
}

async function nextSchemeNumber(conn) {
  const [rows] = await conn.query(
    "SELECT scheme_number FROM distribution_scheme_declarations WHERE scheme_number LIKE 'SCH-%'");
  let maxSeq = 0;
  for (const r of rows) {
    const m = String(r.scheme_number).match(/-(\d+)$/);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  return `SCH-${String(maxSeq + 1).padStart(4, '0')}`;
}

async function createScheme(conn, body, user) {
  const settings = await loadModule3Settings(conn);
  if (!settings.schemes_enabled) {
    vfail('schemes', 'Schemes & Rates is turned off in Settings > Distribution.');
  }
  const name = cleanStr(body.name);
  if (!name) vfail('name', 'Write the scheme name (for example: Buy 10 Get 2 — Retail Pharmacy).');
  const kind = String(body.kind || 'bonus').toLowerCase();
  if (!SCHEME_KINDS.includes(kind)) {
    vfail('kind', 'Offer kind must be Bonus, Percent Discount, Rs Off per Pack or Special Rate.');
  }
  const scope = String(body.applies_scope || body.scope || 'product').toLowerCase();
  if (!SCHEME_SCOPES.includes(scope)) {
    vfail('applies_scope', 'Applies to must be Product, Group, Brand, Company or All Products.');
  }
  const appliesId = scope === 'all' ? null : cleanId(body.applies_id);
  if (scope !== 'all' && (!appliesId || Number.isNaN(appliesId))) {
    vfail('applies_id', `Choose the ${scope} this scheme applies to.`);
  }
  const scopeTable = { product: 'products', group: 'categories', brand: 'brands', company: 'distribution_companies' }[scope];
  if (scopeTable && !(await existsRow(conn, scopeTable, appliesId))) {
    vfail('applies_id', `The selected ${scope} does not exist.`);
  }
  const companyId = cleanId(body.company_id ?? (scope === 'company' ? appliesId : null));
  if (Number.isNaN(companyId)) vfail('company_id', 'The company id is invalid.');
  if (companyId && !(await existsRow(conn, 'distribution_companies', companyId))) {
    vfail('company_id', 'The selected company does not exist.');
  }
  const customerId = cleanId(body.customer_id);
  if (Number.isNaN(customerId)) vfail('customer_id', 'The customer id is invalid.');
  if (customerId && !(await existsRow(conn, 'customers', customerId))) {
    vfail('customer_id', 'The selected customer does not exist.');
  }
  const buyQty = r3(body.buy_qty); const getQty = r3(body.get_qty);
  const percent = r2(body.percent); const rsOff = r2(body.rs_off);
  const specialRate = r2(body.special_rate);
  if (kind === 'bonus' && (!(buyQty > 0) || !(getQty > 0))) {
    vfail('buy_qty', 'Bonus scheme needs Buy quantity and Get quantity, both above zero.');
  }
  if (kind === 'percent' && (!(percent > 0) || percent > 100)) {
    vfail('percent', 'Percent discount must be above 0 and at most 100.');
  }
  if (kind === 'rs_off' && !(rsOff > 0)) vfail('rs_off', 'Rs off per pack must be above zero.');
  if (kind === 'special_rate' && !(specialRate > 0)) {
    vfail('special_rate', 'Special rate (per pack) must be above zero.');
  }
  const validFrom = body.valid_from ? cleanDate(body.valid_from, null) : null;
  const validTo = body.valid_to ? cleanDate(body.valid_to, null) : null;
  if (body.valid_from && !validFrom) vfail('valid_from', 'Valid-from date is not valid.');
  if (body.valid_to && !validTo) vfail('valid_to', 'Valid-to date is not valid.');
  if (validFrom && validTo && validTo < validFrom) {
    vfail('valid_to', 'Valid-to date is before valid-from date.');
  }
  const restEndRule = REST_END_RULES.includes(body.rest_end_rule)
    ? body.rest_end_rule : settings.scheme_rest_end_rule;
  const approvalStatus = settings.scheme_approval_required ? 'draft' : 'approved';
  const number = await nextSchemeNumber(conn);
  const [ins] = await conn.query(
    `INSERT INTO distribution_scheme_declarations
       (scheme_number, name, company_id, applies_scope, applies_id, customer_type,
        customer_id, kind, buy_qty, get_qty, percent, rs_off, special_rate,
        valid_from, valid_to, approval_status, combinable, rest_end_rule,
        is_active, notes, created_by, approved_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    [number, name, companyId, scope, appliesId,
      cleanStr(body.customer_type, 100), customerId, kind,
      buyQty, getQty, percent, rsOff, specialRate, validFrom, validTo,
      approvalStatus,
      body.combinable === true || body.combinable === 1 || body.combinable === '1' ? 1 : 0,
      restEndRule, cleanStr(body.notes, 2000),
      user ? user.id : null,
      approvalStatus === 'approved' && user ? user.id : null]);
  const [[row]] = await conn.query(
    'SELECT * FROM distribution_scheme_declarations WHERE id = ? LIMIT 1', [ins.insertId]);
  return serializeScheme(row);
}

async function updateScheme(conn, id, body, user) {
  const [[row]] = await conn.query(
    'SELECT * FROM distribution_scheme_declarations WHERE id = ? LIMIT 1', [id]);
  if (!row) fail(404, 'Scheme not found');
  const sets = [];
  const vals = [];
  const allowed = {
    name: (v) => cleanStr(v), notes: (v) => cleanStr(v, 2000),
    customer_type: (v) => cleanStr(v, 100),
    valid_from: (v) => (v ? cleanDate(v, null) : null),
    valid_to: (v) => (v ? cleanDate(v, null) : null),
    buy_qty: r3, get_qty: r3, percent: r2, rs_off: r2, special_rate: r2,
    combinable: (v) => (v === true || v === 1 || v === '1' ? 1 : 0),
    is_active: (v) => (v === true || v === 1 || v === '1' ? 1 : 0),
    rest_end_rule: (v) => (REST_END_RULES.includes(v) ? v : row.rest_end_rule),
  };
  for (const [field, fn] of Object.entries(allowed)) {
    if (body[field] !== undefined) { sets.push(`${field} = ?`); vals.push(fn(body[field])); }
  }
  if (sets.length) {
    await conn.query(
      `UPDATE distribution_scheme_declarations SET ${sets.join(', ')} WHERE id = ?`,
      [...vals, id]);
  }
  const [[fresh]] = await conn.query(
    'SELECT * FROM distribution_scheme_declarations WHERE id = ? LIMIT 1', [id]);
  return serializeScheme(fresh);
}

async function transitionScheme(conn, id, action, user) {
  const [[row]] = await conn.query(
    'SELECT * FROM distribution_scheme_declarations WHERE id = ? LIMIT 1', [id]);
  if (!row) fail(404, 'Scheme not found');
  const to = action === 'approve' ? 'approved' : 'rejected';
  await conn.query(
    'UPDATE distribution_scheme_declarations SET approval_status = ?, approved_by = ? WHERE id = ?',
    [to, user ? user.id : null, id]);
  const [[fresh]] = await conn.query(
    'SELECT * FROM distribution_scheme_declarations WHERE id = ? LIMIT 1', [id]);
  return serializeScheme(fresh);
}

async function listSchemes(conn, { status = null, companyId = null, search = '' } = {}) {
  const where = [];
  const params = [];
  if (status) { where.push('s.approval_status = ?'); params.push(status); }
  if (companyId) { where.push('s.company_id = ?'); params.push(companyId); }
  if (search) {
    where.push('(s.name LIKE ? OR s.scheme_number LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  const [rows] = await conn.query(
    `SELECT s.*, co.name AS company_name, c.name AS customer_name,
            CASE s.applies_scope
              WHEN 'product' THEN (SELECT name FROM products WHERE id = s.applies_id)
              WHEN 'group' THEN (SELECT name FROM categories WHERE id = s.applies_id)
              WHEN 'brand' THEN (SELECT name FROM brands WHERE id = s.applies_id)
              WHEN 'company' THEN (SELECT name FROM distribution_companies WHERE id = s.applies_id)
              ELSE 'All Products' END AS applies_name
       FROM distribution_scheme_declarations s
       LEFT JOIN distribution_companies co ON co.id = s.company_id
       LEFT JOIN customers c ON c.id = s.customer_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY s.id DESC LIMIT 500`, params);
  return rows.map(serializeScheme);
}

// Precedence tier: Customer 4 > Customer Type 3 > Company 2 > Default 1.
function schemeTier(scheme, customer) {
  if (scheme.customer_id && Number(scheme.customer_id) === Number(customer.id)) return 4;
  if (scheme.customer_type && customer.distribution_customer_type
    && String(scheme.customer_type).toLowerCase()
      === String(customer.distribution_customer_type).trim().toLowerCase()) return 3;
  if (scheme.company_id || scheme.applies_scope === 'company') return 2;
  return 1;
}
const TIER_SOURCE = { 4: 'customer', 3: 'customer_type', 2: 'company', 1: 'default' };

async function matchingSchemes(conn, { customer, product, date }) {
  const [rows] = await conn.query(
    `SELECT * FROM distribution_scheme_declarations
      WHERE is_active = 1 AND approval_status = 'approved'
        AND (valid_from IS NULL OR valid_from <= ?)
        AND (valid_to IS NULL OR valid_to >= ?)
        AND (customer_id IS NULL OR customer_id = ?)
      ORDER BY id DESC`, [date, date, customer.id]);
  const companyBrandIds = new Map();
  const matched = [];
  for (const s of rows) {
    if (s.customer_type && String(s.customer_type).toLowerCase()
      !== String(customer.distribution_customer_type || '').trim().toLowerCase()) continue;
    let scopeOk = false;
    if (s.applies_scope === 'all') scopeOk = true;
    else if (s.applies_scope === 'product') scopeOk = Number(s.applies_id) === Number(product.id);
    else if (s.applies_scope === 'group') scopeOk = Number(s.applies_id) === Number(product.category_id);
    else if (s.applies_scope === 'brand') scopeOk = Number(s.applies_id) === Number(product.brand_id);
    else if (s.applies_scope === 'company') {
      const companyId = Number(s.applies_id || s.company_id);
      if (!companyBrandIds.has(companyId)) {
        const [brands] = await conn.query(
          'SELECT brand_id FROM distribution_company_brands WHERE company_id = ?', [companyId]);
        companyBrandIds.set(companyId, new Set(brands.map((b) => Number(b.brand_id))));
      }
      scopeOk = companyBrandIds.get(companyId).has(Number(product.brand_id));
    }
    if (!scopeOk) continue;
    // A declaration tied to a company only matches that company's goods
    // (by brand link) unless its scope already pinned the product.
    if (s.company_id && s.applies_scope !== 'company' && s.applies_scope !== 'product') {
      const companyId = Number(s.company_id);
      if (!companyBrandIds.has(companyId)) {
        const [brands] = await conn.query(
          'SELECT brand_id FROM distribution_company_brands WHERE company_id = ?', [companyId]);
        companyBrandIds.set(companyId, new Set(brands.map((b) => Number(b.brand_id))));
      }
      const brands = companyBrandIds.get(companyId);
      if (brands.size && !brands.has(Number(product.brand_id))) continue;
    }
    matched.push({ ...s, tier: schemeTier(s, customer) });
  }
  matched.sort((a, b) => (b.tier - a.tier) || (Number(b.id) - Number(a.id)));
  return matched;
}

// Pure selection: highest precedence wins; one scheme per line unless
// combinable, in which case one bonus + one rate scheme may stack.
function selectSchemes(matched) {
  if (!matched.length) return { selected: [], warning: null };
  const primary = matched[0];
  const selected = [primary];
  const sameTier = matched.filter((s) => s.tier === primary.tier && s.id !== primary.id);
  let warning = null;
  if (sameTier.length) {
    warning = `${matched.length} schemes match — ${primary.scheme_number} applied`;
  }
  const primaryIsBonus = primary.kind === 'bonus';
  const partner = matched.find((s) => s.id !== primary.id
    && (primaryIsBonus ? s.kind !== 'bonus' : s.kind === 'bonus')
    && (Number(primary.combinable) === 1 || Number(s.combinable) === 1));
  if (partner) selected.push(partner);
  return { selected, warning };
}

function bonusMath(progressBefore, paidQty, buyQty, getQty) {
  const total = r3(n(progressBefore) + n(paidQty));
  const sets = buyQty > 0 ? Math.floor(total / buyQty + 1e-9) : 0;
  return {
    sets,
    bonus_units: r3(sets * getQty),
    rest_after: r3(total - sets * buyQty),
  };
}

async function restProgress(conn, customerId, productId, schemeId, excludeInvoiceId = null) {
  const [[bal]] = await conn.query(
    `SELECT * FROM distribution_rest_bonus_balances
      WHERE customer_id = ? AND product_id = ? AND scheme_id = ? LIMIT 1`,
    [customerId, productId, schemeId]);
  let progress = bal ? n(bal.progress_qty) : 0;
  if (excludeInvoiceId) {
    const [apps] = await conn.query(
      `SELECT * FROM distribution_scheme_applications
        WHERE invoice_id = ? AND scheme_id = ? AND product_id = ?
          AND status != 'reversed' ORDER BY id`,
      [excludeInvoiceId, schemeId, productId]);
    for (const app of apps) {
      progress = r3(progress - n(app.last_progress) + n(app.rest_before));
    }
    progress = Math.max(0, progress);
  }
  return progress;
}

// Runs BEFORE invoiceCalc on wholesale saves. Mutates data.items
// (bonus / discount % / special rate) and records data._scheme_plan;
// nothing is persisted until applySchemePlan inside the save tx, so a
// failed/replayed save never moves rest-bonus.
async function prepareSchemeItems(conn, data, user, { excludeInvoiceId = null } = {}) {
  data._scheme_plan = [];
  data._scheme_tags = [];
  if (data.sale_type !== 'wholesale' || !data.customer_id
    || !Array.isArray(data.items) || !data.items.length) return data._scheme_plan;
  // Idempotent replay: a retry of an already-saved invoice must calc
  // IDENTICALLY (same bonus/rate) or the payload hash would 409 instead
  // of replaying. Rest-bonus has moved since the first save, so copy the
  // stored line values back and plan nothing new.
  if (data.idempotency_key) {
    const [[existing]] = await conn.query(
      'SELECT id FROM sale_invoices WHERE idempotency_key = ? LIMIT 1',
      [data.idempotency_key]).catch(() => [[null]]);
    if (existing) {
      const [storedItems] = await conn.query(
        'SELECT * FROM sale_invoice_items WHERE sale_invoice_id = ? ORDER BY id',
        [existing.id]);
      data.items.forEach((item, i) => {
        const stored = storedItems[i];
        if (!stored || Number(stored.product_id) !== Number(item.product_id)) return;
        item.quantity = Number(stored.quantity);
        item.bonus = Number(stored.bonus || 0);
        item.unit_bonus = item.bonus;
        item.pack_bonus = Number(stored.pack_bonus || 0);
        item.price = Number(stored.price);
        item.pack_price = Number(stored.pack_price);
        item.item_discount_percentage = Number(stored.item_discount_percentage || 0);
        item._scheme_bonus_units = item.bonus;
      });
      data._scheme_tags = await invoiceSchemeTags(conn, existing.id).catch(() => []);
      return data._scheme_plan;
    }
  }
  // Explicit opt-out (SPO conversion: the order snapshot is the
  // promise, scheme bonus/rate must not change its total).
  if (data.apply_schemes === false) return data._scheme_plan;
  const settings = await loadModule3Settings(conn);
  if (!settings.schemes_enabled) return data._scheme_plan;
  if (!settings.scheme_auto_apply && data.apply_schemes !== true) return data._scheme_plan;
  const ctx = await dist.distributionContext(conn);
  if (!ctx.entitled || ctx.business_mode === 'retail') return data._scheme_plan;
  const [[customer]] = await conn.query(
    'SELECT * FROM customers WHERE id = ? LIMIT 1', [data.customer_id]);
  if (!customer) return data._scheme_plan;
  if (customer.eligible_for_schemes !== null && customer.eligible_for_schemes !== undefined
    && Number(customer.eligible_for_schemes) !== 1) return data._scheme_plan;
  const date = cleanDate(data.date) || todayStr();
  const productIds = [...new Set(data.items.map((i) => Number(i.product_id)).filter(Boolean))];
  const [prodRows] = productIds.length
    ? await conn.query(
      `SELECT * FROM products WHERE id IN (${productIds.map(() => '?').join(',')})`, productIds)
    : [[]];
  const products = new Map(prodRows.map((p) => [Number(p.id), p]));
  const progressChain = new Map();

  for (let idx = 0; idx < data.items.length; idx++) {
    const item = data.items[idx];
    const product = products.get(Number(item.product_id));
    if (!product) continue;
    const packSize = Math.max(1, Number(item.pack_size ?? product.pack_size ?? 1) || 1);
    let qty = Math.round(n(item.quantity));
    if (!(qty > 0)) qty = Math.round(n(item.unit_quantity));
    if (!(qty > 0)) qty = Math.round(n(item.pack_quantity) * packSize);
    if (!(qty > 0)) continue;
    let price = n(item.price);
    let packPrice = item.pack_price !== undefined && item.pack_price !== null && item.pack_price !== ''
      ? n(item.pack_price) : r2(price * packSize);
    if (!(price > 0) && packPrice > 0) price = packPrice / packSize;
    const manual = item.manual_rate === true || item.rate_source === 'manual';
    const matched = await matchingSchemes(conn, { customer, product, date });
    if (!matched.length && !manual) continue;
    if (manual && !canUser(user, settings.scheme_manual_override_permission)) {
      fail(422,
        `Manual rate on ${product.name} needs the "${settings.scheme_manual_override_permission}" permission. The declared scheme rate was not overridden.`,
        { [`items.${idx}.price`]: ['Manual rate override permission required.'] });
    }
    const { selected, warning } = selectSchemes(matched);
    const existingDisc = n(item.item_discount_percentage);
    for (const scheme of selected) {
      const source = TIER_SOURCE[scheme.tier];
      if (scheme.kind === 'bonus') {
        const chainKey = `${customer.id}:${product.id}:${scheme.id}`;
        const before = progressChain.has(chainKey)
          ? progressChain.get(chainKey)
          : await restProgress(conn, customer.id, product.id, scheme.id, excludeInvoiceId);
        const math = bonusMath(before, qty, n(scheme.buy_qty), n(scheme.get_qty));
        progressChain.set(chainKey, math.rest_after);
        if (math.bonus_units > 0) {
          item.bonus = r3(n(item.bonus) + math.bonus_units);
          item.unit_bonus = item.bonus;
          item.pack_bonus = r2(item.bonus / packSize);
          item._scheme_bonus_units = r3(n(item._scheme_bonus_units) + math.bonus_units);
        }
        const tradeRate = n(product.whole_sale_unit_price)
          || (n(product.whole_sale_pack_price) / packSize) || price;
        data._scheme_plan.push({
          item_index: idx, scheme_id: Number(scheme.id), kind: 'bonus',
          rate_source: source, customer_id: Number(customer.id),
          product_id: Number(product.id), paid_qty: qty,
          bonus_units: math.bonus_units,
          bonus_value: r2(math.bonus_units * tradeRate),
          discount_amount: 0, rest_before: before, rest_after: math.rest_after,
          manual_override: manual,
        });
        data._scheme_tags.push({
          item_index: idx, product_id: Number(product.id),
          scheme_number: scheme.scheme_number, scheme_name: scheme.name,
          label: `${schemeOfferLabel(scheme)}: ${math.bonus_units} free, rest ${math.rest_after}/${r3(scheme.buy_qty)}`,
          bonus_units: math.bonus_units, rest_before: before,
          rest_after: math.rest_after, buy_qty: r3(scheme.buy_qty),
          rate_source: source, warning,
        });
      } else {
        if (manual) {
          data._scheme_plan.push({
            item_index: idx, scheme_id: Number(scheme.id), kind: scheme.kind,
            rate_source: 'manual', customer_id: Number(customer.id),
            product_id: Number(product.id), paid_qty: qty,
            bonus_units: 0, bonus_value: 0, discount_amount: 0,
            rest_before: 0, rest_after: 0, manual_override: true,
            audit_detail: `Manual rate Rs ${r2(packPrice)}/pack kept over ${scheme.scheme_number} (${schemeOfferLabel(scheme)}) for ${product.name}.`,
          });
          data._scheme_tags.push({
            item_index: idx, product_id: Number(product.id),
            scheme_number: scheme.scheme_number, scheme_name: scheme.name,
            label: 'Manual Rate', rate_source: 'manual', warning,
          });
          continue;
        }
        let discountAmount = 0;
        if (scheme.kind === 'percent') {
          const lineNet = qty * price * (1 - existingDisc / 100);
          discountAmount = r2(lineNet * n(scheme.percent) / 100);
          item.item_discount_percentage = r2(100 * (1
            - (1 - existingDisc / 100) * (1 - n(scheme.percent) / 100)));
        } else if (scheme.kind === 'rs_off') {
          const lineNet = qty * price * (1 - existingDisc / 100);
          discountAmount = r2(Math.min(lineNet, qty * n(scheme.rs_off) / packSize));
          const extraPct = qty * price > 0 ? discountAmount / (qty * price) * 100 : 0;
          item.item_discount_percentage = r2(existingDisc + extraPct);
        } else if (scheme.kind === 'special_rate') {
          discountAmount = r2(Math.max(0, (packPrice - n(scheme.special_rate)) * qty / packSize));
          item.pack_price = r2(scheme.special_rate);
          item.price = Math.round((n(scheme.special_rate) / packSize) * 10000) / 10000;
          price = item.price; packPrice = item.pack_price;
        }
        data._scheme_plan.push({
          item_index: idx, scheme_id: Number(scheme.id), kind: scheme.kind,
          rate_source: source, customer_id: Number(customer.id),
          product_id: Number(product.id), paid_qty: qty,
          bonus_units: 0, bonus_value: 0, discount_amount: discountAmount,
          rest_before: 0, rest_after: 0, manual_override: false,
        });
        data._scheme_tags.push({
          item_index: idx, product_id: Number(product.id),
          scheme_number: scheme.scheme_number, scheme_name: scheme.name,
          label: schemeOfferLabel(scheme), discount_amount: discountAmount,
          rate_source: source, warning,
        });
      }
    }
    if (manual && !selected.length) {
      data._scheme_plan.push({
        item_index: idx, scheme_id: null, kind: 'special_rate',
        rate_source: 'manual', customer_id: Number(customer.id),
        product_id: Number(product.id), paid_qty: qty, bonus_units: 0,
        bonus_value: 0, discount_amount: 0, rest_before: 0, rest_after: 0,
        manual_override: true,
        audit_detail: `Manual rate Rs ${r2(packPrice)}/pack on ${product.name} (no scheme matched).`,
      });
    }
  }
  return data._scheme_plan;
}

async function applySchemePlan(conn, invoiceId, plan, user) {
  if (!Array.isArray(plan) || !plan.length) return [];
  const [itemRows] = await conn.query(
    'SELECT id FROM sale_invoice_items WHERE sale_invoice_id = ? ORDER BY id', [invoiceId]);
  const applied = [];
  for (const entry of plan) {
    const itemId = itemRows[entry.item_index] ? Number(itemRows[entry.item_index].id) : null;
    const [ins] = await conn.query(
      `INSERT INTO distribution_scheme_applications
         (invoice_id, invoice_item_id, customer_id, product_id, scheme_id, kind,
          rate_source, paid_qty, bonus_units, discount_amount, bonus_value,
          rest_before, rest_after, last_progress, status, manual_override, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'applied', ?, ?)`,
      [invoiceId, itemId, entry.customer_id, entry.product_id, entry.scheme_id,
        entry.kind, entry.rate_source, entry.paid_qty, entry.bonus_units,
        entry.discount_amount, entry.bonus_value, entry.rest_before,
        entry.rest_after, entry.rest_after, entry.manual_override ? 1 : 0,
        user ? user.id : null]);
    if (entry.kind === 'bonus' && entry.scheme_id) {
      const delta = r3(n(entry.rest_after) - n(entry.rest_before));
      const [[bal]] = await conn.query(
        `SELECT * FROM distribution_rest_bonus_balances
          WHERE customer_id = ? AND product_id = ? AND scheme_id = ? LIMIT 1`,
        [entry.customer_id, entry.product_id, entry.scheme_id]);
      if (bal) {
        await conn.query(
          'UPDATE distribution_rest_bonus_balances SET progress_qty = ? WHERE id = ?',
          [r3(Math.max(0, n(bal.progress_qty) + delta)), bal.id]);
      } else {
        await conn.query(
          `INSERT INTO distribution_rest_bonus_balances
             (customer_id, product_id, scheme_id, progress_qty, owed_units)
           VALUES (?, ?, ?, ?, 0)`,
          [entry.customer_id, entry.product_id, entry.scheme_id, entry.rest_after]);
      }
    }
    if (entry.manual_override) {
      await conn.query(
        `INSERT INTO distribution_scheme_audit
           (invoice_id, customer_id, product_id, scheme_id, event, detail, user_id)
         VALUES (?, ?, ?, ?, 'manual_rate_override', ?, ?)`,
        [invoiceId, entry.customer_id, entry.product_id, entry.scheme_id,
          entry.audit_detail || 'Manual rate kept over declared scheme.',
          user ? user.id : null]);
    }
    applied.push({ id: ins.insertId, ...entry });
  }
  return applied;
}

// Full reversal (invoice reverse / delete / edit-before-reapply).
async function reverseSchemeApplications(conn, invoiceId, { supersede = false } = {}) {
  const [apps] = await conn.query(
    `SELECT * FROM distribution_scheme_applications
      WHERE invoice_id = ? AND status NOT IN ('reversed', 'superseded') ORDER BY id DESC`, [invoiceId]);
  for (const app of apps) {
    if (app.kind === 'bonus' && app.scheme_id) {
      const delta = r3(n(app.rest_before) - n(app.last_progress));
      await conn.query(
        `UPDATE distribution_rest_bonus_balances
            SET progress_qty = CASE WHEN progress_qty + ? < 0 THEN 0 ELSE progress_qty + ? END
          WHERE customer_id = ? AND product_id = ? AND scheme_id = ?`,
        [delta, delta, app.customer_id, app.product_id, app.scheme_id]);
    }
    await conn.query(
      `UPDATE distribution_scheme_applications
          SET status = ?, bonus_clawed = bonus_units,
              returned_qty = paid_qty, last_progress = rest_before
        WHERE id = ?`, [supersede ? 'superseded' : 'reversed', app.id]);
  }
  return apps.length;
}

// Partial return: recompute entitlement from net paid quantity.
async function reverseSchemeForReturn(conn, invoiceId, returnLines) {
  let touched = 0;
  for (const line of returnLines || []) {
    let remaining = r3(line.paid_qty);
    if (!(remaining > 0)) continue;
    const [apps] = await conn.query(
      `SELECT a.*, s.buy_qty, s.get_qty FROM distribution_scheme_applications a
         LEFT JOIN distribution_scheme_declarations s ON s.id = a.scheme_id
        WHERE a.invoice_id = ? AND a.product_id = ? AND a.status NOT IN ('reversed', 'superseded')
        ORDER BY a.id`, [invoiceId, line.product_id]);
    for (const app of apps) {
      if (remaining <= 0) break;
      const room = r3(Math.max(n(app.paid_qty) - n(app.returned_qty), 0));
      if (room <= 0) continue;
      const take = Math.min(room, remaining);
      remaining = r3(remaining - take);
      const returned = r3(n(app.returned_qty) + take);
      const netPaid = r3(n(app.paid_qty) - returned);
      let progressNew = n(app.last_progress);
      let clawed = n(app.bonus_clawed);
      if (app.kind === 'bonus' && app.scheme_id && n(app.buy_qty) > 0) {
        const math = bonusMath(n(app.rest_before), netPaid, n(app.buy_qty), n(app.get_qty));
        progressNew = math.rest_after;
        clawed = r3(Math.max(0, n(app.bonus_units) - math.bonus_units));
        const delta = r3(progressNew - n(app.last_progress));
        await conn.query(
          `UPDATE distribution_rest_bonus_balances
              SET progress_qty = CASE WHEN progress_qty + ? < 0 THEN 0 ELSE progress_qty + ? END
            WHERE customer_id = ? AND product_id = ? AND scheme_id = ?`,
          [delta, delta, app.customer_id, app.product_id, app.scheme_id]);
      }
      await conn.query(
        `UPDATE distribution_scheme_applications
            SET returned_qty = ?, bonus_clawed = ?, last_progress = ?,
                status = ?
          WHERE id = ?`,
        [returned, clawed, progressNew,
          returned >= n(app.paid_qty) - 0.0005 ? 'reversed' : 'partially_returned',
          app.id]);
      touched++;
    }
  }
  return touched;
}


// Recompute applications from ALL sale returns linked to the invoice
// (return create/edit/delete + invoice edit). Idempotent: returned_qty
// is rebuilt from sale_return_items, never incremented twice.
async function resyncSchemeForInvoiceReturns(conn, invoiceId) {
  const [apps] = await conn.query(
    `SELECT a.*, s.buy_qty, s.get_qty FROM distribution_scheme_applications a
       LEFT JOIN distribution_scheme_declarations s ON s.id = a.scheme_id
      WHERE a.invoice_id = ? ORDER BY a.id`, [invoiceId]);
  if (!apps.length) return 0;
  const [retRows] = await conn.query(
    `SELECT sri.product_id, COALESCE(SUM(sri.unit_return_quantity), 0) AS q
       FROM sale_return_items sri
       JOIN sale_returns sr ON sr.id = sri.sale_return_id
      WHERE sr.sale_invoice_id = ? GROUP BY sri.product_id`, [invoiceId])
    .catch(() => [[]]);
  const returnedByProduct = new Map(retRows.map((r) => [Number(r.product_id), n(r.q)]));
  let touched = 0;
  for (const app of apps) {
    if (app.status === 'superseded') continue;
    if (app.status === 'reversed' && n(app.returned_qty) >= n(app.paid_qty)) {
      // Fully reversed by invoice reverse/edit: leave it.
      const [[inv]] = await conn.query(
        'SELECT status FROM sale_invoices WHERE id = ? LIMIT 1', [invoiceId]);
      if (inv && inv.status === 'reversed') continue;
    }
    const poolQty = returnedByProduct.get(Number(app.product_id)) || 0;
    const target = r3(Math.min(poolQty, n(app.paid_qty)));
    returnedByProduct.set(Number(app.product_id), r3(Math.max(poolQty - target, 0)));
    const netPaid = r3(n(app.paid_qty) - target);
    let progressNew = n(app.last_progress);
    let clawed = n(app.bonus_clawed);
    if (app.kind === 'bonus' && app.scheme_id && n(app.buy_qty) > 0) {
      const math = bonusMath(n(app.rest_before), netPaid, n(app.buy_qty), n(app.get_qty));
      progressNew = math.rest_after;
      clawed = r3(Math.max(0, n(app.bonus_units) - math.bonus_units));
      const delta = r3(progressNew - n(app.last_progress));
      if (delta !== 0) {
        await conn.query(
          `UPDATE distribution_rest_bonus_balances
              SET progress_qty = CASE WHEN progress_qty + ? < 0 THEN 0 ELSE progress_qty + ? END
            WHERE customer_id = ? AND product_id = ? AND scheme_id = ?`,
          [delta, delta, app.customer_id, app.product_id, app.scheme_id]);
      }
    }
    await conn.query(
      `UPDATE distribution_scheme_applications
          SET returned_qty = ?, bonus_clawed = ?, last_progress = ?, status = ?
        WHERE id = ?`,
      [target, clawed, progressNew,
        target >= n(app.paid_qty) - 0.0005 && n(app.paid_qty) > 0 ? 'reversed'
          : target > 0 ? 'partially_returned' : 'applied',
        app.id]);
    touched++;
  }
  return touched;
}

async function invoiceSchemeTags(conn, invoiceId) {
  const [rows] = await conn.query(
    `SELECT a.*, s.scheme_number, s.name AS scheme_name, s.buy_qty
       FROM distribution_scheme_applications a
       LEFT JOIN distribution_scheme_declarations s ON s.id = a.scheme_id
      WHERE a.invoice_id = ? ORDER BY a.id`, [invoiceId]);
  return rows.map((a) => ({
    id: Number(a.id), invoice_item_id: a.invoice_item_id ? Number(a.invoice_item_id) : null,
    product_id: a.product_id ? Number(a.product_id) : null,
    scheme_id: a.scheme_id ? Number(a.scheme_id) : null,
    scheme_number: a.scheme_number, scheme_name: a.scheme_name,
    kind: a.kind, rate_source: a.rate_source,
    paid_qty: r3(a.paid_qty), bonus_units: r3(a.bonus_units),
    bonus_clawed: r3(a.bonus_clawed),
    discount_amount: r2(a.discount_amount), bonus_value: r2(a.bonus_value),
    rest_before: r3(a.rest_before), rest_after: r3(a.rest_after),
    buy_qty: r3(a.buy_qty), status: a.status,
    manual_override: Number(a.manual_override || 0) === 1,
    label: a.rate_source === 'manual' ? 'Manual Rate'
      : a.kind === 'bonus'
        ? `${r3(a.bonus_units)} free, rest ${r3(a.rest_after)}/${r3(a.buy_qty)}`
        : `Scheme discount Rs ${r2(a.discount_amount).toFixed(2)}`,
  }));
}

async function priceList(conn, { customerType = null, search = '' } = {}) {
  const ctx = await dist.distributionContext(conn);
  const types = customerType ? [customerType] : ctx.customer_types;
  const where = search ? 'WHERE p.name LIKE ? OR p.product_code LIKE ?' : '';
  const params = search ? [`%${search}%`, `%${search}%`] : [];
  const [products] = await conn.query(
    `SELECT p.*, b.name AS brand_name, c.name AS category_name FROM products p
       LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN categories c ON c.id = p.category_id
      ${where} ORDER BY p.name LIMIT 1000`, params);
  const date = todayStr();
  const rows = [];
  for (const product of products) {
    const packSize = Math.max(1, n(product.pack_size) || 1);
    const defaultPack = r2(n(product.whole_sale_pack_price)
      || n(product.whole_sale_unit_price) * packSize);
    const cells = {};
    for (const type of types) {
      const pseudoCustomer = { id: 0, distribution_customer_type: type };
      const matched = await matchingSchemes(conn, {
        customer: pseudoCustomer, product, date,
      });
      const { selected } = selectSchemes(matched);
      let effective = defaultPack;
      let label = null;
      for (const s of selected) {
        label = `${s.scheme_number} ${schemeOfferLabel(s)}`;
        if (s.kind === 'special_rate') effective = r2(s.special_rate);
        else if (s.kind === 'percent') effective = r2(defaultPack * (1 - n(s.percent) / 100));
        else if (s.kind === 'rs_off') effective = r2(Math.max(0, defaultPack - n(s.rs_off)));
      }
      cells[type] = {
        pack_rate: effective, is_declared: selected.length > 0,
        scheme_label: label,
        rate_source: selected.length ? TIER_SOURCE[selected[0].tier] : 'default',
      };
    }
    rows.push({
      product_id: Number(product.id), product_code: product.product_code,
      product_name: product.name, brand_name: product.brand_name,
      category_name: product.category_name, pack_size: packSize,
      default_pack_rate: defaultPack, cells,
    });
  }
  return { customer_types: types, rows };
}

function priceListCsv(list) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['product_code', 'product_name', 'brand', 'pack_size', 'default_pack_rate',
    ...list.customer_types];
  const lines = [head.map(esc).join(',')];
  for (const r of list.rows) {
    lines.push([r.product_code, r.product_name, r.brand_name, r.pack_size,
      r.default_pack_rate,
      ...list.customer_types.map((t) => r.cells[t]?.pack_rate ?? '')].map(esc).join(','));
  }
  return lines.join('\n');
}

async function restBonusList(conn, { customerId = null } = {}) {
  const where = customerId ? 'WHERE rb.customer_id = ?' : '';
  const params = customerId ? [customerId] : [];
  const [rows] = await conn.query(
    `SELECT rb.*, c.name AS customer_name, c.distribution_customer_type AS customer_type,
            p.name AS product_name, p.pack_size, p.whole_sale_unit_price,
            p.whole_sale_pack_price,
            s.scheme_number, s.name AS scheme_name, s.buy_qty, s.get_qty,
            s.valid_to, s.rest_end_rule, s.company_id, co.name AS company_name
       FROM distribution_rest_bonus_balances rb
       JOIN customers c ON c.id = rb.customer_id
       JOIN products p ON p.id = rb.product_id
       JOIN distribution_scheme_declarations s ON s.id = rb.scheme_id
       LEFT JOIN distribution_companies co ON co.id = s.company_id
      ${where}
      ORDER BY c.name, p.name LIMIT 1000`, params);
  const out = rows.map((r) => {
    const packSize = Math.max(1, n(r.pack_size) || 1);
    const tradeRate = n(r.whole_sale_unit_price) || n(r.whole_sale_pack_price) / packSize;
    const progress = r3(r.progress_qty);
    const owedUnits = r3(r.owed_units);
    const expectedUnits = n(r.buy_qty) > 0
      ? r3(progress / n(r.buy_qty) * n(r.get_qty)) : 0;
    return {
      id: Number(r.id), customer_id: Number(r.customer_id),
      customer_name: r.customer_name, customer_type: r.customer_type,
      product_id: Number(r.product_id), product_name: r.product_name,
      scheme_id: Number(r.scheme_id), scheme_number: r.scheme_number,
      scheme_name: r.scheme_name, company_name: r.company_name,
      company_id: r.company_id ? Number(r.company_id) : null,
      buy_qty: r3(r.buy_qty), get_qty: r3(r.get_qty),
      progress_qty: progress, owed_units: owedUnits,
      expected_free_units: expectedUnits,
      packs_to_go: r3(Math.max(n(r.buy_qty) - progress, 0)),
      liability_value: r2((owedUnits + expectedUnits) * tradeRate),
      valid_to: dateOnly(r.valid_to), rest_end_rule: r.rest_end_rule,
      hint: progress > 0
        ? `${r3(Math.max(n(r.buy_qty) - progress, 0))} more = ${r3(r.get_qty)} free`
        : null,
    };
  }).filter((r) => r.progress_qty > 0 || r.owed_units > 0);
  return {
    rows: out,
    totals: {
      customers: new Set(out.map((r) => r.customer_id)).size,
      owed_units: r3(out.reduce((s, r) => s + r.owed_units + r.expected_free_units, 0)),
      liability_value: r2(out.reduce((s, r) => s + r.liability_value, 0)),
    },
  };
}

// Scheme-end rule for one rest-bonus balance: carry forward (keep),
// expire (write off), or give as discount (customer credit posts once).
async function settleRestBonusEnd(conn, balanceId, user) {
  const [[row]] = await conn.query(
    `SELECT rb.*, s.rest_end_rule, s.buy_qty, s.get_qty, s.scheme_number,
            p.whole_sale_unit_price, p.whole_sale_pack_price, p.pack_size,
            p.name AS product_name
       FROM distribution_rest_bonus_balances rb
       JOIN distribution_scheme_declarations s ON s.id = rb.scheme_id
       JOIN products p ON p.id = rb.product_id
      WHERE rb.id = ? LIMIT 1`, [balanceId]);
  if (!row) fail(404, 'Rest-bonus balance not found');
  const rule = row.rest_end_rule || 'carry_forward';
  if (rule === 'carry_forward') {
    return { id: Number(balanceId), rule, amount: 0, note: 'Carried forward — progress kept.' };
  }
  const packSize = Math.max(1, n(row.pack_size) || 1);
  const tradeRate = n(row.whole_sale_unit_price) || n(row.whole_sale_pack_price) / packSize;
  const expected = n(row.buy_qty) > 0
    ? n(row.progress_qty) / n(row.buy_qty) * n(row.get_qty) : 0;
  const amount = r2((expected + n(row.owed_units)) * tradeRate);
  let paymentId = null;
  if (rule === 'give_discount' && amount > 0) {
    const payment = await paymentsSvc.recordPayment(conn, 'customer', row.customer_id, {
      amount, payment_method: 'credit_note', payment_date: todayStr(),
      notes: `Rest-bonus given as discount — ${row.scheme_number} ${row.product_name}`,
      allocations: [],
    }, user);
    paymentId = Number(payment.id);
  }
  await conn.query(
    'UPDATE distribution_rest_bonus_balances SET progress_qty = 0, owed_units = 0 WHERE id = ?',
    [balanceId]);
  return {
    id: Number(balanceId), rule, amount: rule === 'give_discount' ? amount : 0,
    payment_id: paymentId,
    note: rule === 'expire' ? 'Rest-bonus expired at scheme end.' : 'Rest-bonus given as customer credit.',
  };
}

// ============================ LATE DISCOUNT ============================
async function nextLateDiscountNumber(conn) {
  const [rows] = await conn.query(
    "SELECT document_number FROM distribution_late_discounts WHERE document_number LIKE 'LD-%'");
  let maxSeq = 0;
  for (const r of rows) {
    const m = String(r.document_number).match(/-(\d+)$/);
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  return `LD-${todayStr().slice(0, 4)}-${String(maxSeq + 1).padStart(5, '0')}`;
}

function serializeLateDiscount(row) {
  if (!row) return null;
  return {
    ...row, id: Number(row.id), customer_id: Number(row.customer_id),
    company_id: row.company_id ? Number(row.company_id) : null,
    scheme_id: row.scheme_id ? Number(row.scheme_id) : null,
    discount_date: dateOnly(row.discount_date),
    percent: r2(row.percent), amount: r2(row.amount),
    bonus_units: r3(row.bonus_units),
    payment_id: row.payment_id ? Number(row.payment_id) : null,
    claim_id: row.claim_id ? Number(row.claim_id) : null,
  };
}

async function lateDiscountDetail(conn, id) {
  const [[row]] = await conn.query(
    `SELECT ld.*, c.name AS customer_name, co.name AS company_name,
            s.scheme_number, cl.claim_number
       FROM distribution_late_discounts ld
       JOIN customers c ON c.id = ld.customer_id
       LEFT JOIN distribution_companies co ON co.id = ld.company_id
       LEFT JOIN distribution_scheme_declarations s ON s.id = ld.scheme_id
       LEFT JOIN distribution_claims cl ON cl.id = ld.claim_id
      WHERE ld.id = ? LIMIT 1`, [id]);
  if (!row) return null;
  const [items] = await conn.query(
    `SELECT ldi.*, si.posted_number AS invoice_number, p.name AS product_name
       FROM distribution_late_discount_items ldi
       LEFT JOIN sale_invoices si ON si.id = ldi.invoice_id
       LEFT JOIN products p ON p.id = ldi.product_id
      WHERE ldi.late_discount_id = ? ORDER BY ldi.id`, [id]);
  return {
    ...serializeLateDiscount(row),
    items: items.map((i) => ({
      ...i, id: Number(i.id),
      invoice_id: i.invoice_id ? Number(i.invoice_id) : null,
      base_amount: r2(i.base_amount), amount: r2(i.amount),
      bonus_units: r3(i.bonus_units),
    })),
  };
}

async function postLateDiscountCredit(conn, doc, user) {
  if (doc.payment_id) return doc.payment_id; // never double money
  const payment = await paymentsSvc.recordPayment(conn, 'customer', doc.customer_id, {
    amount: r2(doc.amount), payment_method: 'credit_note',
    payment_date: dateOnly(doc.discount_date) || todayStr(),
    reference: doc.document_number,
    notes: `Late discount ${doc.document_number} — customer credit (invoice untouched)`,
    allocations: [],
  }, user);
  await conn.query(
    `UPDATE distribution_late_discounts
        SET status = 'posted', payment_id = ?, approved_by = ?,
            posted_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [payment.id, user ? user.id : null, doc.id]);
  return Number(payment.id);
}

async function createLateDiscount(conn, body, user) {
  const settings = await loadModule3Settings(conn);
  const customerId = cleanId(body.customer_id);
  if (!customerId || Number.isNaN(customerId)) vfail('customer_id', 'Choose the customer.');
  if (!(await existsRow(conn, 'customers', customerId))) {
    vfail('customer_id', 'The selected customer does not exist.');
  }
  const kind = String(body.kind || 'percent').toLowerCase();
  if (!['percent', 'fixed', 'bonus'].includes(kind)) {
    vfail('kind', 'Late discount kind must be Percent, Fixed Rs or Bonus Units.');
  }
  const companyId = cleanId(body.company_id);
  const schemeId = cleanId(body.scheme_id);
  if (Number.isNaN(companyId)) vfail('company_id', 'The company id is invalid.');
  if (Number.isNaN(schemeId)) vfail('scheme_id', 'The scheme id is invalid.');
  if (companyId && !(await existsRow(conn, 'distribution_companies', companyId))) {
    vfail('company_id', 'The selected company does not exist.');
  }
  const invoiceIds = [...new Set((body.invoice_ids
    || (Array.isArray(body.items) ? body.items.map((i) => i.invoice_id) : []))
    .map((x) => Number(x)).filter(Boolean))];
  if (!invoiceIds.length) vfail('invoice_ids', 'Pick the invoice(s) this late discount belongs to.');
  const items = [];
  let baseTotal = 0;
  for (const invoiceId of invoiceIds) {
    const [[inv]] = await conn.query(
      'SELECT * FROM sale_invoices WHERE id = ? LIMIT 1', [invoiceId]);
    if (!inv) vfail('invoice_ids', `Invoice #${invoiceId} does not exist.`);
    if (Number(inv.customer_id) !== customerId) {
      vfail('invoice_ids', `Invoice ${inv.posted_number} belongs to another customer.`);
    }
    baseTotal = r2(baseTotal + n(inv.total));
    items.push({ invoice_id: invoiceId, base_amount: r2(inv.total) });
  }
  let amount = 0;
  let bonusUnits = r3(body.bonus_units);
  if (kind === 'percent') {
    const percent = r2(body.percent);
    if (!(percent > 0) || percent > 100) vfail('percent', 'Percent must be above 0 and at most 100.');
    amount = r2(baseTotal * percent / 100);
  } else if (kind === 'fixed') {
    amount = r2(body.amount);
    if (!(amount > 0)) vfail('amount', 'Fixed late discount amount must be above zero.');
  } else {
    if (!(bonusUnits > 0)) vfail('bonus_units', 'Bonus units must be above zero.');
    const rate = r2(body.rate);
    if (!(rate > 0)) vfail('rate', 'Write the trade rate per unit so the bonus value is exact.');
    amount = r2(bonusUnits * rate);
  }
  if (amount > baseTotal && kind !== 'bonus') {
    vfail('amount', `Late discount Rs ${amount.toFixed(2)} is more than the invoice total Rs ${baseTotal.toFixed(2)}.`);
  }
  const date = cleanDate(body.discount_date ?? body.date);
  if (!date) vfail('discount_date', 'Discount date is not valid.');
  const number = await nextLateDiscountNumber(conn);
  const needsApproval = settings.late_discount_approval_required;
  const [ins] = await conn.query(
    `INSERT INTO distribution_late_discounts
       (document_number, customer_id, company_id, scheme_id, discount_date, kind,
        percent, amount, bonus_units, status, notes, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
    [number, customerId, companyId, schemeId, date, kind,
      kind === 'percent' ? r2(body.percent) : 0, amount, bonusUnits,
      cleanStr(body.notes, 2000), user ? user.id : null]);
  const docId = ins.insertId;
  for (const it of items) {
    const share = baseTotal > 0 ? r2(amount * it.base_amount / baseTotal) : amount;
    await conn.query(
      `INSERT INTO distribution_late_discount_items
         (late_discount_id, invoice_id, base_amount, amount, bonus_units)
       VALUES (?, ?, ?, ?, ?)`,
      [docId, it.invoice_id, it.base_amount, share,
        items.length === 1 ? bonusUnits : 0]);
  }
  if (!needsApproval) {
    const [[doc]] = await conn.query(
      'SELECT * FROM distribution_late_discounts WHERE id = ? LIMIT 1', [docId]);
    await postLateDiscountCredit(conn, doc, user);
  }
  return lateDiscountDetail(conn, docId);
}

async function approveLateDiscount(conn, id, user) {
  const [[doc]] = await conn.query(
    'SELECT * FROM distribution_late_discounts WHERE id = ? LIMIT 1', [id]);
  if (!doc) fail(404, 'Late discount not found');
  if (doc.status === 'posted') vfail('status', 'Late discount is already posted; credit cannot post twice.');
  if (doc.status === 'rejected') vfail('status', 'Late discount was rejected.');
  await postLateDiscountCredit(conn, doc, user);
  return lateDiscountDetail(conn, id);
}

async function rejectLateDiscount(conn, id, user) {
  const [[doc]] = await conn.query(
    'SELECT * FROM distribution_late_discounts WHERE id = ? LIMIT 1', [id]);
  if (!doc) fail(404, 'Late discount not found');
  if (doc.status === 'posted') vfail('status', 'Posted late discount cannot be rejected; credit already given.');
  await conn.query(
    "UPDATE distribution_late_discounts SET status = 'rejected', approved_by = ? WHERE id = ?",
    [user ? user.id : null, id]);
  return lateDiscountDetail(conn, id);
}

// One-click Module 2 Scheme claim. Receivable tracking only: the
// customer credit already posted once; settlement is separate money.
async function raiseClaimFromLateDiscount(conn, id, body, user) {
  const doc = await lateDiscountDetail(conn, id);
  if (!doc) fail(404, 'Late discount not found');
  if (doc.claim_id) {
    vfail('claim', `Claim ${doc.claim_number || doc.claim_id} is already raised for this late discount.`);
  }
  const companyId = cleanId(body.company_id ?? doc.company_id);
  if (!companyId || Number.isNaN(companyId)) {
    vfail('company_id', 'Choose the company to claim this scheme amount from.');
  }
  const claim = await m2.createClaim(conn, {
    company_id: companyId,
    claim_type: 'Scheme',
    claim_date: todayStr(),
    reference_no: doc.document_number,
    claim_amount: doc.amount,
    expected_amount: doc.amount,
    notes: `Late discount ${doc.document_number} for ${doc.customer_name}`
      + (doc.scheme_number ? ` under ${doc.scheme_number}` : '')
      + '. Customer credit already posted; this claim tracks company recovery only.',
    items: doc.items.map((i) => ({
      product_id: i.product_id, product_name: i.product_name,
      quantity: i.bonus_units || 1,
      rate: i.bonus_units > 0 ? r2(i.amount / i.bonus_units) : i.amount,
      claim_percent: 100,
    })),
  }, user);
  await conn.query(
    'UPDATE distribution_late_discounts SET claim_id = ?, company_id = ? WHERE id = ?',
    [claim.id, companyId, id]);
  return { late_discount: await lateDiscountDetail(conn, id), claim };
}

async function listLateDiscounts(conn, { status = null, customerId = null } = {}) {
  const where = [];
  const params = [];
  if (status) { where.push('ld.status = ?'); params.push(status); }
  if (customerId) { where.push('ld.customer_id = ?'); params.push(customerId); }
  const [rows] = await conn.query(
    `SELECT ld.*, c.name AS customer_name, co.name AS company_name,
            s.scheme_number, cl.claim_number
       FROM distribution_late_discounts ld
       JOIN customers c ON c.id = ld.customer_id
       LEFT JOIN distribution_companies co ON co.id = ld.company_id
       LEFT JOIN distribution_scheme_declarations s ON s.id = ld.scheme_id
       LEFT JOIN distribution_claims cl ON cl.id = ld.claim_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY ld.id DESC LIMIT 500`, params);
  return rows.map(serializeLateDiscount);
}

// ============================ SCHEME REPORT ============================
async function schemeReport(conn, { from = null, to = null, groupBy = 'scheme' } = {}) {
  const fromDate = from ? cleanDate(from, null) : null;
  const toDate = to ? cleanDate(to, null) : null;
  const [apps] = await conn.query(
    `SELECT a.*, s.scheme_number, s.name AS scheme_name, s.company_id,
            co.name AS company_name, c.distribution_customer_type AS customer_type,
            si.date AS invoice_date
       FROM distribution_scheme_applications a
       LEFT JOIN distribution_scheme_declarations s ON s.id = a.scheme_id
       LEFT JOIN distribution_companies co ON co.id = s.company_id
       LEFT JOIN customers c ON c.id = a.customer_id
       LEFT JOIN sale_invoices si ON si.id = a.invoice_id
      WHERE a.status IN ('applied', 'partially_returned')`);
  const [lateRows] = await conn.query(
    `SELECT ld.*, co.name AS company_name, s.scheme_number, s.name AS scheme_name,
            c.distribution_customer_type AS customer_type,
            cl.claim_amount, cl.approved_amount, cl.settled_amount, cl.status AS claim_status
       FROM distribution_late_discounts ld
       LEFT JOIN distribution_companies co ON co.id = ld.company_id
       LEFT JOIN distribution_scheme_declarations s ON s.id = ld.scheme_id
       LEFT JOIN customers c ON c.id = ld.customer_id
       LEFT JOIN distribution_claims cl ON cl.id = ld.claim_id
      WHERE ld.status = 'posted'`);
  const rest = await restBonusList(conn);
  const inRange = (d) => {
    const day = dateOnly(d);
    if (!day) return true;
    if (fromDate && day < fromDate) return false;
    if (toDate && day > toDate) return false;
    return true;
  };
  const keyOf = (schemeId, schemeNumber, schemeName, companyId, companyName, customerType) => {
    if (groupBy === 'company') {
      return { key: companyId ? `company:${companyId}` : 'company:none', label: companyName || 'Not Set', company_id: companyId || null };
    }
    if (groupBy === 'customer_type') {
      return { key: `type:${customerType || 'Not Set'}`, label: customerType || 'Not Set', company_id: companyId || null };
    }
    return {
      key: schemeId ? `scheme:${schemeId}` : 'scheme:manual',
      label: schemeNumber ? `${schemeNumber} — ${schemeName}` : 'Manual / no scheme',
      scheme_id: schemeId || null, company_id: companyId || null,
    };
  };
  const buckets = new Map();
  const bucket = (meta) => {
    if (!buckets.has(meta.key)) {
      buckets.set(meta.key, {
        ...meta, bonus_units: 0, bonus_value: 0, discount_given: 0,
        late_discount: 0, claimed: 0, settled: 0,
        rest_units: 0, rest_value: 0, applications: 0,
      });
    }
    return buckets.get(meta.key);
  };
  for (const a of apps) {
    if (!inRange(a.invoice_date)) continue;
    const b = bucket(keyOf(a.scheme_id, a.scheme_number, a.scheme_name,
      a.company_id, a.company_name, a.customer_type));
    const netBonus = Math.max(0, n(a.bonus_units) - n(a.bonus_clawed));
    const netShare = n(a.paid_qty) > 0
      ? Math.max(0, (n(a.paid_qty) - n(a.returned_qty)) / n(a.paid_qty)) : 1;
    b.bonus_units = r3(b.bonus_units + netBonus);
    b.bonus_value = r2(b.bonus_value + n(a.bonus_value) * (n(a.bonus_units) > 0 ? netBonus / n(a.bonus_units) : 0));
    b.discount_given = r2(b.discount_given + n(a.discount_amount) * netShare);
    b.applications += 1;
  }
  for (const ld of lateRows) {
    if (!inRange(ld.discount_date)) continue;
    const b = bucket(keyOf(ld.scheme_id, ld.scheme_number, ld.scheme_name,
      ld.company_id, ld.company_name, ld.customer_type));
    b.late_discount = r2(b.late_discount + n(ld.amount));
    if (ld.claim_id) {
      b.claimed = r2(b.claimed + n(ld.approved_amount || ld.claim_amount));
      b.settled = r2(b.settled + n(ld.settled_amount));
    }
  }
  for (const r of rest.rows) {
    const b = bucket(keyOf(r.scheme_id, r.scheme_number, r.scheme_name,
      r.company_id, r.company_name, r.customer_type));
    b.rest_units = r3(b.rest_units + r.owed_units + r.expected_free_units);
    b.rest_value = r2(b.rest_value + r.liability_value);
  }
  const rows = [...buckets.values()].map((b) => {
    const schemeCost = r2(b.bonus_value + b.discount_given + b.late_discount);
    return {
      ...b, scheme_cost: schemeCost,
      unclaimed: r2(Math.max(schemeCost - b.claimed, 0)),
      liability: r2(b.rest_value),
    };
  }).sort((a, b) => b.scheme_cost - a.scheme_cost);
  const totals = rows.reduce((t, r) => ({
    bonus_units: r3(t.bonus_units + r.bonus_units),
    bonus_value: r2(t.bonus_value + r.bonus_value),
    discount_given: r2(t.discount_given + r.discount_given),
    late_discount: r2(t.late_discount + r.late_discount),
    scheme_cost: r2(t.scheme_cost + r.scheme_cost),
    claimed: r2(t.claimed + r.claimed),
    settled: r2(t.settled + r.settled),
    unclaimed: r2(t.unclaimed + r.unclaimed),
    rest_units: r3(t.rest_units + r.rest_units),
    rest_value: r2(t.rest_value + r.rest_value),
  }), {
    bonus_units: 0, bonus_value: 0, discount_given: 0, late_discount: 0,
    scheme_cost: 0, claimed: 0, settled: 0, unclaimed: 0, rest_units: 0, rest_value: 0,
  });
  return {
    from: fromDate, to: toDate, group_by: groupBy, rows, totals,
    definitions: 'Bonus Value = free units x trade rate. Scheme Cost = bonus value + discount given + late discount. Liability = rest-bonus units x trade rate.',
  };
}

function schemeReportCsv(report) {
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const cols = ['label', 'bonus_units', 'bonus_value', 'discount_given',
    'late_discount', 'scheme_cost', 'claimed', 'settled', 'unclaimed',
    'rest_units', 'rest_value'];
  const lines = [cols.join(',')];
  for (const r of report.rows) lines.push(cols.map((c) => esc(r[c] ?? '')).join(','));
  lines.push(cols.map((c) => esc(c === 'label' ? 'TOTAL' : (report.totals[c] ?? ''))).join(','));
  return lines.join('\n');
}

async function raiseClaimFromReport(conn, body, user) {
  const companyId = cleanId(body.company_id);
  if (!companyId || Number.isNaN(companyId)) {
    vfail('company_id', 'Choose the company to claim from.');
  }
  const amount = r2(body.amount);
  if (!(amount > 0)) vfail('amount', 'Claim amount must be above zero.');
  const claim = await m2.createClaim(conn, {
    company_id: companyId, claim_type: 'Scheme', claim_date: todayStr(),
    reference_no: cleanStr(body.reference_no, 100),
    claim_amount: amount, expected_amount: amount,
    notes: cleanStr(body.notes, 2000)
      || 'Scheme amount given to customers, claimed from company (Scheme Report).',
    items: [],
  }, user);
  return claim;
}

async function module3Widgets(conn, { today = todayStr() } = {}) {
  const ctx = await dist.distributionContext(conn);
  if (!ctx.entitled || ctx.business_mode === 'retail') {
    return { has_distribution: false, supply: null, rest_bonus: null, attention: [] };
  }
  const board = await supplyBoard(conn, { date: today });
  const rest = await restBonusList(conn);
  const attention = [];
  if (board.totals.pending > 0) {
    attention.push({
      kind: 'gatepass_pending',
      label: `${board.totals.pending} gatepass(es) pending — to collect Rs ${board.totals.to_collect.toFixed(2)}`,
      link: '/distribution/supply',
    });
  }
  const weekAhead = new Date(`${today}T00:00:00Z`);
  weekAhead.setUTCDate(weekAhead.getUTCDate() + 7);
  const [[ending]] = await conn.query(
    `SELECT COUNT(*) AS c FROM distribution_scheme_declarations
      WHERE is_active = 1 AND approval_status = 'approved'
        AND valid_to IS NOT NULL AND valid_to >= ? AND valid_to <= ?`,
    [today, weekAhead.toISOString().slice(0, 10)]).catch(() => [[{ c: 0 }]]);
  const endingCount = Number(ending?.c || 0);
  if (endingCount > 0) {
    attention.push({
      kind: 'scheme_ending',
      label: `${endingCount} scheme(s) ending within 7 days — check rest-bonus`,
      link: '/distribution/schemes?tab=rest',
    });
  }
  return {
    has_distribution: true,
    supply: board.totals,
    rest_bonus: rest.totals,
    attention,
  };
}

module.exports = {
  MODES, REST_END_RULES, MODULE3_SETTINGS_COLUMNS, MODULE3_PERMISSIONS,
  GATEPASS_STATUSES, GATEPASS_LABELS, FREIGHT_BEARERS, FREIGHT_LABELS,
  SCHEME_KINDS, SCHEME_KIND_LABELS, SCHEME_SCOPES, RATE_SOURCES, TABLES,
  module3Settings, loadModule3Settings, ensureModule3Schema,
  _tableDdl: tableDdl, withTx, requireDistributionMode,
  serializeGatepass, gatepassDetail, gatepassCandidates, createGatepass,
  updateGatepassFreight, packGatepass, issueGatepass, outGatepass,
  cancelGatepass, closeGatepass, listGatepasses, supplyBoard,
  listBackorders, cancelBackorder, challanHtml, loadSheetHtml,
  serializeScheme, schemeOfferLabel, createScheme, updateScheme,
  transitionScheme, listSchemes, schemeTier, matchingSchemes,
  selectSchemes, bonusMath, prepareSchemeItems, applySchemePlan,
  reverseSchemeApplications, reverseSchemeForReturn, resyncSchemeForInvoiceReturns,
  invoiceSchemeTags,
  priceList, priceListCsv, restBonusList, settleRestBonusEnd,
  serializeLateDiscount, lateDiscountDetail, createLateDiscount,
  approveLateDiscount, rejectLateDiscount, raiseClaimFromLateDiscount,
  listLateDiscounts, schemeReport, schemeReportCsv, raiseClaimFromReport,
  module3Widgets,
};
