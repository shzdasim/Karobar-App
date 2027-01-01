// Block & Zone Routes (Missing-features Module 2, proposal row 2).
// Hierarchy: Zone -> Block -> Town -> Area (existing) -> Customer.
// Every level is OPTIONAL: a town may sit in no block/zone, a block in
// no zone, a customer in no town. Nothing here ever blocks the retail
// counter; the require-route setting (Off default / Warn / Enforce)
// only ever touches a wholesale (distribution) invoice, and Enforce
// is the only mode that can refuse one. No money posts here: route
// masters only group customers/invoices for recovery, gatepass and
// reports, and every total carries an explicit Unassigned bucket so
// zone = sum(blocks) + unassigned = total, to the paisa.
'use strict';

const { pool } = require('../db');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const r2 = (v) => Math.round(n(v) * 100) / 100;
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
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const REQUIRE_ROUTE_MODES = ['off', 'warn', 'enforce'];
const ROUTE_PERMISSIONS = [
  'distribution.routes',
  'distribution.routes.view',
  'distribution.routes.manage',
];
const ROUTE_SETTINGS_COLUMNS = [
  ['distribution_require_route_mode', "VARCHAR(16) NOT NULL DEFAULT 'off'"],
];

function normalizeRequireRouteMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return REQUIRE_ROUTE_MODES.includes(v) ? v : 'off';
}
function normalizeRouteDays(raw) {
  let list = raw;
  if (typeof raw === 'string') list = raw.split(',');
  if (!Array.isArray(list)) return null;
  const days = [...new Set(list.map((d) => {
    const s = String(d || '').trim().toLowerCase();
    return WEEKDAYS.find((w) => w.toLowerCase() === s || w.slice(0, 3).toLowerCase() === s) || null;
  }).filter(Boolean))];
  return days.length ? days.join(', ') : null;
}
function normalizeSequence(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const x = Number(raw);
  return Number.isInteger(x) && x >= 0 && x <= 999999 ? x : NaN;
}
const normalizeName = (v) => String(v || '').trim().replace(/\s+/g, ' ').toLowerCase();

// Pure hierarchy check: a block may have no zone; a town may have
// neither, only a zone, only a block, or both — but when both are
// set and the block belongs to a zone, the town's zone must be that
// zone. Returns an error string or null.
function hierarchyError({ townZoneId = null, block = null } = {}) {
  if (block && townZoneId && block.zone_id
    && Number(block.zone_id) !== Number(townZoneId)) {
    return 'This block belongs to a different zone. Pick the block\'s zone, or clear the zone.';
  }
  return null;
}
// Effective zone for a town: explicit town zone wins, else the
// block's zone, else none (unassigned — always allowed).
function effectiveZoneId({ townZoneId = null, block = null } = {}) {
  if (townZoneId) return Number(townZoneId);
  if (block && block.zone_id) return Number(block.zone_id);
  return null;
}
// Pure require-route gate. Retail never blocked/warned. Wholesale in
// a distribution mode: Enforce blocks when block or zone is missing,
// Warn only reports, Off is silent.
function routeGateDecision({ businessMode, saleType, mode, zoneId = null, blockId = null }) {
  const m = normalizeRequireRouteMode(mode);
  const applies = ['distribution', 'both'].includes(businessMode) && saleType === 'wholesale';
  const problems = [];
  if (!blockId) problems.push('block_missing');
  if (!zoneId) problems.push('zone_missing');
  return {
    applies,
    mode: m,
    problems: applies ? problems : [],
    blocked: applies && m === 'enforce' && problems.length > 0,
    warned: applies && m === 'warn' && problems.length > 0,
  };
}

