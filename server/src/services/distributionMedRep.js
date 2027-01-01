// Med Rep / Doctor / SPO (Missing-features Module 3, proposal row 3).
// Medical representatives, doctors/clinics, field visits and SPO
// (sales promotion / special purchase) orders for the paid
// Distribution add-on.
//
// MONEY / STOCK RULES (core, test-pinned):
// - Masters, links, visits, sample placeholders and SPO orders post
//   NO money and move NO stock. An SPO is an order, not a sale.
// - Stock + money move exactly once, when an SPO converts into a
//   wholesale sale invoice through the existing POST /api/sale-invoices
//   path (loopback with the caller's own auth, booker precedent), with
//   a stable idempotency key per SPO. Converting again returns the
//   same invoice; a converted SPO cannot be cancelled or edited.
// - SPO totals are the snapshot the rep promised (qty packs x rate,
//   less line discount; bonus packs are free). Conversion sends those
//   exact rates/discounts/bonus and opts out of scheme/trade auto-bonus
//   so invoice total = SPO total, never double-counted in reports:
//   sales/commission read the invoice tags, SPO status reads the order.
// - Visit samples are a LINK PLACEHOLDER only (status pending_link):
//   no stock is deducted until the samples module (Module 12) exists.
//   Nothing here pretends otherwise.
// - Retail is never blocked: the require rep/doctor setting
//   (Off default / Warn / Enforce) touches wholesale invoices only.
// - Commission is an ESTIMATE report (rep % override, else the
//   Settings default), snapshotted onto each tagged invoice; it posts
//   no payable. Paying commission stays a normal expense/payment.
'use strict';

const { pool } = require('../db');
const { todayStr, isCalendarDate } = require('../helpers');
const { buildXlsx } = require('./xlsxWriter');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
const r4 = (v) => Math.round(n(v) * 10000) / 10000;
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
const cleanBool = (v) => (v === true || v === 1 || v === '1'
  || String(v).toLowerCase() === 'true') ? 1 : 0;
const normalizeName = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();

const REQUIRE_MODES = ['off', 'warn', 'enforce'];
const SPO_STATUSES = ['draft', 'confirmed', 'cancelled', 'converted'];
const SAMPLE_STATUSES = ['pending_link'];
const MEDREP_PERMISSIONS = [
  'distribution.medrep',
  'distribution.medrep.view',
  'distribution.medrep.manage',
  'distribution.medrep.convert',
];
const MEDREP_SETTINGS_COLUMNS = [
  ['distribution_medrep_commission_percent', isSqlite
    ? 'NUMERIC(5,2) NOT NULL DEFAULT 0' : 'DECIMAL(5,2) NOT NULL DEFAULT 0'],
  ['distribution_require_medrep_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
];

function normalizeRequireMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return REQUIRE_MODES.includes(v) ? v : 'off';
}
function normalizeCommission(raw, fallback = null) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const x = Number(raw);
  return Number.isFinite(x) && x >= 0 && x <= 100 ? r2(x) : NaN;
}
// Pure require rep/doctor gate. Retail never blocked/warned; wholesale
// in a distribution mode: Enforce blocks when rep or doctor is
// missing, Warn only reports, Off is silent.
function medrepGateDecision({ businessMode, saleType, mode, medRepId = null, doctorId = null }) {
  const m = normalizeRequireMode(mode);
  const applies = ['distribution', 'both'].includes(businessMode) && saleType === 'wholesale';
  const problems = [];
  if (!medRepId) problems.push('med_rep_missing');
  if (!doctorId) problems.push('doctor_missing');
  return {
    applies,
    mode: m,
    problems: applies ? problems : [],
    blocked: applies && m === 'enforce' && problems.length > 0,
    warned: applies && m === 'warn' && problems.length > 0,
  };
}
// Pure SPO line maths: paid packs x pack rate, less line discount %.
// Bonus packs are free (stock only, at conversion). Totals are the
// snapshot; conversion must reproduce them on the invoice.
function spoLineTotals(line) {
  const qtyPacks = Math.max(0, n(line.qty_packs));
  const rate = Math.max(0, n(line.rate_pack));
  const discPct = Math.min(100, Math.max(0, n(line.discount_percent)));
  const gross = r2(qtyPacks * rate);
  const discount = r2((gross * discPct) / 100);
  return { gross, discount, net: r2(gross - discount) };
}
function spoTotals(lines) {
  let subtotal = 0; let discount = 0; let total = 0;
  for (const line of lines || []) {
    const t = spoLineTotals(line);
    subtotal = r2(subtotal + t.gross);
    discount = r2(discount + t.discount);
    total = r2(total + t.net);
  }
  return { subtotal, discount_total: discount, total };
}
function commissionEstimate(salesTotal, percent) {
  return r2((n(salesTotal) * Math.max(0, n(percent))) / 100);
}