// ---- Schema (runtime ensure; migration files are the record) ----
function tableDdl() {
  if (isSqlite) {
    return [
      `CREATE TABLE IF NOT EXISTS distribution_zones (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
        route_days VARCHAR(255) NULL, route_sequence INTEGER NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS distribution_blocks (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        zone_id INTEGER NULL,
        name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
        route_days VARCHAR(255) NULL, route_sequence INTEGER NULL,
        default_salesman_id INTEGER NULL,
        is_active TINYINT(1) NOT NULL DEFAULT 1,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT dist_blocks_zone_fk FOREIGN KEY (zone_id)
          REFERENCES distribution_zones (id) ON DELETE SET NULL,
        CONSTRAINT dist_blocks_salesman_fk FOREIGN KEY (default_salesman_id)
          REFERENCES distribution_salesmen (id) ON DELETE SET NULL)`,
      `CREATE TABLE IF NOT EXISTS distribution_salesman_zones (
        salesman_id INTEGER NOT NULL, zone_id INTEGER NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (salesman_id, zone_id),
        CONSTRAINT dist_sz_salesman_fk FOREIGN KEY (salesman_id)
          REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
        CONSTRAINT dist_sz_zone_fk FOREIGN KEY (zone_id)
          REFERENCES distribution_zones (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS distribution_salesman_blocks (
        salesman_id INTEGER NOT NULL, block_id INTEGER NOT NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (salesman_id, block_id),
        CONSTRAINT dist_sb_salesman_fk FOREIGN KEY (salesman_id)
          REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
        CONSTRAINT dist_sb_block_fk FOREIGN KEY (block_id)
          REFERENCES distribution_blocks (id) ON DELETE CASCADE)`,
      `CREATE TABLE IF NOT EXISTS distribution_route_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
        entity_type VARCHAR(40) NOT NULL, entity_id INTEGER NULL,
        action VARCHAR(40) NOT NULL, reason TEXT NULL,
        before_json TEXT NULL, after_json TEXT NULL,
        user_id INTEGER NULL,
        created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP)`,
      'CREATE INDEX IF NOT EXISTS idx_dist_blocks_zone ON distribution_blocks (zone_id)',
      'CREATE INDEX IF NOT EXISTS idx_dist_route_audit_entity ON distribution_route_audit (entity_type, entity_id, id)',
    ];
  }
  return [
    `CREATE TABLE IF NOT EXISTS distribution_zones (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
      route_days VARCHAR(255) NULL, route_sequence INT NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_blocks (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      zone_id BIGINT UNSIGNED NULL,
      name VARCHAR(255) NOT NULL, code VARCHAR(50) NULL,
      route_days VARCHAR(255) NULL, route_sequence INT NULL,
      default_salesman_id BIGINT UNSIGNED NULL,
      is_active TINYINT(1) NOT NULL DEFAULT 1,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_dist_blocks_zone (zone_id),
      KEY idx_dist_blocks_salesman (default_salesman_id),
      CONSTRAINT dist_blocks_zone_fk FOREIGN KEY (zone_id)
        REFERENCES distribution_zones (id) ON DELETE SET NULL,
      CONSTRAINT dist_blocks_salesman_fk FOREIGN KEY (default_salesman_id)
        REFERENCES distribution_salesmen (id) ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_salesman_zones (
      salesman_id BIGINT UNSIGNED NOT NULL, zone_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (salesman_id, zone_id),
      KEY idx_dist_sz_zone (zone_id),
      CONSTRAINT dist_sz_salesman_fk FOREIGN KEY (salesman_id)
        REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
      CONSTRAINT dist_sz_zone_fk FOREIGN KEY (zone_id)
        REFERENCES distribution_zones (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_salesman_blocks (
      salesman_id BIGINT UNSIGNED NOT NULL, block_id BIGINT UNSIGNED NOT NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (salesman_id, block_id),
      KEY idx_dist_sb_block (block_id),
      CONSTRAINT dist_sb_salesman_fk FOREIGN KEY (salesman_id)
        REFERENCES distribution_salesmen (id) ON DELETE CASCADE,
      CONSTRAINT dist_sb_block_fk FOREIGN KEY (block_id)
        REFERENCES distribution_blocks (id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS distribution_route_audit (
      id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      entity_type VARCHAR(40) NOT NULL, entity_id BIGINT UNSIGNED NULL,
      action VARCHAR(40) NOT NULL, reason TEXT NULL,
      before_json TEXT NULL, after_json TEXT NULL,
      user_id BIGINT UNSIGNED NULL,
      created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
      KEY idx_dist_route_audit_entity (entity_type, entity_id, id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  ];
}
const refCol = () => (isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL');
const EXTRA_COLUMNS = {
  distribution_towns: [
    ['zone_id', refCol()], ['block_id', refCol()], ['route_sequence', 'INT NULL'],
  ],
  customers: [['route_sequence', 'INT NULL'], ['route_day', 'VARCHAR(32) NULL']],
  sale_invoices: [
    ['distribution_zone_id', refCol()], ['distribution_block_id', refCol()],
    ['distribution_zone_name', 'VARCHAR(255) NULL'],
    ['distribution_block_name', 'VARCHAR(255) NULL'],
  ],
  distribution_gatepasses: [
    ['zone_id', refCol()], ['block_id', refCol()],
    ['zone_name', 'VARCHAR(255) NULL'], ['block_name', 'VARCHAR(255) NULL'],
  ],
  settings: ROUTE_SETTINGS_COLUMNS,
};

let schemaReady = null;
function ensureRouteSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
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
        } catch (_) { /* table absent on a bare DB (gatepasses pre-Module3) */ }
      }
      for (const name of ROUTE_PERMISSIONS) {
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
              AND p.name IN (${ROUTE_PERMISSIONS.map(() => '?').join(', ')})`,
          ROUTE_PERMISSIONS);
      } catch (_) { /* roles absent on bare DB */ }
    })().catch((e) => { schemaReady = null; throw e; });
  }
  return schemaReady;
}

async function audit(conn, { entityType, entityId = null, action, reason = null, before = null, after = null, userId = null }) {
  try {
    await conn.query(
      `INSERT INTO distribution_route_audit
         (entity_type, entity_id, action, reason, before_json, after_json, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [entityType, entityId, action, reason,
        before ? JSON.stringify(before) : null,
        after ? JSON.stringify(after) : null, userId]);
  } catch (_) { /* audit never blocks the master save */ }
}

async function existsRow(conn, table, id) {
  if (!id) return true;
  const [rows] = await conn.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [id]);
  return rows.length > 0;
}
async function duplicateName(conn, table, name, excludeId = null) {
  const [rows] = await conn.query(
    `SELECT id FROM ${table} WHERE LOWER(TRIM(name)) = LOWER(?)${excludeId ? ' AND id != ?' : ''} LIMIT 1`,
    excludeId ? [name, excludeId] : [name]);
  return rows.length > 0;
}

// ---- Zone / Block rows (counts + udhar, same shape as townRow) ----
async function zoneRow(conn, id) {
  const [rows] = await conn.query(
    `SELECT z.*,
       (SELECT COUNT(*) FROM distribution_blocks b WHERE b.zone_id = z.id) AS blocks_count,
       (SELECT COUNT(*) FROM distribution_towns t
         LEFT JOIN distribution_blocks b2 ON b2.id = t.block_id
        WHERE COALESCE(t.zone_id, b2.zone_id) = z.id) AS towns_count,
       (SELECT COUNT(*) FROM customers c
         JOIN distribution_towns t2 ON t2.id = c.town_id
         LEFT JOIN distribution_blocks b3 ON b3.id = t2.block_id
        WHERE COALESCE(t2.zone_id, b3.zone_id) = z.id) AS customers_count,
       (SELECT COALESCE(SUM(si.total - si.total_receive), 0) FROM sale_invoices si
         JOIN customers c2 ON c2.id = si.customer_id
         JOIN distribution_towns t3 ON t3.id = c2.town_id
         LEFT JOIN distribution_blocks b4 ON b4.id = t3.block_id
        WHERE COALESCE(t3.zone_id, b4.zone_id) = z.id
          AND (si.status IS NULL OR si.status != 'reversed')) AS udhar
     FROM distribution_zones z WHERE z.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  const r = rows[0];
  return {
    ...r, id: Number(r.id),
    is_active: Number(r.is_active ?? 1),
    route_sequence: r.route_sequence === null ? null : Number(r.route_sequence),
    blocks_count: Number(r.blocks_count), towns_count: Number(r.towns_count),
    customers_count: Number(r.customers_count), udhar: r2(r.udhar),
  };
}
async function blockRow(conn, id) {
  const [rows] = await conn.query(
    `SELECT b.*, z.name AS zone_name, s.name AS default_salesman_name,
       (SELECT COUNT(*) FROM distribution_towns t WHERE t.block_id = b.id) AS towns_count,
       (SELECT COUNT(*) FROM customers c
         JOIN distribution_towns t2 ON t2.id = c.town_id
        WHERE t2.block_id = b.id) AS customers_count,
       (SELECT COALESCE(SUM(si.total - si.total_receive), 0) FROM sale_invoices si
         JOIN customers c2 ON c2.id = si.customer_id
         JOIN distribution_towns t3 ON t3.id = c2.town_id
        WHERE t3.block_id = b.id
          AND (si.status IS NULL OR si.status != 'reversed')) AS udhar
     FROM distribution_blocks b
     LEFT JOIN distribution_zones z ON z.id = b.zone_id
     LEFT JOIN distribution_salesmen s ON s.id = b.default_salesman_id
     WHERE b.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  const r = rows[0];
  return {
    ...r, id: Number(r.id),
    zone_id: r.zone_id ? Number(r.zone_id) : null,
    default_salesman_id: r.default_salesman_id ? Number(r.default_salesman_id) : null,
    is_active: Number(r.is_active ?? 1),
    route_sequence: r.route_sequence === null ? null : Number(r.route_sequence),
    towns_count: Number(r.towns_count), customers_count: Number(r.customers_count),
    udhar: r2(r.udhar),
  };
}

async function validateMaster(conn, kind, body, excludeId = null) {
  const table = kind === 'zone' ? 'distribution_zones' : 'distribution_blocks';
  const label = kind === 'zone' ? 'zone' : 'block';
  const data = {};
  if (body.name !== undefined) {
    data.name = cleanStr(body.name);
    if (!data.name) vfail('name', `The ${label} name is required.`);
    if (await duplicateName(conn, table, data.name, excludeId)) {
      vfail('name', `A ${label} with this name already exists.`);
    }
  }
  if (body.code !== undefined) data.code = cleanStr(body.code, 50);
  if (body.route_days !== undefined) {
    const days = normalizeRouteDays(body.route_days);
    if (body.route_days && (Array.isArray(body.route_days) ? body.route_days.length : String(body.route_days).trim()) && !days) {
      vfail('route_days', 'Route days must be weekday names (Monday to Sunday).');
    }
    data.route_days = days;
  }
  if (body.route_sequence !== undefined) {
    data.route_sequence = normalizeSequence(body.route_sequence);
    if (Number.isNaN(data.route_sequence)) {
      vfail('route_sequence', 'Route sequence must be a whole number (1, 2, 3…) or empty.');
    }
  }
  if (body.is_active !== undefined) {
    data.is_active = (body.is_active === true || body.is_active === 1
      || body.is_active === '1' || String(body.is_active).toLowerCase() === 'true') ? 1 : 0;
  }
  if (kind === 'block') {
    if (body.zone_id !== undefined) {
      data.zone_id = cleanId(body.zone_id);
      if (Number.isNaN(data.zone_id)) vfail('zone_id', 'The zone must be a valid id.');
      if (!(await existsRow(conn, 'distribution_zones', data.zone_id))) {
        vfail('zone_id', 'The selected zone does not exist.');
      }
    }
    if (body.default_salesman_id !== undefined) {
      data.default_salesman_id = cleanId(body.default_salesman_id);
      if (Number.isNaN(data.default_salesman_id)) {
        vfail('default_salesman_id', 'The default salesman must be a valid id.');
      }
      if (!(await existsRow(conn, 'distribution_salesmen', data.default_salesman_id))) {
        vfail('default_salesman_id', 'The selected salesman does not exist.');
      }
    }
  }
  return data;
}

async function createMaster(conn, kind, body, user) {
  if (!cleanStr(body?.name)) vfail('name', `The ${kind} name is required.`);
  const data = await validateMaster(conn, kind, body || {});
  const table = kind === 'zone' ? 'distribution_zones' : 'distribution_blocks';
  const fields = Object.keys(data);
  const [ins] = await conn.query(
    `INSERT INTO ${table} (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
    fields.map((f) => data[f]));
  const row = kind === 'zone' ? await zoneRow(conn, ins.insertId) : await blockRow(conn, ins.insertId);
  await audit(conn, { entityType: kind, entityId: row.id, action: 'created', after: row, userId: user?.id });
  return row;
}
async function updateMaster(conn, kind, id, body, user) {
  const before = kind === 'zone' ? await zoneRow(conn, id) : await blockRow(conn, id);
  if (!before) fail(404, `${kind === 'zone' ? 'Zone' : 'Block'} not found`);
  const data = await validateMaster(conn, kind, body || {}, Number(id));
  // Moving a block to another zone must not strand its towns: a town
  // pinned to the old zone would then contradict its block.
  if (kind === 'block' && data.zone_id !== undefined
    && Number(data.zone_id || 0) !== Number(before.zone_id || 0) && data.zone_id) {
    const [conflicts] = await conn.query(
      `SELECT name FROM distribution_towns
        WHERE block_id = ? AND zone_id IS NOT NULL AND zone_id != ? LIMIT 5`,
      [id, data.zone_id]);
    if (conflicts.length) {
      vfail('zone_id', `Towns ${conflicts.map((c) => c.name).join(', ')} are pinned to another zone. `
        + 'Change those towns first, or clear their zone.');
    }
  }
  const fields = Object.keys(data);
  if (fields.length) {
    const table = kind === 'zone' ? 'distribution_zones' : 'distribution_blocks';
    await conn.query(
      `UPDATE ${table} SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
      [...fields.map((f) => data[f]), id]);
  }
  const row = kind === 'zone' ? await zoneRow(conn, id) : await blockRow(conn, id);
  await audit(conn, { entityType: kind, entityId: Number(id), action: 'updated', before, after: row, userId: user?.id });
  return row;
}
async function deleteMaster(conn, kind, id, user) {
  const before = kind === 'zone' ? await zoneRow(conn, id) : await blockRow(conn, id);
  if (!before) fail(404, `${kind === 'zone' ? 'Zone' : 'Block'} not found`);
  const refsSql = kind === 'zone'
    ? `SELECT (SELECT COUNT(*) FROM distribution_blocks WHERE zone_id = ?)
            + (SELECT COUNT(*) FROM distribution_towns WHERE zone_id = ?)
            + (SELECT COUNT(*) FROM sale_invoices WHERE distribution_zone_id = ?) AS n`
    : `SELECT (SELECT COUNT(*) FROM distribution_towns WHERE block_id = ?)
            + (SELECT COUNT(*) FROM sale_invoices WHERE distribution_block_id = ?) AS n`;
  const [[refs]] = await conn.query(refsSql, kind === 'zone' ? [id, id, id] : [id, id]);
  if (Number(refs.n) > 0) {
    vfail('id', `Cannot delete: towns, blocks or invoices use this ${kind}. Mark inactive instead.`);
  }
  await conn.query(
    `DELETE FROM ${kind === 'zone' ? 'distribution_zones' : 'distribution_blocks'} WHERE id = ?`, [id]);
  await audit(conn, { entityType: kind, entityId: Number(id), action: 'deleted', before, userId: user?.id });
  return before;
}
async function listMasters(conn, kind, { search = '', zoneId = null } = {}) {
  const table = kind === 'zone' ? 'distribution_zones' : 'distribution_blocks';
  const where = [];
  const params = [];
  if (search) { where.push('(name LIKE ? OR code LIKE ?)'); params.push(`%${search}%`, `%${search}%`); }
  if (kind === 'block' && zoneId) { where.push('zone_id = ?'); params.push(Number(zoneId)); }
  const [rows] = await conn.query(
    `SELECT id FROM ${table} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY COALESCE(route_sequence, 999999), name LIMIT 1000`, params);
  const out = [];
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    out.push(kind === 'zone' ? await zoneRow(conn, r.id) : await blockRow(conn, r.id));
  }
  return out;
}

// Validate a town's zone/block assignment (used by towns CRUD).
// Returns { zone_id, block_id } effective values to store: the town
// keeps its explicit zone; when only a block is picked the block's
// zone is stored too, so every reader sees one truth.
async function validateTownRoute(conn, { zoneId, blockId }) {
  const zone = cleanId(zoneId);
  const block = cleanId(blockId);
  if (Number.isNaN(zone)) vfail('zone_id', 'The zone must be a valid id.');
  if (Number.isNaN(block)) vfail('block_id', 'The block must be a valid id.');
  if (!(await existsRow(conn, 'distribution_zones', zone))) {
    vfail('zone_id', 'The selected zone does not exist.');
  }
  let blockRowData = null;
  if (block) {
    const [rows] = await conn.query(
      'SELECT id, name, zone_id FROM distribution_blocks WHERE id = ? LIMIT 1', [block]);
    if (!rows.length) vfail('block_id', 'The selected block does not exist.');
    blockRowData = rows[0];
  }
  const err = hierarchyError({ townZoneId: zone, block: blockRowData });
  if (err) vfail('block_id', err);
  return { zone_id: effectiveZoneId({ townZoneId: zone, block: blockRowData }), block_id: block };
}

// Salesman route assignments (zones/blocks beside existing towns).
async function syncSalesmanRoutes(conn, salesmanId, { zoneIds, blockIds } = {}, user = null) {
  const sync = async (ids, table, col, master, field) => {
    if (ids === undefined) return;
    let list = ids;
    if (typeof list === 'string') {
      try { list = JSON.parse(list); } catch (_) { list = list.split(','); }
    }
    if (!Array.isArray(list)) vfail(field, `${field} must be a list of ids.`);
    const clean = [...new Set(list.map(Number).filter((x) => Number.isInteger(x) && x > 0))];
    if (clean.length > 500) vfail(field, `${field} has too many ids.`);
    for (const id of clean) {
      // eslint-disable-next-line no-await-in-loop
      if (!(await existsRow(conn, master, id))) vfail(field, `${master === 'distribution_zones' ? 'Zone' : 'Block'} ${id} does not exist.`);
    }
    await conn.query(`DELETE FROM ${table} WHERE salesman_id = ?`, [salesmanId]);
    for (const id of clean) {
      // eslint-disable-next-line no-await-in-loop
      await conn.query(`INSERT IGNORE INTO ${table} (salesman_id, ${col}) VALUES (?, ?)`, [salesmanId, id]);
    }
    await audit(conn, {
      entityType: 'salesman', entityId: Number(salesmanId),
      action: `route_${col}s_set`, after: { [field]: clean }, userId: user?.id,
    });
  };
  await sync(zoneIds, 'distribution_salesman_zones', 'zone_id', 'distribution_zones', 'zone_ids');
  await sync(blockIds, 'distribution_salesman_blocks', 'block_id', 'distribution_blocks', 'block_ids');
}

// ---- Tree + money reconcile ----
// One pass over customers with due (aging truth is supplied by the
// caller as a Map party_id -> due, so Recovery == Aging exactly).
function routeReconcile(rows) {
  // rows: { zone_id, zone_name, block_id, block_name, town_id,
  //         town_name, total_due }
  const bucket = (map, key, label, idField, id) => {
    if (!map.has(key)) {
      map.set(key, { [idField]: id, name: label, total_due: 0, customer_count: 0 });
    }
    return map.get(key);
  };
  const zones = new Map(); const blocks = new Map(); const towns = new Map();
  let total = 0; let unassigned = 0; let unassignedCount = 0;
  for (const r of rows) {
    const due = r2(r.total_due);
    total = r2(total + due);
    const z = bucket(zones, r.zone_id || 'unassigned', r.zone_name || 'Unassigned', 'zone_id', r.zone_id || null);
    z.total_due = r2(z.total_due + due); z.customer_count += 1;
    const b = bucket(blocks, r.block_id || 'unassigned', r.block_name || 'Unassigned', 'block_id', r.block_id || null);
    b.total_due = r2(b.total_due + due); b.customer_count += 1;
    const t = bucket(towns, r.town_id || 'unassigned', r.town_name || 'Unassigned', 'town_id', r.town_id || null);
    t.total_due = r2(t.total_due + due); t.customer_count += 1;
    if (!r.zone_id && !r.block_id) { unassigned = r2(unassigned + due); unassignedCount += 1; }
  }
  const sum = (map) => r2([...map.values()].reduce((s, x) => s + x.total_due, 0));
  return {
    total_due: total,
    zones: [...zones.values()],
    blocks: [...blocks.values()],
    towns: [...towns.values()],
    unassigned: { total_due: unassigned, customer_count: unassignedCount },
    reconciles: sum(zones) === total && sum(blocks) === total && sum(towns) === total,
  };
}

async function routeTree(conn) {
  const [zones] = await conn.query(
    'SELECT * FROM distribution_zones ORDER BY COALESCE(route_sequence, 999999), name');
  const [blocks] = await conn.query(
    `SELECT b.*, z.name AS zone_name FROM distribution_blocks b
      LEFT JOIN distribution_zones z ON z.id = b.zone_id
      ORDER BY COALESCE(b.route_sequence, 999999), b.name`);
  const [towns] = await conn.query(
    `SELECT t.*, z.name AS zone_name, b.name AS block_name,
       (SELECT COUNT(*) FROM customers c WHERE c.town_id = t.id) AS customers_count,
       (SELECT COUNT(*) FROM distribution_areas a WHERE a.town_id = t.id) AS areas_count
     FROM distribution_towns t
     LEFT JOIN distribution_zones z ON z.id = t.zone_id
     LEFT JOIN distribution_blocks b ON b.id = t.block_id
     ORDER BY COALESCE(t.route_sequence, 999999), t.name`);
  const [areas] = await conn.query(
    'SELECT id, town_id, name FROM distribution_areas ORDER BY name');
  const areasByTown = new Map();
  for (const a of areas) {
    const k = Number(a.town_id);
    if (!areasByTown.has(k)) areasByTown.set(k, []);
    areasByTown.get(k).push({ id: Number(a.id), name: a.name });
  }
  const townNode = (t) => ({
    id: Number(t.id), name: t.name, code: t.code || null,
    zone_id: t.zone_id ? Number(t.zone_id) : null, zone_name: t.zone_name || null,
    block_id: t.block_id ? Number(t.block_id) : null, block_name: t.block_name || null,
    route_sequence: t.route_sequence === null ? null : Number(t.route_sequence),
    supply_days: t.supply_days || null,
    customers_count: Number(t.customers_count),
    areas: areasByTown.get(Number(t.id)) || [],
  });
  const blockNode = (b) => ({
    id: Number(b.id), name: b.name, code: b.code || null,
    zone_id: b.zone_id ? Number(b.zone_id) : null, zone_name: b.zone_name || null,
    route_days: b.route_days || null,
    route_sequence: b.route_sequence === null ? null : Number(b.route_sequence),
    is_active: Number(b.is_active ?? 1),
    towns: towns.filter((t) => Number(t.block_id || 0) === Number(b.id)).map(townNode),
  });
  const zoneNodes = zones.map((z) => ({
    id: Number(z.id), name: z.name, code: z.code || null,
    route_days: z.route_days || null,
    route_sequence: z.route_sequence === null ? null : Number(z.route_sequence),
    is_active: Number(z.is_active ?? 1),
    blocks: blocks.filter((b) => Number(b.zone_id || 0) === Number(z.id)).map(blockNode),
    towns_without_block: towns
      .filter((t) => Number(t.zone_id || 0) === Number(z.id) && !t.block_id).map(townNode),
  }));
  const [[cust]] = await conn.query(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN town_id IS NULL THEN 1 ELSE 0 END) AS no_town
     FROM customers`).catch(() => [[{ total: 0, no_town: 0 }]]);
  return {
    zones: zoneNodes,
    blocks_without_zone: blocks.filter((b) => !b.zone_id).map(blockNode),
    towns_unassigned: towns.filter((t) => !t.zone_id && !t.block_id).map(townNode),
    customers_without_town: Number(cust?.no_town || 0),
    customers_total: Number(cust?.total || 0),
  };
}

// ---- PD2010 AREA -> TOWN -> BLOCK (+ ZONE) migration ----
// Rows: { area, town, block, zone, customer_id?/customer_name?,
//         route_day?, route_sequence? } (PD2010 spellings accepted).
// Preview writes NOTHING. Apply needs confirm:true + manage perm
// (route layer), is idempotent (match by name, reuse, never
// duplicate), creates masters only as needed, assigns towns and —
// when a customer is identified — that customer's town/area/route.
// It never posts money and never deletes anything.
function normalizePd2010Row(raw, index) {
  const pick = (names) => {
    for (const key of Object.keys(raw || {})) {
      if (names.includes(key.toLowerCase())) return raw[key];
    }
    return undefined;
  };
  const row = {
    index,
    area: cleanStr(pick(['area', 'area_name', 'area_code'])),
    town: cleanStr(pick(['town', 'town_name', 'town_code', 'city'])),
    block: cleanStr(pick(['block', 'block_name', 'block_code'])),
    zone: cleanStr(pick(['zone', 'zone_name', 'zone_code'])),
    customer_id: cleanId(pick(['customer_id'])),
    customer_name: cleanStr(pick(['customer_name', 'customer', 'party_name'])),
    route_day: normalizeRouteDays(pick(['route_day', 'supply_day', 'day'])),
    route_sequence: normalizeSequence(pick(['route_sequence', 'sequence', 'seq'])),
    errors: [],
  };
  if (!row.town && !row.block && !row.zone) {
    row.errors.push('Row has no town, block or zone — nothing to map.');
  }
  if (Number.isNaN(row.customer_id)) row.errors.push('customer_id is not a valid id.');
  if (Number.isNaN(row.route_sequence)) row.errors.push('route_sequence must be a whole number.');
  return row;
}

async function pd2010Discover(conn) {
  let tables = [];
  try {
    if (isSqlite) {
      const [rows] = await conn.query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) LIKE 'pd2010%'");
      tables = rows.map((r) => r.name);
    } else {
      const [rows] = await conn.query(
        `SELECT TABLE_NAME AS name FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) LIKE 'pd2010%'`);
      tables = rows.map((r) => r.name);
    }
  } catch (_) { tables = []; }
  const routeTable = tables.find((t) => /(area|town|block|zone|route|customer)/i.test(t)
    && /^[A-Za-z0-9_]+$/.test(t));
  return { tables, routeTable: routeTable || null };
}

async function pd2010Preview(conn, body = {}) {
  let rawRows = Array.isArray(body.rows) ? body.rows : null;
  let source = 'supplied_rows';
  let tablesFound = [];
  if (!rawRows || !rawRows.length) {
    const { tables, routeTable } = await pd2010Discover(conn);
    tablesFound = tables;
    if (!routeTable) {
      return {
        source: 'pd2010_area_town_block', available: false, rows: [],
        counts: { rows: 0, valid: 0, errors: 0, unmatched: 0, unassigned: 0 },
        tables_found: tables, posted: false,
        note: 'No PD2010 AREA/TOWN/BLOCK audit table is present in this database. '
          + 'Send rows to POST /api/distribution/routes/pd2010-preview as '
          + '{ rows: [{ area, town, block, zone, customer_id }] } to preview the mapping. '
          + 'Preview writes nothing; apply needs confirm:true and posts no money.',
      };
    }
    const [raw] = await conn.query(`SELECT * FROM \`${routeTable}\` LIMIT 5000`).catch(() => [[]]);
    rawRows = raw;
    source = `pd2010_table:${routeTable}`;
  }
  const [zones] = await conn.query('SELECT id, name FROM distribution_zones');
  const [blocks] = await conn.query('SELECT id, name, zone_id FROM distribution_blocks');
  const [towns] = await conn.query('SELECT id, name, zone_id, block_id FROM distribution_towns');
  const [customers] = await conn.query('SELECT id, name, town_id FROM customers LIMIT 20000')
    .catch(() => [[]]);
  const byName = (list) => new Map(list.map((x) => [normalizeName(x.name), x]));
  const zoneBy = byName(zones); const blockBy = byName(blocks);
  const townBy = byName(towns); const custByName = byName(customers);
  const custById = new Map(customers.map((c) => [Number(c.id), c]));
  const rows = rawRows.slice(0, 5000).map((raw, i) => {
    const r = normalizePd2010Row(raw, i);
    const zone = r.zone ? zoneBy.get(normalizeName(r.zone)) : null;
    const block = r.block ? blockBy.get(normalizeName(r.block)) : null;
    const town = r.town ? townBy.get(normalizeName(r.town)) : null;
    const customer = r.customer_id ? custById.get(r.customer_id)
      : (r.customer_name ? custByName.get(normalizeName(r.customer_name)) : null);
    if ((r.customer_id || r.customer_name) && !customer) {
      r.errors.push('Customer not found — row will map masters only.');
    }
    if (block && zone && block.zone_id && Number(block.zone_id) !== Number(zone.id)) {
      r.errors.push('Block already belongs to a different zone.');
    }
    const unmatched = [];
    if (r.zone && !zone) unmatched.push('zone');
    if (r.block && !block) unmatched.push('block');
    if (r.town && !town) unmatched.push('town');
    return {
      ...r,
      customer_id: customer ? Number(customer.id) : (Number.isNaN(r.customer_id) ? null : r.customer_id),
      matched: {
        zone_id: zone ? Number(zone.id) : null,
        block_id: block ? Number(block.id) : null,
        town_id: town ? Number(town.id) : null,
        customer_id: customer ? Number(customer.id) : null,
      },
      will_create: unmatched,
      unassigned: !r.zone && !r.block,
    };
  });
  const counts = {
    rows: rows.length,
    valid: rows.filter((r) => !r.errors.length).length,
    errors: rows.filter((r) => r.errors.length).length,
    unmatched: rows.filter((r) => r.will_create.length).length,
    unassigned: rows.filter((r) => r.unassigned).length,
    zones_to_create: new Set(rows.filter((r) => r.zone && !r.matched.zone_id)
      .map((r) => normalizeName(r.zone))).size,
    blocks_to_create: new Set(rows.filter((r) => r.block && !r.matched.block_id)
      .map((r) => normalizeName(r.block))).size,
    towns_to_create: new Set(rows.filter((r) => r.town && !r.matched.town_id)
      .map((r) => normalizeName(r.town))).size,
    customers_to_assign: rows.filter((r) => r.matched.customer_id).length,
  };
  return {
    source, available: true, rows, counts,
    tables_found: tablesFound, posted: false,
    note: 'Preview only — nothing was written and no money posts. '
      + 'Apply with confirm:true to create missing masters and assign towns/customers. '
      + 'Re-applying the same rows changes nothing (idempotent).',
  };
}

async function pd2010Apply(conn, body = {}, user = null) {
  if (body.confirm !== true) {
    vfail('confirm', 'Confirm first: send confirm:true after checking the preview. Nothing was changed.');
  }
  const preview = await pd2010Preview(conn, body);
  if (!preview.available) {
    vfail('rows', preview.note);
  }
  const created = { zones: 0, blocks: 0, towns: 0, areas: 0 };
  let townsAssigned = 0; let customersAssigned = 0; let skipped = 0;
  const findOrCreate = async (table, name, extra = {}) => {
    const [existing] = await conn.query(
      `SELECT * FROM ${table} WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1`, [name]);
    if (existing.length) return { row: existing[0], created: false };
    const fields = ['name', ...Object.keys(extra)];
    const [ins] = await conn.query(
      `INSERT INTO ${table} (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
      [name, ...Object.values(extra)]);
    const [rows] = await conn.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [ins.insertId]);
    return { row: rows[0], created: true };
  };
  for (const r of preview.rows) {
    if (r.errors.some((e) => e.includes('different zone') || e.includes('nothing to map'))) {
      skipped += 1;
      continue;
    }
    let zone = null; let block = null; let town = null;
    if (r.zone) {
      const z = await findOrCreate('distribution_zones', r.zone,
        r.route_day ? { route_days: r.route_day } : {});
      zone = z.row; if (z.created) created.zones += 1;
    }
    if (r.block) {
      const b = await findOrCreate('distribution_blocks', r.block, {
        ...(zone ? { zone_id: zone.id } : {}),
        ...(r.route_day ? { route_days: r.route_day } : {}),
      });
      block = b.row; if (b.created) created.blocks += 1;
      if (!block.zone_id && zone) {
        await conn.query('UPDATE distribution_blocks SET zone_id = ? WHERE id = ?', [zone.id, block.id]);
        block = { ...block, zone_id: zone.id };
      }
    }
    if (r.town) {
      const t = await findOrCreate('distribution_towns', r.town, {});
      town = t.row; if (t.created) created.towns += 1;
      const effZone = zone ? Number(zone.id) : (block?.zone_id ? Number(block.zone_id) : null);
      if (Number(town.zone_id || 0) !== Number(effZone || 0)
        || Number(town.block_id || 0) !== Number(block?.id || 0)) {
        // Only fill/align: never clear an existing assignment with a
        // blank PD2010 value.
        const newZone = effZone || town.zone_id || null;
        const newBlock = block ? Number(block.id) : (town.block_id || null);
        if (Number(town.zone_id || 0) !== Number(newZone || 0)
          || Number(town.block_id || 0) !== Number(newBlock || 0)) {
          await conn.query(
            'UPDATE distribution_towns SET zone_id = ?, block_id = ? WHERE id = ?',
            [newZone, newBlock, town.id]);
          townsAssigned += 1;
          town = { ...town, zone_id: newZone, block_id: newBlock };
        }
      }
    }
    let areaId = null;
    if (r.area && town) {
      const [existing] = await conn.query(
        'SELECT id FROM distribution_areas WHERE town_id = ? AND LOWER(TRIM(name)) = LOWER(?) LIMIT 1',
        [town.id, r.area]);
      if (existing.length) areaId = Number(existing[0].id);
      else {
        const [ins] = await conn.query(
          'INSERT INTO distribution_areas (town_id, name) VALUES (?, ?)', [town.id, r.area]);
        areaId = Number(ins.insertId);
        created.areas += 1;
      }
    }
    if (r.matched.customer_id && (town || areaId || r.route_day || r.route_sequence !== null)) {
      const sets = []; const vals = [];
      if (town) { sets.push('town_id = ?'); vals.push(town.id); }
      if (areaId) { sets.push('area_id = ?', 'area_name = ?'); vals.push(areaId, r.area); }
      if (r.route_day) { sets.push('route_day = ?'); vals.push(r.route_day); }
      if (r.route_sequence !== null && !Number.isNaN(r.route_sequence)) {
        sets.push('route_sequence = ?'); vals.push(r.route_sequence);
      }
      if (sets.length) {
        const [before] = await conn.query(
          'SELECT town_id, area_id, route_day, route_sequence FROM customers WHERE id = ? LIMIT 1',
          [r.matched.customer_id]);
        await conn.query(
          `UPDATE customers SET ${sets.join(', ')} WHERE id = ?`,
          [...vals, r.matched.customer_id]);
        const b = before[0] || {};
        if (Number(b.town_id || 0) !== Number(town?.id || b.town_id || 0)
          || Number(b.area_id || 0) !== Number(areaId || b.area_id || 0)) {
          customersAssigned += 1;
        }
      }
    }
  }
  const result = {
    applied: true, posted: false, created,
    towns_assigned: townsAssigned, customers_assigned: customersAssigned,
    skipped, counts: preview.counts,
    note: 'Masters/assignments only — no money posted. Re-applying is safe (idempotent).',
  };
  await audit(conn, {
    entityType: 'pd2010_migration', action: 'applied',
    reason: cleanStr(body.reason, 2000), after: result, userId: user?.id,
  });
  return result;
}

module.exports = {
  WEEKDAYS, REQUIRE_ROUTE_MODES, ROUTE_PERMISSIONS, ROUTE_SETTINGS_COLUMNS,
  normalizeRequireRouteMode, normalizeRouteDays, normalizeSequence, normalizeName,
  hierarchyError, effectiveZoneId, routeGateDecision,
  ensureRouteSchema, _tableDdl: tableDdl, _extraColumns: EXTRA_COLUMNS,
  audit, zoneRow, blockRow, listMasters, createMaster, updateMaster, deleteMaster,
  validateTownRoute, syncSalesmanRoutes, routeTree, routeReconcile,
  normalizePd2010Row, pd2010Preview, pd2010Apply,
};