// ---- Schema (runtime ensure; migration files are the record) ----
function tableDdl() {
  const id = isSqlite
    ? 'id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL'
    : 'id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY';
  const ref = isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL';
  const refReq = isSqlite ? 'INTEGER NOT NULL' : 'BIGINT UNSIGNED NOT NULL';
  const money = isSqlite ? 'NUMERIC(14,2)' : 'DECIMAL(14,2)';
  const pct = isSqlite ? 'NUMERIC(5,2)' : 'DECIMAL(5,2)';
  const qty = isSqlite ? 'NUMERIC(12,3)' : 'DECIMAL(12,3)';
  const date = isSqlite ? 'TEXT NULL' : 'DATE NULL';
  const ts = isSqlite
    ? 'created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP'
    : 'created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP';
  const engine = isSqlite ? '' : ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';
  const fk = (name, col, table, onDelete = 'SET NULL') =>
    `CONSTRAINT ${name} FOREIGN KEY (${col}) REFERENCES ${table} (id) ON DELETE ${onDelete}`;
  return [
    `CREATE TABLE IF NOT EXISTS distribution_med_reps (
      ${id}, name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
      phone VARCHAR(60) NULL, company_id ${ref}, territory VARCHAR(255) NULL,
      zone_id ${ref}, block_id ${ref}, town_id ${ref},
      commission_percent ${pct} NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1, notes TEXT NULL, ${ts},
      ${fk('dist_medrep_company_fk', 'company_id', 'distribution_companies')},
      ${fk('dist_medrep_zone_fk', 'zone_id', 'distribution_zones')},
      ${fk('dist_medrep_block_fk', 'block_id', 'distribution_blocks')},
      ${fk('dist_medrep_town_fk', 'town_id', 'distribution_towns')}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS distribution_doctors (
      ${id}, name VARCHAR(255) NOT NULL, clinic VARCHAR(255) NULL,
      phone VARCHAR(60) NULL, pmdc_no VARCHAR(100) NULL,
      town_id ${ref}, zone_id ${ref}, block_id ${ref},
      is_active TINYINT(1) NOT NULL DEFAULT 1, notes TEXT NULL, ${ts},
      ${fk('dist_doctor_town_fk', 'town_id', 'distribution_towns')},
      ${fk('dist_doctor_zone_fk', 'zone_id', 'distribution_zones')},
      ${fk('dist_doctor_block_fk', 'block_id', 'distribution_blocks')}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS distribution_doctor_customers (
      doctor_id ${refReq}, customer_id ${refReq},
      created_at ${isSqlite ? 'TEXT NULL DEFAULT CURRENT_TIMESTAMP' : 'DATETIME NULL DEFAULT CURRENT_TIMESTAMP'},
      PRIMARY KEY (doctor_id, customer_id),
      ${fk('dist_dc_doctor_fk', 'doctor_id', 'distribution_doctors', 'CASCADE')},
      ${fk('dist_dc_customer_fk', 'customer_id', 'customers', 'CASCADE')}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS distribution_doctor_companies (
      doctor_id ${refReq}, company_id ${refReq},
      created_at ${isSqlite ? 'TEXT NULL DEFAULT CURRENT_TIMESTAMP' : 'DATETIME NULL DEFAULT CURRENT_TIMESTAMP'},
      PRIMARY KEY (doctor_id, company_id),
      ${fk('dist_dco_doctor_fk', 'doctor_id', 'distribution_doctors', 'CASCADE')},
      ${fk('dist_dco_company_fk', 'company_id', 'distribution_companies', 'CASCADE')}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS distribution_doctor_reps (
      doctor_id ${refReq}, med_rep_id ${refReq},
      created_at ${isSqlite ? 'TEXT NULL DEFAULT CURRENT_TIMESTAMP' : 'DATETIME NULL DEFAULT CURRENT_TIMESTAMP'},
      PRIMARY KEY (doctor_id, med_rep_id),
      ${fk('dist_dr_doctor_fk', 'doctor_id', 'distribution_doctors', 'CASCADE')},
      ${fk('dist_dr_rep_fk', 'med_rep_id', 'distribution_med_reps', 'CASCADE')}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS distribution_med_visits (
      ${id}, visit_date ${date}, med_rep_id ${ref}, doctor_id ${ref},
      customer_id ${ref}, purpose VARCHAR(255) NULL, outcome TEXT NULL,
      next_visit_date ${date}, notes TEXT NULL, created_by ${ref}, ${ts},
      ${fk('dist_visit_rep_fk', 'med_rep_id', 'distribution_med_reps')},
      ${fk('dist_visit_doctor_fk', 'doctor_id', 'distribution_doctors')},
      ${fk('dist_visit_customer_fk', 'customer_id', 'customers')}
    )${engine}`,
    // Samples placeholder: recorded for the visit, status pending_link.
    // NO stock column moves here; Module 12 will link real sample stock.
    `CREATE TABLE IF NOT EXISTS distribution_visit_samples (
      ${id}, visit_id ${refReq}, product_id ${ref},
      product_name VARCHAR(255) NOT NULL, qty ${qty} NOT NULL DEFAULT 0,
      batch_number VARCHAR(100) NULL, expiry_date ${date},
      status VARCHAR(32) NOT NULL DEFAULT 'pending_link', notes TEXT NULL, ${ts},
      ${fk('dist_sample_visit_fk', 'visit_id', 'distribution_med_visits', 'CASCADE')},
      ${fk('dist_sample_product_fk', 'product_id', 'products')}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS distribution_spo_orders (
      ${id}, spo_number VARCHAR(32) NULL, order_date ${date},
      customer_id ${refReq}, doctor_id ${ref}, med_rep_id ${ref},
      company_id ${ref}, status VARCHAR(16) NOT NULL DEFAULT 'draft',
      subtotal ${money} NOT NULL DEFAULT 0,
      discount_total ${money} NOT NULL DEFAULT 0,
      total ${money} NOT NULL DEFAULT 0, notes TEXT NULL,
      sale_invoice_id ${ref}, converted_at ${isSqlite ? 'TEXT NULL' : 'DATETIME NULL'},
      converted_by ${ref}, created_by ${ref}, ${ts},
      ${isSqlite ? 'CONSTRAINT dist_spo_number_unique UNIQUE (spo_number),' : 'UNIQUE KEY dist_spo_number_unique (spo_number),'}
      ${fk('dist_spo_customer_fk', 'customer_id', 'customers', 'RESTRICT')},
      ${fk('dist_spo_doctor_fk', 'doctor_id', 'distribution_doctors')},
      ${fk('dist_spo_rep_fk', 'med_rep_id', 'distribution_med_reps')},
      ${fk('dist_spo_company_fk', 'company_id', 'distribution_companies')},
      ${fk('dist_spo_invoice_fk', 'sale_invoice_id', 'sale_invoices')}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS distribution_spo_lines (
      ${id}, spo_id ${refReq}, product_id ${refReq},
      product_name VARCHAR(255) NOT NULL,
      pack_size INT NOT NULL DEFAULT 1,
      qty_packs ${qty} NOT NULL DEFAULT 0,
      bonus_packs ${qty} NOT NULL DEFAULT 0,
      rate_pack ${money} NOT NULL DEFAULT 0,
      discount_percent ${pct} NOT NULL DEFAULT 0,
      batch_number VARCHAR(100) NULL, expiry_date ${date},
      gross ${money} NOT NULL DEFAULT 0,
      discount_amount ${money} NOT NULL DEFAULT 0,
      net ${money} NOT NULL DEFAULT 0, ${ts},
      ${fk('dist_spoline_spo_fk', 'spo_id', 'distribution_spo_orders', 'CASCADE')},
      ${fk('dist_spoline_product_fk', 'product_id', 'products', 'RESTRICT')}
    )${engine}`,
    `CREATE TABLE IF NOT EXISTS distribution_medrep_audit (
      ${id}, entity_type VARCHAR(40) NOT NULL, entity_id ${ref},
      action VARCHAR(40) NOT NULL, detail_json TEXT NULL, user_id ${ref},
      created_at ${isSqlite ? 'TEXT NULL DEFAULT CURRENT_TIMESTAMP' : 'DATETIME NULL DEFAULT CURRENT_TIMESTAMP'}
    )${engine}`,
    ...(isSqlite ? [
      'CREATE INDEX IF NOT EXISTS idx_dist_medrep_company ON distribution_med_reps (company_id)',
      'CREATE INDEX IF NOT EXISTS idx_dist_doctor_town ON distribution_doctors (town_id)',
      'CREATE INDEX IF NOT EXISTS idx_dist_visit_date ON distribution_med_visits (visit_date, med_rep_id)',
      'CREATE INDEX IF NOT EXISTS idx_dist_spo_status ON distribution_spo_orders (status, order_date)',
      'CREATE INDEX IF NOT EXISTS idx_dist_spo_customer ON distribution_spo_orders (customer_id)',
      'CREATE INDEX IF NOT EXISTS idx_dist_spoline_spo ON distribution_spo_lines (spo_id)',
    ] : []),
  ];
}
const refCol = () => (isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL');
const EXTRA_COLUMNS = {
  // Sale invoice tags + name/rate snapshots (history never rewrites).
  // distribution_doctor_id is NOT sale_invoices.doctor_id (that is the
  // retail prescription doctor) — separate on purpose.
  sale_invoices: [
    ['distribution_med_rep_id', refCol()],
    ['distribution_med_rep_name', 'VARCHAR(255) NULL'],
    ['distribution_doctor_id', refCol()],
    ['distribution_doctor_name', 'VARCHAR(255) NULL'],
    ['distribution_spo_id', refCol()],
    ['distribution_spo_number', 'VARCHAR(32) NULL'],
    ['distribution_company_id', refCol()],
    ['distribution_company_name', 'VARCHAR(255) NULL'],
    ['distribution_commission_percent', isSqlite ? 'NUMERIC(5,2) NULL' : 'DECIMAL(5,2) NULL'],
  ],
  settings: MEDREP_SETTINGS_COLUMNS,
};

let schemaReady = null;
function ensureMedRepSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      // Companies/towns/zones/blocks are FK targets: make sure the
      // earlier distribution schemas exist first (lazy requires).
      try { await require('./distribution').ensureDistributionSchema(); } catch (_) { /* backstop */ }
      for (const ddl of tableDdl()) {
        try { await pool.query(ddl); } catch (_) { /* migrator backstop */ }
      }
      for (const [table, cols] of Object.entries(EXTRA_COLUMNS)) {
        try {
          const [existing] = await pool.query(`SHOW COLUMNS FROM ${table}`);
          const have = new Set(existing.map((c) => c.Field));
          for (const [col, def] of cols) {
            if (!have.has(col)) {
              try { await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${def}`); } catch (_) { /* backstop */ }
            }
          }
        } catch (_) { /* table absent on a bare DB */ }
      }
      for (const name of MEDREP_PERMISSIONS) {
        try {
          await pool.query(
            "INSERT IGNORE INTO permissions (name, guard_name) VALUES (?, 'sanctum')", [name]);
        } catch (_) { /* permissions absent on bare DB */ }
      }
      try {
        await pool.query(
          `INSERT IGNORE INTO role_has_permissions (permission_id, role_id)
           SELECT p.id, r.id FROM permissions p, roles r
            WHERE p.guard_name = 'sanctum' AND r.guard_name = 'sanctum'
              AND r.name IN ('Admin', 'admin', 'super-admin')
              AND p.name IN (${MEDREP_PERMISSIONS.map(() => '?').join(', ')})`,
          MEDREP_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

async function audit(conn, { entityType, entityId = null, action, detail = null, userId = null }) {
  try {
    await conn.query(
      `INSERT INTO distribution_medrep_audit (entity_type, entity_id, action, detail_json, user_id)
       VALUES (?, ?, ?, ?, ?)`,
      [entityType, entityId, action, detail ? JSON.stringify(detail) : null, userId]);
  } catch (_) { /* audit never blocks the save */ }
}

async function medrepSettings(conn = pool) {
  let row = {};
  try {
    const [rows] = await conn.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    row = rows[0] || {};
  } catch (_) { row = {}; }
  const commission = normalizeCommission(row.distribution_medrep_commission_percent, 0);
  return {
    commission_percent: Number.isNaN(commission) ? 0 : commission,
    require_mode: normalizeRequireMode(row.distribution_require_medrep_mode),
  };
}

async function existsRow(conn, table, id) {
  if (!id) return true;
  const [rows] = await conn.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [id]);
  return rows.length > 0;
}
async function refField(conn, body, field, table, label, data) {
  if (body[field] === undefined) return;
  data[field] = cleanId(body[field]);
  if (Number.isNaN(data[field])) vfail(field, `The ${label} must be a valid id.`);
  if (!(await existsRow(conn, table, data[field]))) {
    vfail(field, `The selected ${label} does not exist.`);
  }
}
async function idListField(conn, body, field, table, label) {
  if (body[field] === undefined) return undefined;
  const raw = Array.isArray(body[field]) ? body[field] : [body[field]];
  const ids = [...new Set(raw.map((v) => cleanId(v && typeof v === 'object' ? v.id : v))
    .filter((v) => v !== null))];
  if (ids.some((v) => Number.isNaN(v))) vfail(field, `Every ${label} must be a valid id.`);
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await existsRow(conn, table, id))) vfail(field, `The selected ${label} does not exist.`);
  }
  return ids;
}

// ---- Med reps ----
function shapeRep(r) {
  if (!r) return null;
  return {
    ...r,
    id: Number(r.id),
    company_id: r.company_id ? Number(r.company_id) : null,
    zone_id: r.zone_id ? Number(r.zone_id) : null,
    block_id: r.block_id ? Number(r.block_id) : null,
    town_id: r.town_id ? Number(r.town_id) : null,
    commission_percent: r.commission_percent === null || r.commission_percent === undefined
      ? null : r2(r.commission_percent),
    is_active: Number(r.is_active ?? 1),
    doctors_count: Number(r.doctors_count || 0),
    visits_count: Number(r.visits_count || 0),
    spo_count: Number(r.spo_count || 0),
  };
}
const REP_SELECT = `SELECT r.*, co.name AS company_name, z.name AS zone_name,
    b.name AS block_name, t.name AS town_name,
    (SELECT COUNT(*) FROM distribution_doctor_reps dr WHERE dr.med_rep_id = r.id) AS doctors_count,
    (SELECT COUNT(*) FROM distribution_med_visits v WHERE v.med_rep_id = r.id) AS visits_count,
    (SELECT COUNT(*) FROM distribution_spo_orders s WHERE s.med_rep_id = r.id) AS spo_count
  FROM distribution_med_reps r
  LEFT JOIN distribution_companies co ON co.id = r.company_id
  LEFT JOIN distribution_zones z ON z.id = r.zone_id
  LEFT JOIN distribution_blocks b ON b.id = r.block_id
  LEFT JOIN distribution_towns t ON t.id = r.town_id`;
async function repRow(conn, id) {
  const [rows] = await conn.query(`${REP_SELECT} WHERE r.id = ? LIMIT 1`, [id]);
  return rows.length ? shapeRep(rows[0]) : null;
}
async function listReps(conn, { search = '', companyId = null, activeOnly = false } = {}) {
  const where = []; const params = [];
  if (search) {
    where.push('(LOWER(r.name) LIKE ? OR LOWER(COALESCE(r.code, \'\')) LIKE ? OR COALESCE(r.phone, \'\') LIKE ?)');
    const pat = `%${search.toLowerCase()}%`;
    params.push(pat, pat, `%${search}%`);
  }
  if (companyId) { where.push('r.company_id = ?'); params.push(companyId); }
  if (activeOnly) where.push('r.is_active = 1');
  const [rows] = await conn.query(
    `${REP_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.name LIMIT 1000`,
    params);
  return rows.map(shapeRep);
}
async function validateRep(conn, body, excludeId = null) {
  const data = {};
  if (body.name !== undefined) {
    data.name = cleanStr(body.name);
    if (!data.name) vfail('name', 'The med rep name is required.');
  }
  if (body.code !== undefined) {
    data.code = cleanStr(body.code, 50);
    if (data.code) {
      const [dup] = await conn.query(
        `SELECT id FROM distribution_med_reps WHERE LOWER(TRIM(code)) = LOWER(?)
          ${excludeId ? 'AND id != ?' : ''} LIMIT 1`,
        excludeId ? [data.code, excludeId] : [data.code]);
      if (dup.length) vfail('code', 'A med rep with this code already exists.');
    }
  }
  if (body.phone !== undefined) data.phone = cleanStr(body.phone, 60);
  if (body.territory !== undefined) data.territory = cleanStr(body.territory);
  if (body.notes !== undefined) data.notes = cleanStr(body.notes, 2000);
  if (body.commission_percent !== undefined) {
    data.commission_percent = normalizeCommission(body.commission_percent, null);
    if (Number.isNaN(data.commission_percent)) {
      vfail('commission_percent', 'Commission % must be between 0 and 100, or empty to use the Settings default.');
    }
  }
  if (body.is_active !== undefined) data.is_active = cleanBool(body.is_active);
  await refField(conn, body, 'company_id', 'distribution_companies', 'company', data);
  await refField(conn, body, 'zone_id', 'distribution_zones', 'zone', data);
  await refField(conn, body, 'block_id', 'distribution_blocks', 'block', data);
  await refField(conn, body, 'town_id', 'distribution_towns', 'town', data);
  return data;
}
async function createRep(conn, body, user) {
  if (!cleanStr(body?.name)) vfail('name', 'The med rep name is required.');
  const data = await validateRep(conn, body || {});
  const fields = Object.keys(data);
  const [ins] = await conn.query(
    `INSERT INTO distribution_med_reps (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
    fields.map((f) => data[f]));
  const row = await repRow(conn, ins.insertId);
  await audit(conn, { entityType: 'med_rep', entityId: row.id, action: 'created', detail: { name: row.name }, userId: user?.id });
  return row;
}
async function updateRep(conn, id, body, user) {
  const before = await repRow(conn, id);
  if (!before) fail(404, 'Med rep not found');
  const data = await validateRep(conn, body || {}, Number(id));
  const fields = Object.keys(data);
  if (fields.length) {
    await conn.query(
      `UPDATE distribution_med_reps SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
      [...fields.map((f) => data[f]), id]);
  }
  const row = await repRow(conn, id);
  await audit(conn, { entityType: 'med_rep', entityId: Number(id), action: 'updated', userId: user?.id });
  return row;
}
async function deleteRep(conn, id, user) {
  const before = await repRow(conn, id);
  if (!before) fail(404, 'Med rep not found');
  const [[refs]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM distribution_med_visits WHERE med_rep_id = ?)
          + (SELECT COUNT(*) FROM distribution_spo_orders WHERE med_rep_id = ?)
          + (SELECT COUNT(*) FROM sale_invoices WHERE distribution_med_rep_id = ?) AS n`,
    [id, id, id]).catch(() => [[{ n: 0 }]]);
  if (Number(refs.n) > 0) {
    vfail('id', 'Cannot delete: visits, SPO orders or invoices use this med rep. Mark inactive instead.');
  }
  await conn.query('DELETE FROM distribution_med_reps WHERE id = ?', [id]);
  await audit(conn, { entityType: 'med_rep', entityId: Number(id), action: 'deleted', detail: { name: before.name }, userId: user?.id });
}

// ---- Doctors ----
function shapeDoctor(r, links = {}) {
  if (!r) return null;
  return {
    ...r,
    id: Number(r.id),
    town_id: r.town_id ? Number(r.town_id) : null,
    zone_id: r.zone_id ? Number(r.zone_id) : null,
    block_id: r.block_id ? Number(r.block_id) : null,
    is_active: Number(r.is_active ?? 1),
    customers_count: Number(r.customers_count || 0),
    companies_count: Number(r.companies_count || 0),
    reps_count: Number(r.reps_count || 0),
    visits_count: Number(r.visits_count || 0),
    spo_count: Number(r.spo_count || 0),
    customer_ids: links.customer_ids || [],
    company_ids: links.company_ids || [],
    med_rep_ids: links.med_rep_ids || [],
    customers: links.customers || [],
    companies: links.companies || [],
    med_reps: links.med_reps || [],
  };
}
const DOCTOR_SELECT = `SELECT d.*, t.name AS town_name, z.name AS zone_name,
    b.name AS block_name,
    (SELECT COUNT(*) FROM distribution_doctor_customers dc WHERE dc.doctor_id = d.id) AS customers_count,
    (SELECT COUNT(*) FROM distribution_doctor_companies dco WHERE dco.doctor_id = d.id) AS companies_count,
    (SELECT COUNT(*) FROM distribution_doctor_reps dr WHERE dr.doctor_id = d.id) AS reps_count,
    (SELECT COUNT(*) FROM distribution_med_visits v WHERE v.doctor_id = d.id) AS visits_count,
    (SELECT COUNT(*) FROM distribution_spo_orders s WHERE s.doctor_id = d.id) AS spo_count
  FROM distribution_doctors d
  LEFT JOIN distribution_towns t ON t.id = d.town_id
  LEFT JOIN distribution_zones z ON z.id = d.zone_id
  LEFT JOIN distribution_blocks b ON b.id = d.block_id`;
async function doctorLinks(conn, doctorId) {
  const [customers] = await conn.query(
    `SELECT c.id, c.name FROM distribution_doctor_customers dc
      JOIN customers c ON c.id = dc.customer_id WHERE dc.doctor_id = ? ORDER BY c.name`,
    [doctorId]);
  const [companies] = await conn.query(
    `SELECT co.id, co.name FROM distribution_doctor_companies dco
      JOIN distribution_companies co ON co.id = dco.company_id
      WHERE dco.doctor_id = ? ORDER BY co.name`, [doctorId]);
  const [reps] = await conn.query(
    `SELECT r.id, r.name FROM distribution_doctor_reps dr
      JOIN distribution_med_reps r ON r.id = dr.med_rep_id
      WHERE dr.doctor_id = ? ORDER BY r.name`, [doctorId]);
  const slim = (rows) => rows.map((r) => ({ id: Number(r.id), name: r.name }));
  return {
    customers: slim(customers), companies: slim(companies), med_reps: slim(reps),
    customer_ids: customers.map((r) => Number(r.id)),
    company_ids: companies.map((r) => Number(r.id)),
    med_rep_ids: reps.map((r) => Number(r.id)),
  };
}
async function doctorRow(conn, id) {
  const [rows] = await conn.query(`${DOCTOR_SELECT} WHERE d.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  return shapeDoctor(rows[0], await doctorLinks(conn, id));
}
async function listDoctors(conn, { search = '', townId = null, activeOnly = false } = {}) {
  const where = []; const params = [];
  if (search) {
    where.push('(LOWER(d.name) LIKE ? OR LOWER(COALESCE(d.clinic, \'\')) LIKE ? OR COALESCE(d.phone, \'\') LIKE ? OR LOWER(COALESCE(d.pmdc_no, \'\')) LIKE ?)');
    const pat = `%${search.toLowerCase()}%`;
    params.push(pat, pat, `%${search}%`, pat);
  }
  if (townId) { where.push('d.town_id = ?'); params.push(townId); }
  if (activeOnly) where.push('d.is_active = 1');
  const [rows] = await conn.query(
    `${DOCTOR_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY d.name LIMIT 1000`,
    params);
  const out = [];
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    out.push(shapeDoctor(r, await doctorLinks(conn, r.id)));
  }
  return out;
}
async function validateDoctor(conn, body, excludeId = null) {
  const data = {};
  if (body.name !== undefined) {
    data.name = cleanStr(body.name);
    if (!data.name) vfail('name', 'The doctor name is required.');
  }
  if (body.clinic !== undefined) data.clinic = cleanStr(body.clinic);
  if (body.phone !== undefined) data.phone = cleanStr(body.phone, 60);
  if (body.pmdc_no !== undefined) {
    data.pmdc_no = cleanStr(body.pmdc_no, 100);
    if (data.pmdc_no) {
      const [dup] = await conn.query(
        `SELECT id FROM distribution_doctors WHERE LOWER(TRIM(pmdc_no)) = LOWER(?)
          ${excludeId ? 'AND id != ?' : ''} LIMIT 1`,
        excludeId ? [data.pmdc_no, excludeId] : [data.pmdc_no]);
      if (dup.length) vfail('pmdc_no', 'A doctor with this PMDC number already exists.');
    }
  }
  if (body.notes !== undefined) data.notes = cleanStr(body.notes, 2000);
  if (body.is_active !== undefined) data.is_active = cleanBool(body.is_active);
  await refField(conn, body, 'town_id', 'distribution_towns', 'town', data);
  await refField(conn, body, 'zone_id', 'distribution_zones', 'zone', data);
  await refField(conn, body, 'block_id', 'distribution_blocks', 'block', data);
  return data;
}
async function syncDoctorLinks(conn, doctorId, body) {
  const sets = [
    ['customer_ids', 'distribution_doctor_customers', 'customer_id', 'customers', 'customer'],
    ['company_ids', 'distribution_doctor_companies', 'company_id', 'distribution_companies', 'company'],
    ['med_rep_ids', 'distribution_doctor_reps', 'med_rep_id', 'distribution_med_reps', 'med rep'],
  ];
  for (const [field, table, col, refTable, label] of sets) {
    const ids = await idListField(conn, body, field, refTable, label);
    if (ids === undefined) continue;
    // eslint-disable-next-line no-await-in-loop
    await conn.query(`DELETE FROM ${table} WHERE doctor_id = ?`, [doctorId]);
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      await conn.query(
        `INSERT IGNORE INTO ${table} (doctor_id, ${col}) VALUES (?, ?)`, [doctorId, id]);
    }
  }
}
async function createDoctor(conn, body, user) {
  if (!cleanStr(body?.name)) vfail('name', 'The doctor name is required.');
  const data = await validateDoctor(conn, body || {});
  const fields = Object.keys(data);
  const [ins] = await conn.query(
    `INSERT INTO distribution_doctors (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
    fields.map((f) => data[f]));
  await syncDoctorLinks(conn, ins.insertId, body || {});
  const row = await doctorRow(conn, ins.insertId);
  await audit(conn, { entityType: 'doctor', entityId: row.id, action: 'created', detail: { name: row.name }, userId: user?.id });
  return row;
}
async function updateDoctor(conn, id, body, user) {
  const before = await doctorRow(conn, id);
  if (!before) fail(404, 'Doctor not found');
  const data = await validateDoctor(conn, body || {}, Number(id));
  const fields = Object.keys(data);
  if (fields.length) {
    await conn.query(
      `UPDATE distribution_doctors SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
      [...fields.map((f) => data[f]), id]);
  }
  await syncDoctorLinks(conn, id, body || {});
  const row = await doctorRow(conn, id);
  await audit(conn, { entityType: 'doctor', entityId: Number(id), action: 'updated', userId: user?.id });
  return row;
}
async function deleteDoctor(conn, id, user) {
  const before = await doctorRow(conn, id);
  if (!before) fail(404, 'Doctor not found');
  const [[refs]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM distribution_med_visits WHERE doctor_id = ?)
          + (SELECT COUNT(*) FROM distribution_spo_orders WHERE doctor_id = ?)
          + (SELECT COUNT(*) FROM sale_invoices WHERE distribution_doctor_id = ?) AS n`,
    [id, id, id]).catch(() => [[{ n: 0 }]]);
  if (Number(refs.n) > 0) {
    vfail('id', 'Cannot delete: visits, SPO orders or invoices use this doctor. Mark inactive instead.');
  }
  await conn.query('DELETE FROM distribution_doctors WHERE id = ?', [id]);
  await audit(conn, { entityType: 'doctor', entityId: Number(id), action: 'deleted', detail: { name: before.name }, userId: user?.id });
}

// ---- Visits (+ sample placeholders) ----
function shapeSample(r) {
  return {
    ...r, id: Number(r.id), visit_id: Number(r.visit_id),
    product_id: r.product_id ? Number(r.product_id) : null,
    qty: n(r.qty), expiry_date: dateOnly(r.expiry_date),
    status: r.status || 'pending_link',
    stock_deducted: false,
  };
}
function shapeVisit(r, samples = []) {
  return {
    ...r, id: Number(r.id),
    visit_date: dateOnly(r.visit_date),
    next_visit_date: dateOnly(r.next_visit_date),
    med_rep_id: r.med_rep_id ? Number(r.med_rep_id) : null,
    doctor_id: r.doctor_id ? Number(r.doctor_id) : null,
    customer_id: r.customer_id ? Number(r.customer_id) : null,
    samples,
    samples_note: samples.length
      ? 'Samples recorded only — no stock deducted until the Samples module links them.'
      : null,
  };
}
const VISIT_SELECT = `SELECT v.*, r.name AS med_rep_name, d.name AS doctor_name,
    d.clinic AS doctor_clinic, c.name AS customer_name
  FROM distribution_med_visits v
  LEFT JOIN distribution_med_reps r ON r.id = v.med_rep_id
  LEFT JOIN distribution_doctors d ON d.id = v.doctor_id
  LEFT JOIN customers c ON c.id = v.customer_id`;
async function visitSamples(conn, visitId) {
  const [rows] = await conn.query(
    'SELECT * FROM distribution_visit_samples WHERE visit_id = ? ORDER BY id', [visitId]);
  return rows.map(shapeSample);
}
async function visitRow(conn, id) {
  const [rows] = await conn.query(`${VISIT_SELECT} WHERE v.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  return shapeVisit(rows[0], await visitSamples(conn, id));
}
async function listVisits(conn, { from = null, to = null, medRepId = null, doctorId = null, customerId = null } = {}) {
  const where = []; const params = [];
  if (from) { where.push('v.visit_date >= ?'); params.push(from); }
  if (to) { where.push('v.visit_date <= ?'); params.push(to); }
  if (medRepId) { where.push('v.med_rep_id = ?'); params.push(medRepId); }
  if (doctorId) { where.push('v.doctor_id = ?'); params.push(doctorId); }
  if (customerId) { where.push('v.customer_id = ?'); params.push(customerId); }
  const [rows] = await conn.query(
    `${VISIT_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY v.visit_date DESC, v.id DESC LIMIT 1000`, params);
  const out = [];
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    out.push(shapeVisit(r, await visitSamples(conn, r.id)));
  }
  return out;
}
async function validateSamples(conn, raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) vfail('samples', 'Samples must be a list.');
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const s = raw[i] || {};
    const productId = cleanId(s.product_id);
    if (Number.isNaN(productId)) vfail(`samples.${i}.product_id`, 'The sample product must be a valid id.');
    let productName = cleanStr(s.product_name);
    if (productId) {
      // eslint-disable-next-line no-await-in-loop
      const [prows] = await conn.query('SELECT id, name FROM products WHERE id = ? LIMIT 1', [productId]);
      if (!prows.length) vfail(`samples.${i}.product_id`, 'The selected sample product does not exist.');
      if (!productName) productName = prows[0].name;
    }
    if (!productName) vfail(`samples.${i}.product_name`, 'Write the sample product name (or pick a product).');
    const qty = n(s.qty);
    if (!(qty > 0)) vfail(`samples.${i}.qty`, 'Sample quantity must be more than 0.');
    const expiry = s.expiry_date ? cleanDate(s.expiry_date, null) : null;
    if (s.expiry_date && !expiry) vfail(`samples.${i}.expiry_date`, 'Sample expiry must be a valid date.');
    out.push({
      product_id: productId, product_name: productName, qty,
      batch_number: cleanStr(s.batch_number, 100), expiry_date: expiry,
      // Placeholder only — a caller cannot mark samples as stock-linked.
      status: 'pending_link', notes: cleanStr(s.notes, 1000),
    });
  }
  return out;
}
async function validateVisit(conn, body) {
  const data = {};
  if (body.visit_date !== undefined) {
    data.visit_date = cleanDate(body.visit_date);
    if (!data.visit_date) vfail('visit_date', 'Visit date must be a valid date.');
  }
  if (body.next_visit_date !== undefined) {
    data.next_visit_date = body.next_visit_date ? cleanDate(body.next_visit_date, null) : null;
    if (body.next_visit_date && !data.next_visit_date) {
      vfail('next_visit_date', 'Next visit date must be a valid date.');
    }
  }
  if (body.purpose !== undefined) data.purpose = cleanStr(body.purpose);
  if (body.outcome !== undefined) data.outcome = cleanStr(body.outcome, 2000);
  if (body.notes !== undefined) data.notes = cleanStr(body.notes, 2000);
  await refField(conn, body, 'med_rep_id', 'distribution_med_reps', 'med rep', data);
  await refField(conn, body, 'doctor_id', 'distribution_doctors', 'doctor', data);
  await refField(conn, body, 'customer_id', 'customers', 'customer', data);
  return data;
}
async function saveSamples(conn, visitId, samples) {
  await conn.query('DELETE FROM distribution_visit_samples WHERE visit_id = ?', [visitId]);
  for (const s of samples || []) {
    // eslint-disable-next-line no-await-in-loop
    await conn.query(
      `INSERT INTO distribution_visit_samples
         (visit_id, product_id, product_name, qty, batch_number, expiry_date, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [visitId, s.product_id, s.product_name, s.qty, s.batch_number,
        s.expiry_date, s.status, s.notes]);
  }
}
async function createVisit(conn, body, user) {
  const data = await validateVisit(conn, body || {});
  if (data.visit_date === undefined) data.visit_date = todayStr();
  if (!data.med_rep_id && !data.doctor_id && !data.customer_id) {
    vfail('med_rep_id', 'Pick the med rep, and the doctor or customer visited.');
  }
  const samples = await validateSamples(conn, body?.samples) || [];
  data.created_by = user?.id || null;
  const fields = Object.keys(data);
  const [ins] = await conn.query(
    `INSERT INTO distribution_med_visits (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
    fields.map((f) => data[f]));
  await saveSamples(conn, ins.insertId, samples);
  const row = await visitRow(conn, ins.insertId);
  await audit(conn, { entityType: 'visit', entityId: row.id, action: 'created', detail: { samples: samples.length }, userId: user?.id });
  return row;
}
async function updateVisit(conn, id, body, user) {
  const before = await visitRow(conn, id);
  if (!before) fail(404, 'Visit not found');
  const data = await validateVisit(conn, body || {});
  const samples = await validateSamples(conn, body?.samples);
  const fields = Object.keys(data);
  if (fields.length) {
    await conn.query(
      `UPDATE distribution_med_visits SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
      [...fields.map((f) => data[f]), id]);
  }
  if (samples !== undefined) await saveSamples(conn, id, samples);
  const row = await visitRow(conn, id);
  await audit(conn, { entityType: 'visit', entityId: Number(id), action: 'updated', userId: user?.id });
  return row;
}
async function deleteVisit(conn, id, user) {
  const before = await visitRow(conn, id);
  if (!before) fail(404, 'Visit not found');
  await conn.query('DELETE FROM distribution_med_visits WHERE id = ?', [id]);
  await audit(conn, { entityType: 'visit', entityId: Number(id), action: 'deleted', userId: user?.id });
}

// ---- SPO orders ----
function shapeSpoLine(r) {
  const t = spoLineTotals(r);
  return {
    ...r, id: Number(r.id), spo_id: Number(r.spo_id),
    product_id: Number(r.product_id), pack_size: Number(r.pack_size || 1),
    qty_packs: n(r.qty_packs), bonus_packs: n(r.bonus_packs),
    rate_pack: r2(r.rate_pack), discount_percent: r2(r.discount_percent),
    expiry_date: dateOnly(r.expiry_date),
    gross: r2(r.gross ?? t.gross),
    discount_amount: r2(r.discount_amount ?? t.discount),
    net: r2(r.net ?? t.net),
  };
}
function shapeSpo(r, lines = []) {
  return {
    ...r, id: Number(r.id), order_date: dateOnly(r.order_date),
    customer_id: Number(r.customer_id),
    doctor_id: r.doctor_id ? Number(r.doctor_id) : null,
    med_rep_id: r.med_rep_id ? Number(r.med_rep_id) : null,
    company_id: r.company_id ? Number(r.company_id) : null,
    sale_invoice_id: r.sale_invoice_id ? Number(r.sale_invoice_id) : null,
    subtotal: r2(r.subtotal), discount_total: r2(r.discount_total), total: r2(r.total),
    lines,
  };
}
const SPO_SELECT = `SELECT s.*, c.name AS customer_name, d.name AS doctor_name,
    d.clinic AS doctor_clinic, r.name AS med_rep_name, co.name AS company_name,
    si.posted_number AS sale_invoice_number, si.total AS sale_invoice_total,
    si.status AS sale_invoice_status
  FROM distribution_spo_orders s
  LEFT JOIN customers c ON c.id = s.customer_id
  LEFT JOIN distribution_doctors d ON d.id = s.doctor_id
  LEFT JOIN distribution_med_reps r ON r.id = s.med_rep_id
  LEFT JOIN distribution_companies co ON co.id = s.company_id
  LEFT JOIN sale_invoices si ON si.id = s.sale_invoice_id`;
async function spoLines(conn, spoId) {
  const [rows] = await conn.query(
    'SELECT * FROM distribution_spo_lines WHERE spo_id = ? ORDER BY id', [spoId]);
  return rows.map(shapeSpoLine);
}
async function spoRow(conn, id) {
  const [rows] = await conn.query(`${SPO_SELECT} WHERE s.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  return shapeSpo(rows[0], await spoLines(conn, id));
}
async function listSpos(conn, { status = null, from = null, to = null, medRepId = null, doctorId = null, companyId = null, customerId = null, search = '' } = {}) {
  const where = []; const params = [];
  if (status && SPO_STATUSES.includes(status)) { where.push('s.status = ?'); params.push(status); }
  if (from) { where.push('s.order_date >= ?'); params.push(from); }
  if (to) { where.push('s.order_date <= ?'); params.push(to); }
  if (medRepId) { where.push('s.med_rep_id = ?'); params.push(medRepId); }
  if (doctorId) { where.push('s.doctor_id = ?'); params.push(doctorId); }
  if (companyId) { where.push('s.company_id = ?'); params.push(companyId); }
  if (customerId) { where.push('s.customer_id = ?'); params.push(customerId); }
  if (search) {
    where.push('(LOWER(COALESCE(s.spo_number, \'\')) LIKE ? OR LOWER(COALESCE(c.name, \'\')) LIKE ?)');
    params.push(`%${search.toLowerCase()}%`, `%${search.toLowerCase()}%`);
  }
  const [rows] = await conn.query(
    `${SPO_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY s.order_date DESC, s.id DESC LIMIT 1000`, params);
  const out = [];
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    out.push(shapeSpo(r, await spoLines(conn, r.id)));
  }
  return out;
}
async function validateSpoLines(conn, raw) {
  if (!Array.isArray(raw) || !raw.length) {
    vfail('lines', 'Add at least one product line to the SPO order.');
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    const l = raw[i] || {};
    const productId = cleanId(l.product_id);
    if (!productId || Number.isNaN(productId)) {
      vfail(`lines.${i}.product_id`, 'Pick a product for every SPO line.');
    }
    if (seen.has(productId)) {
      vfail(`lines.${i}.product_id`, 'This product is already on the SPO. Change its quantity on the first line.');
    }
    seen.add(productId);
    // eslint-disable-next-line no-await-in-loop
    const [prows] = await conn.query(
      'SELECT id, name, pack_size, whole_sale_pack_price, pack_sale_price FROM products WHERE id = ? LIMIT 1',
      [productId]);
    if (!prows.length) vfail(`lines.${i}.product_id`, 'The selected product does not exist.');
    const product = prows[0];
    const qtyPacks = n(l.qty_packs ?? l.pack_quantity ?? l.qty);
    if (!(qtyPacks > 0)) vfail(`lines.${i}.qty_packs`, 'Quantity (packs) must be more than 0.');
    const bonusPacks = Math.max(0, n(l.bonus_packs ?? l.pack_bonus ?? 0));
    const rate = l.rate_pack !== undefined && l.rate_pack !== null && l.rate_pack !== ''
      ? n(l.rate_pack)
      : n(product.whole_sale_pack_price || product.pack_sale_price || 0);
    if (!(rate >= 0)) vfail(`lines.${i}.rate_pack`, 'Rate (per pack) cannot be negative.');
    const discPct = n(l.discount_percent ?? l.item_discount_percentage ?? 0);
    if (discPct < 0 || discPct > 100) {
      vfail(`lines.${i}.discount_percent`, 'Line discount % must be between 0 and 100.');
    }
    const expiry = l.expiry_date ? cleanDate(l.expiry_date, null) : null;
    if (l.expiry_date && !expiry) vfail(`lines.${i}.expiry_date`, 'Line expiry must be a valid date.');
    const line = {
      product_id: productId,
      product_name: cleanStr(l.product_name) || product.name,
      pack_size: Math.max(1, Number(l.pack_size || product.pack_size || 1)),
      qty_packs: qtyPacks, bonus_packs: bonusPacks,
      rate_pack: r2(rate), discount_percent: r2(discPct),
      batch_number: cleanStr(l.batch_number, 100), expiry_date: expiry,
    };
    const t = spoLineTotals(line);
    out.push({ ...line, gross: t.gross, discount_amount: t.discount, net: t.net });
  }
  return out;
}
async function validateSpoHeader(conn, body, { partial = false } = {}) {
  const data = {};
  if (body.order_date !== undefined) {
    data.order_date = cleanDate(body.order_date);
    if (!data.order_date) vfail('order_date', 'SPO date must be a valid date.');
  } else if (!partial) data.order_date = todayStr();
  if (body.customer_id !== undefined || !partial) {
    data.customer_id = cleanId(body.customer_id);
    if (!data.customer_id || Number.isNaN(data.customer_id)) {
      vfail('customer_id', 'Pick the customer (pharmacy) for this SPO order.');
    }
    if (!(await existsRow(conn, 'customers', data.customer_id))) {
      vfail('customer_id', 'The selected customer does not exist.');
    }
  }
  if (body.notes !== undefined) data.notes = cleanStr(body.notes, 2000);
  await refField(conn, body, 'doctor_id', 'distribution_doctors', 'doctor', data);
  await refField(conn, body, 'med_rep_id', 'distribution_med_reps', 'med rep', data);
  await refField(conn, body, 'company_id', 'distribution_companies', 'company', data);
  if (body.status !== undefined) {
    const s = String(body.status || '').trim().toLowerCase();
    if (!['draft', 'confirmed'].includes(s)) {
      vfail('status', 'SPO status can be Draft or Confirmed here. Use Cancel / Convert for the rest.');
    }
    data.status = s;
  }
  return data;
}
async function saveSpoLines(conn, spoId, lines) {
  await conn.query('DELETE FROM distribution_spo_lines WHERE spo_id = ?', [spoId]);
  for (const l of lines) {
    // eslint-disable-next-line no-await-in-loop
    await conn.query(
      `INSERT INTO distribution_spo_lines
         (spo_id, product_id, product_name, pack_size, qty_packs, bonus_packs,
          rate_pack, discount_percent, batch_number, expiry_date,
          gross, discount_amount, net)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [spoId, l.product_id, l.product_name, l.pack_size, l.qty_packs,
        l.bonus_packs, l.rate_pack, l.discount_percent, l.batch_number,
        l.expiry_date, l.gross, l.discount_amount, l.net]);
  }
}
async function createSpo(conn, body, user) {
  const data = await validateSpoHeader(conn, body || {});
  const lines = await validateSpoLines(conn, body?.lines);
  const totals = spoTotals(lines);
  data.subtotal = totals.subtotal;
  data.discount_total = totals.discount_total;
  data.total = totals.total;
  if (!data.status) data.status = 'draft';
  data.created_by = user?.id || null;
  const fields = Object.keys(data);
  const [ins] = await conn.query(
    `INSERT INTO distribution_spo_orders (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
    fields.map((f) => data[f]));
  const spoId = Number(ins.insertId);
  const year = String(data.order_date || todayStr()).slice(0, 4);
  await conn.query('UPDATE distribution_spo_orders SET spo_number = ? WHERE id = ?',
    [`SPO-${year}-${String(spoId).padStart(4, '0')}`, spoId]);
  await saveSpoLines(conn, spoId, lines);
  const row = await spoRow(conn, spoId);
  await audit(conn, { entityType: 'spo', entityId: spoId, action: 'created', detail: { spo_number: row.spo_number, total: row.total }, userId: user?.id });
  return row;
}
async function updateSpo(conn, id, body, user) {
  const before = await spoRow(conn, id);
  if (!before) fail(404, 'SPO order not found');
  if (before.status === 'converted') {
    vfail('status', 'This SPO is already converted to an invoice and cannot be changed.');
  }
  if (before.status === 'cancelled') {
    vfail('status', 'This SPO is cancelled and cannot be changed.');
  }
  const data = await validateSpoHeader(conn, body || {}, { partial: true });
  let lines = null;
  if (body?.lines !== undefined) {
    lines = await validateSpoLines(conn, body.lines);
    const totals = spoTotals(lines);
    data.subtotal = totals.subtotal;
    data.discount_total = totals.discount_total;
    data.total = totals.total;
  }
  const fields = Object.keys(data);
  if (fields.length) {
    await conn.query(
      `UPDATE distribution_spo_orders SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
      [...fields.map((f) => data[f]), id]);
  }
  if (lines) await saveSpoLines(conn, id, lines);
  const row = await spoRow(conn, id);
  await audit(conn, { entityType: 'spo', entityId: Number(id), action: 'updated', userId: user?.id });
  return row;
}
async function cancelSpo(conn, id, user) {
  const before = await spoRow(conn, id);
  if (!before) fail(404, 'SPO order not found');
  if (before.status === 'converted') {
    vfail('status', 'This SPO is already converted to an invoice. Reverse the invoice instead — the SPO cannot be cancelled.');
  }
  if (before.status === 'cancelled') return { ...before, already_cancelled: true };
  await conn.query("UPDATE distribution_spo_orders SET status = 'cancelled' WHERE id = ?", [id]);
  const row = await spoRow(conn, id);
  await audit(conn, { entityType: 'spo', entityId: Number(id), action: 'cancelled', userId: user?.id });
  return row;
}
async function deleteSpo(conn, id, user) {
  const before = await spoRow(conn, id);
  if (!before) fail(404, 'SPO order not found');
  if (before.status === 'converted') {
    vfail('status', 'A converted SPO cannot be deleted. It is the record behind its invoice.');
  }
  await conn.query('DELETE FROM distribution_spo_orders WHERE id = ?', [id]);
  await audit(conn, { entityType: 'spo', entityId: Number(id), action: 'deleted', detail: { spo_number: before.spo_number }, userId: user?.id });
}

// Allocate one SPO line across stock sources for conversion: the
// line's own batch if named, else unbatched stock first then FEFO
// non-expired batches (booker precedent — the sale validator refuses
// an unbatched line when stock sits in batches). Paid + bonus units
// travel together; every chunk keeps at least 1 paid unit.
async function allocateSpoLine(conn, line) {
  const packSize = Math.max(1, Number(line.pack_size || 1));
  const paidUnits = Math.round(n(line.qty_packs) * packSize);
  const bonusUnits = Math.round(n(line.bonus_packs) * packSize);
  if (paidUnits < 1) {
    vfail('lines', `Quantity for '${line.product_name}' is less than one unit. Increase packs.`);
  }
  const [prows] = await conn.query(
    'SELECT id, name, quantity FROM products WHERE id = ? LIMIT 1', [line.product_id]);
  if (!prows.length) vfail('lines', `Product '${line.product_name}' no longer exists.`);
  const product = prows[0];
  const [batches] = await conn.query(
    'SELECT * FROM batches WHERE product_id = ? ORDER BY expiry_date ASC, id ASC',
    [line.product_id]).catch(() => [[]]);
  const today = todayStr();
  const sources = [];
  if (line.batch_number) {
    const match = batches.filter((b) => String(b.batch_number) === String(line.batch_number)
      && (!line.expiry_date || dateOnly(b.expiry_date) === line.expiry_date));
    const avail = match.reduce((s, b) => s + Math.max(0, n(b.quantity)), 0);
    sources.push({
      batch_number: line.batch_number, expiry: line.expiry_date || dateOnly(match[0]?.expiry_date),
      available: avail,
    });
  } else {
    const totalBatched = batches.reduce((s, b) => s + Math.max(0, n(b.quantity)), 0);
    const unbatched = Math.max(0, n(product.quantity) - totalBatched);
    if (unbatched > 0) sources.push({ batch_number: null, expiry: null, available: unbatched });
    for (const b of batches) {
      if (n(b.quantity) <= 0) continue;
      if (b.expiry_date && dateOnly(b.expiry_date) < today) continue; // expired never allocated
      sources.push({
        batch_number: b.batch_number, expiry: dateOnly(b.expiry_date),
        available: Math.max(0, n(b.quantity)),
      });
    }
  }
  const totalUnits = paidUnits + bonusUnits;
  const available = sources.reduce((s, x) => s + x.available, 0);
  if (available < totalUnits) {
    fail(422,
      `Not enough stock to convert this SPO: '${line.product_name}' needs ${totalUnits} units `
      + `(${paidUnits} paid + ${bonusUnits} bonus), only ${available} sellable. `
      + 'Receive stock first, or reduce the SPO quantity.',
      { stock: [`Insufficient stock for ${line.product_name}.`] });
  }
  // Chunk total units across sources, then spread paid units so each
  // chunk has >= 1 paid (invoice lines need quantity >= 1).
  const chunks = [];
  let remaining = totalUnits;
  for (const src of sources) {
    if (remaining <= 0) break;
    const take = Math.min(src.available, remaining);
    if (take > 0) { chunks.push({ ...src, units: take }); remaining -= take; }
  }
  if (paidUnits < chunks.length) {
    vfail('lines',
      `'${line.product_name}' stock is split across batches and the paid quantity is too `
      + 'small to cover each batch. Name one batch on the SPO line, or make the invoice manually.');
  }
  let paidLeft = paidUnits;
  chunks.forEach((chunk, i) => {
    const reserve = chunks.length - i - 1;
    chunk.paid = Math.min(chunk.units, paidLeft - reserve);
    chunk.bonus = chunk.units - chunk.paid;
    paidLeft -= chunk.paid;
  });
  return chunks.map((chunk) => ({
    product_id: Number(line.product_id),
    pack_size: packSize,
    pack_quantity: r2(chunk.paid / packSize),
    unit_quantity: chunk.paid,
    quantity: chunk.paid,
    pack_bonus: r2(chunk.bonus / packSize),
    unit_bonus: chunk.bonus,
    bonus: chunk.bonus,
    pack_price: r2(line.rate_pack),
    price: r4(n(line.rate_pack) / packSize),
    item_discount_percentage: r2(line.discount_percent),
    sale_type: 'wholesale',
    is_custom_price: true,
    batch_number: chunk.batch_number || null,
    expiry: chunk.expiry || null,
    // SPO snapshot is the promise: no scheme/trade auto-bonus on top.
    auto_bonus: false,
  }));
}

// Convert an SPO to a wholesale sale invoice EXACTLY ONCE through the
// existing sale-invoice create path (loopback, caller's auth +
// terminal credential forwarded, booker precedent). Stable
// idempotency key per SPO: a double convert replays the same invoice.
// Stock/money move only inside that invoice save.
async function convertSpo(conn, id, { user, authHeader, terminalCredential } = {}) {
  const spo = await spoRow(conn, id);
  if (!spo) fail(404, 'SPO order not found');
  if (spo.status === 'converted' && spo.sale_invoice_id) {
    return { ...spo, already_converted: true };
  }
  if (spo.status === 'cancelled') {
    vfail('status', 'A cancelled SPO cannot be converted. Make a new SPO order.');
  }
  if (!spo.lines.length) vfail('lines', 'This SPO has no product lines to convert.');
  const items = [];
  for (const line of spo.lines) {
    // eslint-disable-next-line no-await-in-loop
    items.push(...await allocateSpoLine(conn, line));
  }
  const port = Number(process.env.PORT || 3001);
  const saleBody = {
    customer_id: spo.customer_id,
    date: todayStr(),
    sale_type: 'wholesale',
    wholesale_type: 'pack',
    invoice_type: 'credit',
    total_receive: 0,
    payment_method: 'cash',
    remarks: `SPO ${spo.spo_number || spo.id}`.slice(0, 255),
    idempotency_key: `spo-${spo.id}-convert`,
    apply_schemes: false,
    distribution_med_rep_id: spo.med_rep_id,
    distribution_doctor_id: spo.doctor_id,
    distribution_spo_id: spo.id,
    distribution_company_id: spo.company_id,
    items,
  };
  let saleRes;
  try {
    saleRes = await fetch(`http://127.0.0.1:${port}/api/sale-invoices`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authHeader ? { Authorization: authHeader } : {}),
        ...(terminalCredential ? { 'X-Terminal-Credential': terminalCredential } : {}),
      },
      body: JSON.stringify(saleBody),
      signal: AbortSignal.timeout(60000),
    });
  } catch (e) {
    fail(502, `Could not reach the sale-invoice service: ${e.message}`);
  }
  const saleJson = await saleRes.json().catch(() => ({}));
  if (!saleRes.ok) {
    fail(saleRes.status, saleJson.message || 'Sale invoice creation failed.',
      saleJson.errors || undefined);
  }
  const invoiceId = Number(saleJson.id);
  if (!invoiceId) fail(502, 'Sale invoice creation returned no invoice id.');
  const [upd] = await conn.query(
    `UPDATE distribution_spo_orders
        SET status = 'converted', sale_invoice_id = ?, converted_at = NOW(), converted_by = ?
      WHERE id = ? AND status IN ('draft', 'confirmed')`,
    [invoiceId, user?.id || null, id]);
  const row = await spoRow(conn, id);
  if (upd.affectedRows === 0 && Number(row.sale_invoice_id) !== invoiceId) {
    // A concurrent convert won the link; the idempotency key means the
    // invoice is the same one either way, so this is only a guard.
    return { ...row, already_converted: true };
  }
  await audit(conn, {
    entityType: 'spo', entityId: Number(id), action: 'converted',
    detail: { sale_invoice_id: invoiceId, posted_number: saleJson.posted_number || null, total: spo.total },
    userId: user?.id,
  });
  return {
    ...row,
    already_converted: saleJson.idempotent_replay === true,
    sale_invoice: {
      id: invoiceId,
      posted_number: saleJson.posted_number || row.sale_invoice_number || null,
      total: row.sale_invoice_total !== null && row.sale_invoice_total !== undefined
        ? r2(row.sale_invoice_total) : spo.total,
    },
  };
}

// ---- Sale-invoice tag resolution (prepareDistributionSale hook) ----
// Explicit payload wins; on update omitted fields keep the invoice's
// tags; explicit null clears. SPO tag also fills rep/doctor/company
// from the order when the payload omits them. Returns snapshot fields
// + gate decision; the caller (distribution.js) throws on Enforce.
async function resolveSaleTags(conn, { data, existingInvoice = null, settings }) {
  const pick = (field, existingField) => {
    if (data[field] !== undefined) return cleanId(data[field]);
    if (existingInvoice && existingInvoice[existingField]) {
      return Number(existingInvoice[existingField]);
    }
    return null;
  };
  let spoId = pick('distribution_spo_id', 'distribution_spo_id');
  let medRepId = pick('distribution_med_rep_id', 'distribution_med_rep_id');
  let doctorId = pick('distribution_doctor_id', 'distribution_doctor_id');
  let companyId = pick('distribution_company_id', 'distribution_company_id');
  for (const [field, value] of [
    ['distribution_spo_id', spoId], ['distribution_med_rep_id', medRepId],
    ['distribution_doctor_id', doctorId], ['distribution_company_id', companyId],
  ]) {
    if (Number.isNaN(value)) vfail(field, 'The selected record must be a valid id.');
  }
  let spo = null;
  if (spoId) {
    const [rows] = await conn.query(
      'SELECT * FROM distribution_spo_orders WHERE id = ? LIMIT 1', [spoId])
      .catch(() => [[]]);
    if (!rows.length) vfail('distribution_spo_id', 'The selected SPO order does not exist.');
    spo = rows[0];
    if (medRepId === null && data.distribution_med_rep_id === undefined) {
      medRepId = spo.med_rep_id ? Number(spo.med_rep_id) : null;
    }
    if (doctorId === null && data.distribution_doctor_id === undefined) {
      doctorId = spo.doctor_id ? Number(spo.doctor_id) : null;
    }
    if (companyId === null && data.distribution_company_id === undefined) {
      companyId = spo.company_id ? Number(spo.company_id) : null;
    }
  }
  const lookup = async (table, rowId, field, label) => {
    if (!rowId) return null;
    const [rows] = await conn.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [rowId])
      .catch(() => [[]]);
    if (!rows.length) vfail(field, `The selected ${label} does not exist.`);
    return rows[0];
  };
  const rep = await lookup('distribution_med_reps', medRepId, 'distribution_med_rep_id', 'med rep');
  const doctor = await lookup('distribution_doctors', doctorId, 'distribution_doctor_id', 'doctor');
  const company = await lookup('distribution_companies', companyId, 'distribution_company_id', 'company');
  const commissionPercent = rep
    ? (rep.commission_percent === null || rep.commission_percent === undefined
      ? settings.commission_percent : r2(rep.commission_percent))
    : null;
  return {
    snapshot: {
      distribution_med_rep_id: rep ? Number(rep.id) : null,
      distribution_med_rep_name: rep ? rep.name : null,
      distribution_doctor_id: doctor ? Number(doctor.id) : null,
      distribution_doctor_name: doctor
        ? (doctor.clinic ? `${doctor.name} (${doctor.clinic})` : doctor.name) : null,
      distribution_spo_id: spo ? Number(spo.id) : null,
      distribution_spo_number: spo ? spo.spo_number : null,
      distribution_company_id: company ? Number(company.id) : null,
      distribution_company_name: company ? company.name : null,
      distribution_commission_percent: commissionPercent,
    },
    medRepId: rep ? Number(rep.id) : null,
    doctorId: doctor ? Number(doctor.id) : null,
  };
}

// ---- Reports ----
// Sales + commission read tagged sale invoices (converted SPOs and
// manually tagged wholesale bills), reversed excluded. SPO status
// reads the orders. The two never add together, so nothing doubles.
async function medrepReport(conn, { from = null, to = null } = {}) {
  const settings = await medrepSettings(conn);
  const dateWhere = [];
  const dateParams = [];
  if (from) { dateWhere.push('si.date >= ?'); dateParams.push(from); }
  if (to) { dateWhere.push('si.date <= ?'); dateParams.push(to); }
  const taggedWhere = `(si.distribution_med_rep_id IS NOT NULL
      OR si.distribution_doctor_id IS NOT NULL OR si.distribution_spo_id IS NOT NULL)
    AND si.sale_type = 'wholesale'
    AND (si.status IS NULL OR si.status != 'reversed')
    ${dateWhere.length ? `AND ${dateWhere.join(' AND ')}` : ''}`;
  const groupSales = async (idCol, nameCol, extraJoin = '', extraCols = '') => {
    const [rows] = await conn.query(
      `SELECT si.${idCol} AS id, MAX(si.${nameCol}) AS name ${extraCols},
         COUNT(*) AS invoices, COALESCE(SUM(si.total), 0) AS sales_total,
         COALESCE(SUM(si.total_receive), 0) AS received,
         COALESCE(SUM(si.total * COALESCE(si.distribution_commission_percent, 0) / 100), 0)
           AS commission_estimate
       FROM sale_invoices si ${extraJoin}
       WHERE ${taggedWhere}
       GROUP BY si.${idCol}
       ORDER BY sales_total DESC`, dateParams).catch(() => [[]]);
    return rows.map((r) => ({
      id: r.id ? Number(r.id) : null,
      name: r.name || 'Unassigned',
      invoices: Number(r.invoices),
      sales_total: r2(r.sales_total),
      received: r2(r.received),
      due: r2(n(r.sales_total) - n(r.received)),
      commission_estimate: r2(r.commission_estimate),
      ...(r.commission_percent !== undefined
        ? {
          commission_percent: r.commission_percent === null
            ? settings.commission_percent : r2(r.commission_percent),
          commission_source: r.commission_percent === null ? 'settings_default' : 'rep',
        } : {}),
    }));
  };
  const byRep = await groupSales(
    'distribution_med_rep_id', 'distribution_med_rep_name',
    'LEFT JOIN distribution_med_reps mr ON mr.id = si.distribution_med_rep_id',
    ', MAX(mr.commission_percent) AS commission_percent');
  const byDoctor = await groupSales('distribution_doctor_id', 'distribution_doctor_name');
  const byCompany = await groupSales('distribution_company_id', 'distribution_company_name');

  const spoWhere = [];
  const spoParams = [];
  if (from) { spoWhere.push('order_date >= ?'); spoParams.push(from); }
  if (to) { spoWhere.push('order_date <= ?'); spoParams.push(to); }
  const [spoRows] = await conn.query(
    `SELECT status, COUNT(*) AS orders, COALESCE(SUM(total), 0) AS total
       FROM distribution_spo_orders
      ${spoWhere.length ? `WHERE ${spoWhere.join(' AND ')}` : ''}
      GROUP BY status`, spoParams).catch(() => [[]]);
  const spoByStatus = SPO_STATUSES.map((status) => {
    const row = spoRows.find((r) => r.status === status);
    return {
      status,
      orders: row ? Number(row.orders) : 0,
      total: row ? r2(row.total) : 0,
    };
  });
  const [convertedRows] = await conn.query(
    `SELECT s.id, s.spo_number, s.total AS spo_total, si.id AS invoice_id,
            si.posted_number, si.total AS invoice_total
       FROM distribution_spo_orders s
       JOIN sale_invoices si ON si.id = s.sale_invoice_id
      WHERE s.status = 'converted'
        ${from ? 'AND s.order_date >= ?' : ''} ${to ? 'AND s.order_date <= ?' : ''}
      ORDER BY s.id DESC LIMIT 1000`,
    [...(from ? [from] : []), ...(to ? [to] : [])]).catch(() => [[]]);
  const converted = convertedRows.map((r) => ({
    spo_id: Number(r.id), spo_number: r.spo_number,
    spo_total: r2(r.spo_total), invoice_id: Number(r.invoice_id),
    posted_number: r.posted_number, invoice_total: r2(r.invoice_total),
    matches: Math.abs(n(r.spo_total) - n(r.invoice_total)) < 0.005,
  }));

  const visitWhere = [];
  const visitParams = [];
  if (from) { visitWhere.push('v.visit_date >= ?'); visitParams.push(from); }
  if (to) { visitWhere.push('v.visit_date <= ?'); visitParams.push(to); }
  const [visitRows] = await conn.query(
    `SELECT v.med_rep_id AS id, MAX(r.name) AS name, COUNT(*) AS visits,
        SUM(CASE WHEN v.next_visit_date IS NOT NULL AND v.next_visit_date >= CURDATE()
              THEN 1 ELSE 0 END) AS upcoming
       FROM distribution_med_visits v
       LEFT JOIN distribution_med_reps r ON r.id = v.med_rep_id
      ${visitWhere.length ? `WHERE ${visitWhere.join(' AND ')}` : ''}
      GROUP BY v.med_rep_id ORDER BY visits DESC`, visitParams).catch(() => [[]]);
  const visitsByRep = visitRows.map((r) => ({
    id: r.id ? Number(r.id) : null, name: r.name || 'Unassigned',
    visits: Number(r.visits), upcoming: Number(r.upcoming || 0),
  }));
  const [sampleRows] = await conn.query(
    `SELECT COUNT(*) AS lines, COALESCE(SUM(qty), 0) AS qty
       FROM distribution_visit_samples WHERE status = 'pending_link'`).catch(() => [[{}]]);
  const samplesPending = {
    lines: Number(sampleRows[0]?.lines || 0),
    qty: n(sampleRows[0]?.qty),
    note: 'Sample placeholders only — no stock deducted until the Samples module links them.',
  };

  const salesTotal = r2(byRep.reduce((s, r) => s + r.sales_total, 0));
  const commissionTotal = r2(byRep.reduce((s, r) => s + r.commission_estimate, 0));
  return {
    from, to,
    settings,
    totals: {
      tagged_sales: salesTotal,
      tagged_invoices: byRep.reduce((s, r) => s + r.invoices, 0),
      commission_estimate: commissionTotal,
      spo_orders: spoByStatus.reduce((s, r) => s + r.orders, 0),
      spo_converted_total: spoByStatus.find((r) => r.status === 'converted')?.total || 0,
      visits: visitsByRep.reduce((s, r) => s + r.visits, 0),
      // Reconcile: rep groups (incl. Unassigned) = doctor groups =
      // company groups = tagged sales. SPO totals are NOT added in.
      reconciles: Math.abs(salesTotal - r2(byDoctor.reduce((s, r) => s + r.sales_total, 0))) < 0.005
        && Math.abs(salesTotal - r2(byCompany.reduce((s, r) => s + r.sales_total, 0))) < 0.005,
    },
    by_rep: byRep,
    by_doctor: byDoctor,
    by_company: byCompany,
    spo_by_status: spoByStatus,
    converted,
    visits_by_rep: visitsByRep,
    samples_pending: samplesPending,
  };
}

function reportToXlsxSheets(report) {
  const salesCols = (first) => [
    { header: first, width: 34 }, { header: 'Invoices', width: 12 },
    { header: 'Sales (Rs)', width: 16, format: 'money' },
    { header: 'Received (Rs)', width: 16, format: 'money' },
    { header: 'Due (Rs)', width: 16, format: 'money' },
    { header: 'Commission est. (Rs)', width: 20, format: 'money' },
  ];
  const salesRows = (rows) => rows.map((r) => [
    r.name, r.invoices, r.sales_total, r.received, r.due, r.commission_estimate,
  ]);
  const range = `${report.from || 'start'} to ${report.to || 'today'}`;
  return [
    {
      name: 'By Med Rep', titleRows: [`Med Rep sales + commission estimate (${range})`],
      columns: [...salesCols('Med Rep'), { header: 'Commission %', width: 14 }],
      rows: report.by_rep.map((r) => [...salesRows([r])[0], r.commission_percent]),
      totalsRow: ['TOTAL', report.totals.tagged_invoices, report.totals.tagged_sales,
        '', '', report.totals.commission_estimate, ''],
    },
    {
      name: 'By Doctor', titleRows: [`Doctor sales (${range})`],
      columns: salesCols('Doctor'), rows: salesRows(report.by_doctor),
    },
    {
      name: 'By Company', titleRows: [`Company sales (${range})`],
      columns: salesCols('Company'), rows: salesRows(report.by_company),
    },
    {
      name: 'SPO Status', titleRows: [`SPO orders by status (${range}) — order totals, not added to sales`],
      columns: [
        { header: 'Status', width: 18 }, { header: 'Orders', width: 12 },
        { header: 'Order total (Rs)', width: 18, format: 'money' },
      ],
      rows: report.spo_by_status.map((r) => [r.status, r.orders, r.total]),
    },
    {
      name: 'Converted SPOs', titleRows: ['Converted SPO = invoice total check'],
      columns: [
        { header: 'SPO', width: 18 }, { header: 'SPO total (Rs)', width: 16, format: 'money' },
        { header: 'Invoice', width: 18 }, { header: 'Invoice total (Rs)', width: 18, format: 'money' },
        { header: 'Matches', width: 12 },
      ],
      rows: report.converted.map((r) => [
        r.spo_number, r.spo_total, r.posted_number, r.invoice_total,
        r.matches ? 'Yes' : 'NO — check',
      ]),
    },
    {
      name: 'Visits', titleRows: [`Visits by med rep (${range})`],
      columns: [
        { header: 'Med Rep', width: 34 }, { header: 'Visits', width: 12 },
        { header: 'Upcoming next visits', width: 20 },
      ],
      rows: report.visits_by_rep.map((r) => [r.name, r.visits, r.upcoming]),
    },
  ];
}
async function exportReportXlsx(conn, { from = null, to = null } = {}) {
  const report = await medrepReport(conn, { from, to });
  const buffer = buildXlsx(reportToXlsxSheets(report), {
    title: `Med Rep / Doctor / SPO report ${from || ''} ${to || ''}`.trim(),
  });
  return { report, buffer, filename: `med-rep-doctor-spo-${from || 'all'}-to-${to || 'today'}.xlsx` };
}
function reportToCsv(report) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [];
  const section = (title, header, rows) => {
    lines.push(title);
    lines.push(header.map(esc).join(','));
    for (const row of rows) lines.push(row.map(esc).join(','));
    lines.push('');
  };
  section('By Med Rep', ['Med Rep', 'Invoices', 'Sales', 'Received', 'Due', 'Commission %', 'Commission est.'],
    report.by_rep.map((r) => [r.name, r.invoices, r.sales_total, r.received, r.due, r.commission_percent, r.commission_estimate]));
  section('By Doctor', ['Doctor', 'Invoices', 'Sales', 'Received', 'Due'],
    report.by_doctor.map((r) => [r.name, r.invoices, r.sales_total, r.received, r.due]));
  section('By Company', ['Company', 'Invoices', 'Sales', 'Received', 'Due'],
    report.by_company.map((r) => [r.name, r.invoices, r.sales_total, r.received, r.due]));
  section('SPO Status', ['Status', 'Orders', 'Order total'],
    report.spo_by_status.map((r) => [r.status, r.orders, r.total]));
  section('Visits by Med Rep', ['Med Rep', 'Visits', 'Upcoming'],
    report.visits_by_rep.map((r) => [r.name, r.visits, r.upcoming]));
  return lines.join('\n');
}

// ---- Migration preview / apply (supplied doctor/rep rows) ----
// Preview writes nothing. Apply needs confirm:true, is idempotent
// (re-applying the same rows creates nothing twice), and posts no
// money/stock. Unknown company/town/zone/block names are warnings —
// the row is created unlinked rather than inventing masters.
function normalizeMigrationRow(raw, index) {
  const r = raw || {};
  const kindRaw = String(r.kind || r.type || '').trim().toLowerCase();
  const kind = ['doctor', 'dr'].includes(kindRaw) ? 'doctor'
    : ['rep', 'med_rep', 'medrep', 'medical_rep'].includes(kindRaw) ? 'rep' : null;
  const errors = [];
  if (!kind) errors.push('kind must be doctor or rep.');
  const name = cleanStr(r.name || r.doctor_name || r.rep_name);
  if (!name) errors.push('name is required.');
  const commission = normalizeCommission(r.commission_percent, null);
  if (Number.isNaN(commission)) errors.push('commission_percent must be 0-100.');
  return {
    index, kind, name, errors,
    code: cleanStr(r.code, 50),
    phone: cleanStr(r.phone || r.mobile, 60),
    clinic: cleanStr(r.clinic || r.hospital),
    pmdc_no: cleanStr(r.pmdc_no || r.pmdc, 100),
    territory: cleanStr(r.territory || r.area),
    company_name: cleanStr(r.company_name || r.company),
    town_name: cleanStr(r.town_name || r.town),
    zone_name: cleanStr(r.zone_name || r.zone),
    block_name: cleanStr(r.block_name || r.block),
    commission_percent: commission,
  };
}
async function findByName(conn, table, name) {
  if (!name) return null;
  const [rows] = await conn.query(
    `SELECT id, name FROM ${table} WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1`, [name])
    .catch(() => [[]]);
  return rows[0] || null;
}
async function migrationPreview(conn, body = {}) {
  const rawRows = Array.isArray(body.rows) ? body.rows : null;
  if (!rawRows) vfail('rows', 'Send rows: a list of doctor/rep records to preview.');
  const rows = [];
  const seenKeys = new Set();
  for (let i = 0; i < rawRows.length; i += 1) {
    const row = normalizeMigrationRow(rawRows[i], i);
    const warnings = [];
    let existing = null;
    if (!row.errors.length) {
      if (row.kind === 'rep') {
        if (row.code) {
          // eslint-disable-next-line no-await-in-loop
          const [found] = await conn.query(
            'SELECT id, name FROM distribution_med_reps WHERE LOWER(TRIM(code)) = LOWER(?) LIMIT 1',
            [row.code]);
          existing = found[0] || null;
        }
        if (!existing) existing = await findByName(conn, 'distribution_med_reps', row.name);
      } else {
        if (row.pmdc_no) {
          // eslint-disable-next-line no-await-in-loop
          const [found] = await conn.query(
            'SELECT id, name FROM distribution_doctors WHERE LOWER(TRIM(pmdc_no)) = LOWER(?) LIMIT 1',
            [row.pmdc_no]);
          existing = found[0] || null;
        }
        if (!existing) {
          // eslint-disable-next-line no-await-in-loop
          const [found] = await conn.query(
            `SELECT id, name FROM distribution_doctors
              WHERE LOWER(TRIM(name)) = LOWER(?)
                AND LOWER(TRIM(COALESCE(clinic, ''))) = LOWER(?) LIMIT 1`,
            [row.name, row.clinic || '']);
          existing = found[0] || null;
        }
      }
      const key = `${row.kind}:${normalizeName(row.code || row.pmdc_no || row.name)}`;
      if (seenKeys.has(key)) warnings.push('Duplicate row in this list — only the first will be created.');
      seenKeys.add(key);
      for (const [field, table, label] of [
        ['company_name', 'distribution_companies', 'company'],
        ['town_name', 'distribution_towns', 'town'],
        ['zone_name', 'distribution_zones', 'zone'],
        ['block_name', 'distribution_blocks', 'block'],
      ]) {
        if (row[field]) {
          // eslint-disable-next-line no-await-in-loop
          const found = await findByName(conn, table, row[field]);
          row[field.replace('_name', '_id')] = found ? Number(found.id) : null;
          if (!found) warnings.push(`${label} '${row[field]}' not found — row will be created without it.`);
        }
      }
    }
    rows.push({
      ...row,
      action: row.errors.length ? 'error' : (existing ? 'exists' : 'create'),
      existing_id: existing ? Number(existing.id) : null,
      warnings,
    });
  }
  return {
    rows,
    summary: {
      total: rows.length,
      create: rows.filter((r) => r.action === 'create').length,
      exists: rows.filter((r) => r.action === 'exists').length,
      errors: rows.filter((r) => r.action === 'error').length,
      warnings: rows.reduce((s, r) => s + r.warnings.length, 0),
    },
    note: 'Preview only — nothing was saved, no money or stock moves. Apply with confirm:true to create the new rows.',
  };
}
async function migrationApply(conn, body = {}, user) {
  if (body.confirm !== true) {
    vfail('confirm', 'Preview first, then apply with confirm:true.');
  }
  const preview = await migrationPreview(conn, body);
  let created = 0; let skipped = 0;
  const results = [];
  for (const row of preview.rows) {
    if (row.action !== 'create') {
      skipped += 1;
      results.push({ index: row.index, action: row.action, id: row.existing_id });
      continue;
    }
    if (row.kind === 'rep') {
      // eslint-disable-next-line no-await-in-loop
      const createdRow = await createRep(conn, {
        name: row.name, code: row.code, phone: row.phone,
        territory: row.territory, commission_percent: row.commission_percent,
        company_id: row.company_id || null, town_id: row.town_id || null,
        zone_id: row.zone_id || null, block_id: row.block_id || null,
      }, user);
      created += 1;
      results.push({ index: row.index, action: 'created', id: createdRow.id });
    } else {
      // eslint-disable-next-line no-await-in-loop
      const createdRow = await createDoctor(conn, {
        name: row.name, clinic: row.clinic, phone: row.phone,
        pmdc_no: row.pmdc_no, town_id: row.town_id || null,
        zone_id: row.zone_id || null, block_id: row.block_id || null,
        company_ids: row.company_id ? [row.company_id] : [],
      }, user);
      created += 1;
      results.push({ index: row.index, action: 'created', id: createdRow.id });
    }
  }
  await audit(conn, {
    entityType: 'migration', action: 'applied',
    detail: { created, skipped, total: preview.rows.length }, userId: user?.id,
  });
  return {
    created, skipped, results, summary: preview.summary,
    note: 'Doctors/reps created or already present. No money or stock moved.',
  };
}

module.exports = {
  REQUIRE_MODES, SPO_STATUSES, SAMPLE_STATUSES, MEDREP_PERMISSIONS,
  MEDREP_SETTINGS_COLUMNS, EXTRA_COLUMNS,
  normalizeRequireMode, normalizeCommission, medrepGateDecision,
  spoLineTotals, spoTotals, commissionEstimate,
  ensureMedRepSchema, medrepSettings,
  listReps, repRow, createRep, updateRep, deleteRep,
  listDoctors, doctorRow, createDoctor, updateDoctor, deleteDoctor,
  listVisits, visitRow, createVisit, updateVisit, deleteVisit,
  listSpos, spoRow, createSpo, updateSpo, cancelSpo, deleteSpo,
  allocateSpoLine, convertSpo, resolveSaleTags,
  medrepReport, exportReportXlsx, reportToCsv, reportToXlsxSheets,
  normalizeMigrationRow, migrationPreview, migrationApply,
  _tableDdl: tableDdl,
};
