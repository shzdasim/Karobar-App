// Distribution Module 1 API (2026-12-27): context, masters CRUD
// (towns/areas/salesmen/companies) and customer licence/NTN documents.
// Mounted at /api (paths are /distribution/* and
// /customers/:id/documents*) BEFORE the customers router so document
// routes win over the generic customer CRUD.
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm, can } = require('../auth');
const dist = require('../services/distribution');
const routeSvc = require('../services/distributionRoutes');
const { signedStorageUrl } = require('../services/signedUrls');
const { recordHistory } = require('../services/documentHistory');
const { storageRoot, resolveStorageFile } = require('./storageFiles');

const router = express.Router();
router.use('/distribution', authMiddleware);
router.use('/customers', authMiddleware);
// Module 5: non-buyer API blocked; expired = read-only (collect/export allowed).
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await dist.ensureDistributionSchema(); } catch (_) { /* migrator backstop */ }
  next();
});

const viewPerm = requirePerm('distribution.view', 'distribution.manage');
const managePerm = requirePerm('distribution.manage');

function cleanStr(v, max = 255) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s.slice(0, max);
}
function cleanId(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : NaN;
}
function idList(v) {
  if (v === undefined) return undefined;
  let list = v;
  if (typeof v === 'string') {
    try { list = JSON.parse(v); } catch (_) { list = v.split(','); }
  }
  if (!Array.isArray(list)) return null;
  const ids = [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  return ids.length <= 500 ? ids : null;
}
async function exists(table, id) {
  if (!id) return true;
  const [rows] = await pool.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [id]);
  return rows.length > 0;
}
async function duplicateName(table, name, excludeId = null) {
  const [rows] = await pool.query(
    `SELECT id FROM ${table} WHERE LOWER(TRIM(name)) = LOWER(?)${excludeId ? ' AND id != ?' : ''} LIMIT 1`,
    excludeId ? [name, excludeId] : [name]);
  return rows.length > 0;
}
function searchWhere(req, cols) {
  const q = String(req.query.q || req.query.search || '').trim();
  if (!q) return { sql: '', params: [] };
  return {
    sql: ` WHERE (${cols.map((c) => `${c} LIKE ?`).join(' OR ')})`,
    params: cols.map(() => `%${q}%`),
  };
}

// GET /api/distribution/context — any logged-in user (sidebar gating);
// carries no sensitive data.
router.get('/distribution/context', async (req, res, next) => {
  try {
    res.json(await dist.distributionContext());
  } catch (e) { next(e); }
});

// ---- Towns ----
async function townRow(id) {
  const [rows] = await pool.query(
    `SELECT t.*, s.name AS default_salesman_name,
       z.name AS zone_name, b.name AS block_name,
       (SELECT COUNT(*) FROM distribution_areas a WHERE a.town_id = t.id) AS areas_count,
       (SELECT COUNT(*) FROM customers c WHERE c.town_id = t.id) AS customers_count,
       (SELECT COALESCE(SUM(si.total - si.total_receive), 0) FROM sale_invoices si
         JOIN customers c2 ON c2.id = si.customer_id
        WHERE c2.town_id = t.id AND (si.status IS NULL OR si.status != 'reversed')) AS udhar
     FROM distribution_towns t
     LEFT JOIN distribution_salesmen s ON s.id = t.default_salesman_id
     LEFT JOIN distribution_zones z ON z.id = t.zone_id
     LEFT JOIN distribution_blocks b ON b.id = t.block_id
     WHERE t.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  const [areas] = await pool.query(
    'SELECT id, town_id, name FROM distribution_areas WHERE town_id = ? ORDER BY name', [id]);
  return {
    ...rows[0],
    zone_id: rows[0].zone_id ? Number(rows[0].zone_id) : null,
    block_id: rows[0].block_id ? Number(rows[0].block_id) : null,
    route_sequence: rows[0].route_sequence === null || rows[0].route_sequence === undefined
      ? null : Number(rows[0].route_sequence),
    areas_count: Number(rows[0].areas_count),
    customers_count: Number(rows[0].customers_count),
    udhar: Math.round(Number(rows[0].udhar || 0) * 100) / 100,
    areas: areas.map((a) => ({ id: Number(a.id), town_id: Number(a.town_id), name: a.name })),
  };
}
async function syncTownAreas(townId, names) {
  if (names === undefined) return;
  const wanted = [...new Set((Array.isArray(names) ? names : [])
    .map((n) => String(n || '').trim()).filter(Boolean))].slice(0, 200);
  const [existing] = await pool.query(
    'SELECT id, name FROM distribution_areas WHERE town_id = ?', [townId]);
  const byLower = new Map(existing.map((a) => [String(a.name).toLowerCase(), a]));
  for (const name of wanted) {
    if (!byLower.has(name.toLowerCase())) {
      // eslint-disable-next-line no-await-in-loop
      await pool.query('INSERT INTO distribution_areas (town_id, name) VALUES (?, ?)', [townId, name]);
    }
  }
  for (const a of existing) {
    if (wanted.some((n) => n.toLowerCase() === String(a.name).toLowerCase())) continue;
    // A removed area still referenced by a customer/invoice is kept, so
    // history never points at a vanished area.
    // eslint-disable-next-line no-await-in-loop
    const [[refs]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM customers WHERE area_id = ?)
            + (SELECT COUNT(*) FROM sale_invoices WHERE distribution_area_id = ?) AS n`,
      [a.id, a.id]);
    if (Number(refs.n) === 0) {
      // eslint-disable-next-line no-await-in-loop
      await pool.query('DELETE FROM distribution_areas WHERE id = ?', [a.id]);
    }
  }
}
async function validateTown(body, excludeId = null, existing = null) {
  const errors = {};
  const data = {};
  if (body.name !== undefined) {
    data.name = cleanStr(body.name);
    if (!data.name) errors.name = ['The name field is required.'];
    else if (await duplicateName('distribution_towns', data.name, excludeId)) {
      errors.name = ['A town with this name already exists.'];
    }
  }
  if (body.code !== undefined) data.code = cleanStr(body.code, 50);
  if (body.supply_days !== undefined) {
    data.supply_days = Array.isArray(body.supply_days)
      ? body.supply_days.map((d) => String(d).trim()).filter(Boolean).join(', ') || null
      : cleanStr(body.supply_days);
  }
  if (body.default_salesman_id !== undefined) {
    data.default_salesman_id = cleanId(body.default_salesman_id);
    if (Number.isNaN(data.default_salesman_id)) errors.default_salesman_id = ['The default salesman must be a valid id.'];
    else if (!(await exists('distribution_salesmen', data.default_salesman_id))) {
      errors.default_salesman_id = ['The selected salesman does not exist.'];
    }
  }
  if (body.zone_id !== undefined || body.block_id !== undefined) {
    try {
      const eff = await routeSvc.validateTownRoute(pool, {
        zoneId: body.zone_id !== undefined ? body.zone_id : existing?.zone_id,
        blockId: body.block_id !== undefined ? body.block_id : existing?.block_id,
      });
      data.zone_id = eff.zone_id;
      data.block_id = eff.block_id;
    } catch (e) {
      const field = Object.keys(e.body?.errors || {})[0] || 'block_id';
      errors[field] = [e.message];
    }
  }
  if (body.route_sequence !== undefined) {
    data.route_sequence = routeSvc.normalizeSequence(body.route_sequence);
    if (Number.isNaN(data.route_sequence)) {
      errors.route_sequence = ['Route sequence must be a whole number (1, 2, 3…) or empty.'];
    }
  }
  return { data, errors };
}
router.get('/distribution/towns', viewPerm, async (req, res, next) => {
  try {
    const w = searchWhere(req, ['t.name', 't.code']);
    const conds = [];
    const extraParams = [];
    if (req.query.zone_id) { conds.push('t.zone_id = ?'); extraParams.push(Number(req.query.zone_id)); }
    if (req.query.block_id) { conds.push('t.block_id = ?'); extraParams.push(Number(req.query.block_id)); }
    const whereSql = conds.length
      ? `${w.sql ? `${w.sql} AND ` : ' WHERE '}${conds.join(' AND ')}` : w.sql;
    const [rows] = await pool.query(
      `SELECT t.id FROM distribution_towns t${whereSql}
        ORDER BY COALESCE(t.route_sequence, 999999), t.name LIMIT 1000`,
      [...w.params, ...extraParams]);
    const out = [];
    for (const r of rows) out.push(await townRow(r.id)); // eslint-disable-line no-await-in-loop
    res.json(serialize(out));
  } catch (e) { next(e); }
});
router.post('/distribution/towns', managePerm, async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!cleanStr(body.name)) return validationError(res, { name: ['The name field is required.'] });
    const { data, errors } = await validateTown(body);
    if (Object.keys(errors).length) return validationError(res, errors);
    const fields = Object.keys(data);
    const [ins] = await pool.query(
      `INSERT INTO distribution_towns (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
      fields.map((f) => data[f]));
    await syncTownAreas(ins.insertId, body.areas);
    const createdTown = await townRow(ins.insertId);
    await routeSvc.audit(pool, {
      entityType: 'town', entityId: Number(ins.insertId), action: 'created',
      after: createdTown, userId: req.user?.id,
    });
    res.status(201).json(serialize(createdTown));
  } catch (e) { next(e); }
});
router.get('/distribution/towns/:id', viewPerm, async (req, res, next) => {
  try {
    const row = await townRow(req.params.id);
    if (!row) return res.status(404).json({ message: 'Town not found' });
    res.json(serialize(row));
  } catch (e) { next(e); }
});
router.put('/distribution/towns/:id', managePerm, async (req, res, next) => {
  try {
    const existing = await townRow(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Town not found' });
    const body = req.body || {};
    const { data, errors } = await validateTown(body, Number(req.params.id), existing);
    if (Object.keys(errors).length) return validationError(res, errors);
    const fields = Object.keys(data);
    if (fields.length) {
      await pool.query(
        `UPDATE distribution_towns SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
        [...fields.map((f) => data[f]), req.params.id]);
    }
    await syncTownAreas(Number(req.params.id), body.areas);
    const updatedTown = await townRow(req.params.id);
    await routeSvc.audit(pool, {
      entityType: 'town', entityId: Number(req.params.id), action: 'updated',
      before: existing, after: updatedTown, userId: req.user?.id,
    });
    res.json(serialize(updatedTown));
  } catch (e) { next(e); }
});
router.delete('/distribution/towns/:id', managePerm, async (req, res, next) => {
  try {
    const existing = await townRow(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Town not found' });
    const [[refs]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM customers WHERE town_id = ?)
            + (SELECT COUNT(*) FROM sale_invoices WHERE distribution_town_id = ?) AS n`,
      [req.params.id, req.params.id]);
    if (Number(refs.n) > 0) {
      return res.status(422).json({ message: 'Cannot delete: customers or invoices use this town.' });
    }
    await pool.query('DELETE FROM distribution_towns WHERE id = ?', [req.params.id]);
    res.status(204).send();
  } catch (e) { next(e); }
});

// ---- Areas ----
router.get('/distribution/areas', viewPerm, async (req, res, next) => {
  try {
    const where = [];
    const params = [];
    if (req.query.town_id) { where.push('a.town_id = ?'); params.push(Number(req.query.town_id)); }
    const q = String(req.query.q || '').trim();
    if (q) { where.push('a.name LIKE ?'); params.push(`%${q}%`); }
    const [rows] = await pool.query(
      `SELECT a.*, t.name AS town_name,
         (SELECT COUNT(*) FROM customers c WHERE c.area_id = a.id) AS customers_count
       FROM distribution_areas a JOIN distribution_towns t ON t.id = a.town_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY t.name, a.name LIMIT 2000`, params);
    res.json(serialize(rows.map((r) => ({ ...r, customers_count: Number(r.customers_count) }))));
  } catch (e) { next(e); }
});
async function validateArea(body, excludeId = null) {
  const errors = {};
  const data = {};
  if (body.town_id !== undefined) {
    data.town_id = cleanId(body.town_id);
    if (!data.town_id || Number.isNaN(data.town_id)) errors.town_id = ['The town field is required.'];
    else if (!(await exists('distribution_towns', data.town_id))) errors.town_id = ['The selected town does not exist.'];
  }
  if (body.name !== undefined) {
    data.name = cleanStr(body.name);
    if (!data.name) errors.name = ['The name field is required.'];
  }
  if (!Object.keys(errors).length && data.name && data.town_id) {
    const [dup] = await pool.query(
      `SELECT id FROM distribution_areas WHERE town_id = ? AND LOWER(TRIM(name)) = LOWER(?)
       ${excludeId ? 'AND id != ?' : ''} LIMIT 1`,
      excludeId ? [data.town_id, data.name, excludeId] : [data.town_id, data.name]);
    if (dup.length) errors.name = ['This area already exists in the town.'];
  }
  return { data, errors };
}
router.post('/distribution/areas', managePerm, async (req, res, next) => {
  try {
    const { data, errors } = await validateArea(req.body || {});
    if (!data.town_id && !errors.town_id) errors.town_id = ['The town field is required.'];
    if (!data.name && !errors.name) errors.name = ['The name field is required.'];
    if (Object.keys(errors).length) return validationError(res, errors);
    const [ins] = await pool.query(
      'INSERT INTO distribution_areas (town_id, name) VALUES (?, ?)', [data.town_id, data.name]);
    const [rows] = await pool.query('SELECT * FROM distribution_areas WHERE id = ?', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});
router.get('/distribution/areas/:id', viewPerm, async (req, res, next) => {
  try {
    const [rows] = await pool.query(
      `SELECT a.*, t.name AS town_name FROM distribution_areas a
       JOIN distribution_towns t ON t.id = a.town_id WHERE a.id = ? LIMIT 1`, [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Area not found' });
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
router.put('/distribution/areas/:id', managePerm, async (req, res, next) => {
  try {
    const [existing] = await pool.query('SELECT * FROM distribution_areas WHERE id = ? LIMIT 1', [req.params.id]);
    if (!existing.length) return res.status(404).json({ message: 'Area not found' });
    const body = { town_id: existing[0].town_id, name: existing[0].name, ...(req.body || {}) };
    const { data, errors } = await validateArea(body, Number(req.params.id));
    if (Object.keys(errors).length) return validationError(res, errors);
    await pool.query('UPDATE distribution_areas SET town_id = ?, name = ? WHERE id = ?',
      [data.town_id, data.name, req.params.id]);
    const [rows] = await pool.query('SELECT * FROM distribution_areas WHERE id = ?', [req.params.id]);
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});
router.delete('/distribution/areas/:id', managePerm, async (req, res, next) => {
  try {
    const [existing] = await pool.query('SELECT id FROM distribution_areas WHERE id = ? LIMIT 1', [req.params.id]);
    if (!existing.length) return res.status(404).json({ message: 'Area not found' });
    const [[refs]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM customers WHERE area_id = ?)
            + (SELECT COUNT(*) FROM sale_invoices WHERE distribution_area_id = ?) AS n`,
      [req.params.id, req.params.id]);
    if (Number(refs.n) > 0) {
      return res.status(422).json({ message: 'Cannot delete: customers or invoices use this area.' });
    }
    await pool.query('DELETE FROM distribution_areas WHERE id = ?', [req.params.id]);
    res.status(204).send();
  } catch (e) { next(e); }
});

// ---- Salesmen ----
async function salesmanRow(id) {
  const [rows] = await pool.query(
    `SELECT s.*, u.name AS user_name,
       (SELECT COUNT(*) FROM customers c WHERE c.distribution_salesman_id = s.id) AS customers_count
     FROM distribution_salesmen s LEFT JOIN users u ON u.id = s.user_id
     WHERE s.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  const [towns] = await pool.query(
    `SELECT t.id, t.name FROM distribution_salesman_towns st
     JOIN distribution_towns t ON t.id = st.town_id
     WHERE st.salesman_id = ? ORDER BY t.name`, [id]);
  const [zones] = await pool.query(
    `SELECT z.id, z.name FROM distribution_salesman_zones sz
     JOIN distribution_zones z ON z.id = sz.zone_id
     WHERE sz.salesman_id = ? ORDER BY z.name`, [id]).catch(() => [[]]);
  const [blocks] = await pool.query(
    `SELECT b.id, b.name FROM distribution_salesman_blocks sb
     JOIN distribution_blocks b ON b.id = sb.block_id
     WHERE sb.salesman_id = ? ORDER BY b.name`, [id]).catch(() => [[]]);
  return {
    ...rows[0],
    is_active: Number(rows[0].is_active ?? 1),
    commission_percent: rows[0].commission_percent === null ? null : Number(rows[0].commission_percent),
    customers_count: Number(rows[0].customers_count),
    towns: towns.map((t) => ({ id: Number(t.id), name: t.name })),
    town_ids: towns.map((t) => Number(t.id)),
    zones: zones.map((z) => ({ id: Number(z.id), name: z.name })),
    zone_ids: zones.map((z) => Number(z.id)),
    blocks: blocks.map((b) => ({ id: Number(b.id), name: b.name })),
    block_ids: blocks.map((b) => Number(b.id)),
  };
}
async function syncSalesmanTowns(salesmanId, townIds) {
  if (townIds === undefined) return null;
  const ids = idList(townIds);
  if (ids === null) return 'town_ids must be an array of town ids.';
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await exists('distribution_towns', id))) return `Town ${id} does not exist.`;
  }
  await pool.query('DELETE FROM distribution_salesman_towns WHERE salesman_id = ?', [salesmanId]);
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    await pool.query(
      'INSERT IGNORE INTO distribution_salesman_towns (salesman_id, town_id) VALUES (?, ?)',
      [salesmanId, id]);
  }
  return null;
}
async function validateSalesman(body, excludeId = null) {
  const errors = {};
  const data = {};
  if (body.name !== undefined) {
    data.name = cleanStr(body.name);
    if (!data.name) errors.name = ['The name field is required.'];
    else if (await duplicateName('distribution_salesmen', data.name, excludeId)) {
      errors.name = ['A salesman with this name already exists.'];
    }
  }
  if (body.mobile !== undefined) data.mobile = cleanStr(body.mobile, 60);
  if (body.role !== undefined) {
    const role = String(body.role || '').trim().toLowerCase();
    if (!['salesman', 'supply_man', 'both'].includes(role)) {
      errors.role = ['The role must be salesman, supply_man or both.'];
    } else data.role = role;
  }
  if (body.commission_percent !== undefined) {
    if (body.commission_percent === null || body.commission_percent === '') data.commission_percent = null;
    else {
      const v = Number(body.commission_percent);
      if (!Number.isFinite(v) || v < 0 || v > 100) errors.commission_percent = ['Commission must be between 0 and 100.'];
      else data.commission_percent = Math.round(v * 100) / 100;
    }
  }
  if (body.user_id !== undefined) {
    data.user_id = cleanId(body.user_id);
    if (Number.isNaN(data.user_id)) errors.user_id = ['The linked user must be a valid id.'];
    else if (!(await exists('users', data.user_id))) errors.user_id = ['The selected user does not exist.'];
  }
  if (body.is_active !== undefined) {
    data.is_active = (body.is_active === true || body.is_active === 1
      || body.is_active === '1' || String(body.is_active).toLowerCase() === 'true') ? 1 : 0;
  }
  return { data, errors };
}
router.get('/distribution/salesmen', viewPerm, async (req, res, next) => {
  try {
    const w = searchWhere(req, ['s.name', 's.mobile']);
    const [rows] = await pool.query(
      `SELECT s.id FROM distribution_salesmen s${w.sql} ORDER BY s.name LIMIT 1000`, w.params);
    const out = [];
    for (const r of rows) out.push(await salesmanRow(r.id)); // eslint-disable-line no-await-in-loop
    res.json(serialize(out));
  } catch (e) { next(e); }
});
router.post('/distribution/salesmen', managePerm, async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!cleanStr(body.name)) return validationError(res, { name: ['The name field is required.'] });
    const { data, errors } = await validateSalesman(body);
    if (Object.keys(errors).length) return validationError(res, errors);
    const fields = Object.keys(data);
    const [ins] = await pool.query(
      `INSERT INTO distribution_salesmen (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
      fields.map((f) => data[f]));
    const townErr = await syncSalesmanTowns(ins.insertId, body.town_ids);
    if (townErr) return validationError(res, { town_ids: [townErr] });
    try {
      await routeSvc.syncSalesmanRoutes(pool, ins.insertId,
        { zoneIds: body.zone_ids, blockIds: body.block_ids }, req.user);
    } catch (e) {
      if (e.status === 422 && e.body) return res.status(422).json(e.body);
      throw e;
    }
    res.status(201).json(serialize(await salesmanRow(ins.insertId)));
  } catch (e) { next(e); }
});
router.get('/distribution/salesmen/:id', viewPerm, async (req, res, next) => {
  try {
    const row = await salesmanRow(req.params.id);
    if (!row) return res.status(404).json({ message: 'Salesman not found' });
    res.json(serialize(row));
  } catch (e) { next(e); }
});
router.put('/distribution/salesmen/:id', managePerm, async (req, res, next) => {
  try {
    const existing = await salesmanRow(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Salesman not found' });
    const body = req.body || {};
    const { data, errors } = await validateSalesman(body, Number(req.params.id));
    if (Object.keys(errors).length) return validationError(res, errors);
    const fields = Object.keys(data);
    if (fields.length) {
      await pool.query(
        `UPDATE distribution_salesmen SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
        [...fields.map((f) => data[f]), req.params.id]);
    }
    const townErr = await syncSalesmanTowns(Number(req.params.id), body.town_ids);
    if (townErr) return validationError(res, { town_ids: [townErr] });
    try {
      await routeSvc.syncSalesmanRoutes(pool, Number(req.params.id),
        { zoneIds: body.zone_ids, blockIds: body.block_ids }, req.user);
    } catch (e) {
      if (e.status === 422 && e.body) return res.status(422).json(e.body);
      throw e;
    }
    res.json(serialize(await salesmanRow(req.params.id)));
  } catch (e) { next(e); }
});
router.delete('/distribution/salesmen/:id', managePerm, async (req, res, next) => {
  try {
    const existing = await salesmanRow(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Salesman not found' });
    const [[refs]] = await pool.query(
      `SELECT (SELECT COUNT(*) FROM customers WHERE distribution_salesman_id = ?)
            + (SELECT COUNT(*) FROM sale_invoices WHERE distribution_salesman_id = ?)
            + (SELECT COUNT(*) FROM distribution_towns WHERE default_salesman_id = ?) AS n`,
      [req.params.id, req.params.id, req.params.id]);
    if (Number(refs.n) > 0) {
      return res.status(422).json({
        message: 'Cannot delete: customers, invoices or a town default use this salesman. Mark inactive instead.',
      });
    }
    await pool.query('DELETE FROM distribution_salesmen WHERE id = ?', [req.params.id]);
    res.status(204).send();
  } catch (e) { next(e); }
});

// ---- Companies (principals) ----
async function companyRow(id) {
  const [rows] = await pool.query(
    `SELECT co.*, sup.name AS default_supplier_name,
       (SELECT COUNT(*) FROM distribution_company_brands cb WHERE cb.company_id = co.id) AS brands_count,
       (SELECT COUNT(*) FROM products p JOIN distribution_company_brands cb2
          ON cb2.brand_id = p.brand_id WHERE cb2.company_id = co.id) AS products_count
     FROM distribution_companies co LEFT JOIN suppliers sup ON sup.id = co.default_supplier_id
     WHERE co.id = ? LIMIT 1`, [id]);
  if (!rows.length) return null;
  const [brands] = await pool.query(
    `SELECT b.id, b.name FROM distribution_company_brands cb
     JOIN brands b ON b.id = cb.brand_id WHERE cb.company_id = ? ORDER BY b.name`, [id]);
  return {
    ...rows[0],
    brands_count: Number(rows[0].brands_count),
    products_count: Number(rows[0].products_count),
    // Module 2: claims still waiting with this company (expected less
    // settled, sent/approved only — memo until settlement posts).
    claim_balance: await (async () => {
      try {
        const [[agg]] = await pool.query(
          `SELECT COALESCE(SUM(GREATEST(expected_amount - settled_amount, 0)), 0) AS v
             FROM distribution_claims
            WHERE company_id = ? AND status IN ('sent', 'approved')`, [id]);
        return Math.round(Number(agg.v || 0) * 100) / 100;
      } catch (_) { return 0; }
    })(),
    brands: brands.map((b) => ({ id: Number(b.id), name: b.name })),
    brand_ids: brands.map((b) => Number(b.id)),
  };
}
async function syncCompanyBrands(companyId, brandIds) {
  if (brandIds === undefined) return null;
  const ids = idList(brandIds);
  if (ids === null) return 'brand_ids must be an array of brand ids.';
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    if (!(await exists('brands', id))) return `Brand ${id} does not exist.`;
  }
  const [existingLinks] = await pool.query(
    'SELECT brand_id FROM distribution_company_brands WHERE company_id = ?', [companyId]);
  const removed = existingLinks.map((r) => Number(r.brand_id))
    .filter((id) => !ids.includes(id));
  await pool.query('DELETE FROM distribution_company_brands WHERE company_id = ?', [companyId]);
  for (const id of ids) {
    // eslint-disable-next-line no-await-in-loop
    await pool.query(
      'INSERT IGNORE INTO distribution_company_brands (company_id, brand_id) VALUES (?, ?)',
      [companyId, id]);
  }
  // Principal sync respects a person: brands linked by hand clear any
  // sync exclusion; brands unlinked by hand (and not linked to another
  // principal) stay unlinked instead of being re-synced.
  try {
    await dist.clearCompanySyncExclusions(ids);
    if (removed.length) {
      const [stillLinked] = await pool.query(
        `SELECT brand_id FROM distribution_company_brands
          WHERE brand_id IN (${removed.map(() => '?').join(', ')})`, removed);
      const still = new Set(stillLinked.map((r) => Number(r.brand_id)));
      await dist.recordCompanySyncExclusions(removed.filter((id) => !still.has(id)));
    }
  } catch (_) { /* exclusions table not migrated yet */ }
  return null;
}
async function validateCompany(body, excludeId = null) {
  const errors = {};
  const data = {};
  if (body.name !== undefined) {
    data.name = cleanStr(body.name);
    if (!data.name) errors.name = ['The name field is required.'];
    else if (await duplicateName('distribution_companies', data.name, excludeId)) {
      errors.name = ['A company with this name already exists.'];
    }
  }
  if (body.code !== undefined) data.code = cleanStr(body.code, 50);
  if (body.default_supplier_id !== undefined) {
    data.default_supplier_id = cleanId(body.default_supplier_id);
    if (Number.isNaN(data.default_supplier_id)) errors.default_supplier_id = ['The default supplier must be a valid id.'];
    else if (!(await exists('suppliers', data.default_supplier_id))) {
      errors.default_supplier_id = ['The selected supplier does not exist.'];
    }
  }
  if (body.claim_contact !== undefined) data.claim_contact = cleanStr(body.claim_contact);
  // Module 4: principal pack share contacts (no email field existed).
  if (body.email !== undefined) {
    data.email = cleanStr(body.email);
    if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
      errors.email = ['The email must be a correct email address.'];
    }
  }
  if (body.whatsapp !== undefined) data.whatsapp = cleanStr(body.whatsapp, 60);
  if (body.expiry_claim_policy !== undefined) data.expiry_claim_policy = cleanStr(body.expiry_claim_policy, 5000);
  if (body.notes !== undefined) data.notes = cleanStr(body.notes, 5000);
  return { data, errors };
}
router.get('/distribution/companies', viewPerm, async (req, res, next) => {
  try {
    // Principal master sync: products carry their company as brand, so
    // Claims / Principal Excel / scheme dropdowns (all read this list)
    // must not sit empty while products have companies. Best-effort:
    // a sync hiccup never breaks the list itself.
    try { await dist.syncPrincipalsFromProductBrands(); } catch (_) { /* list still answers */ }
    const w = searchWhere(req, ['co.name', 'co.code']);
    const [rows] = await pool.query(
      `SELECT co.id FROM distribution_companies co${w.sql} ORDER BY co.name LIMIT 1000`, w.params);
    const out = [];
    for (const r of rows) out.push(await companyRow(r.id)); // eslint-disable-line no-await-in-loop
    res.json(serialize(out));
  } catch (e) { next(e); }
});
router.post('/distribution/companies', managePerm, async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!cleanStr(body.name)) return validationError(res, { name: ['The name field is required.'] });
    const { data, errors } = await validateCompany(body);
    if (Object.keys(errors).length) return validationError(res, errors);
    const fields = Object.keys(data);
    const [ins] = await pool.query(
      `INSERT INTO distribution_companies (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
      fields.map((f) => data[f]));
    const brandErr = await syncCompanyBrands(ins.insertId, body.brand_ids);
    if (brandErr) return validationError(res, { brand_ids: [brandErr] });
    // Re-adding a principal by its brand name clears the sync exclusion
    // so the brand links back on the next sync.
    try { await dist.clearCompanySyncExclusionForName(data.name); } catch (_) { /* backstop */ }
    res.status(201).json(serialize(await companyRow(ins.insertId)));
  } catch (e) { next(e); }
});
router.get('/distribution/companies/:id', viewPerm, async (req, res, next) => {
  try {
    const row = await companyRow(req.params.id);
    if (!row) return res.status(404).json({ message: 'Company not found' });
    res.json(serialize(row));
  } catch (e) { next(e); }
});
router.put('/distribution/companies/:id', managePerm, async (req, res, next) => {
  try {
    const existing = await companyRow(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Company not found' });
    const body = req.body || {};
    const { data, errors } = await validateCompany(body, Number(req.params.id));
    if (Object.keys(errors).length) return validationError(res, errors);
    const fields = Object.keys(data);
    if (fields.length) {
      await pool.query(
        `UPDATE distribution_companies SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`,
        [...fields.map((f) => data[f]), req.params.id]);
    }
    const brandErr = await syncCompanyBrands(Number(req.params.id), body.brand_ids);
    if (brandErr) return validationError(res, { brand_ids: [brandErr] });
    if (data.name) {
      try { await dist.clearCompanySyncExclusionForName(data.name); } catch (_) { /* backstop */ }
    }
    res.json(serialize(await companyRow(req.params.id)));
  } catch (e) { next(e); }
});
router.delete('/distribution/companies/:id', managePerm, async (req, res, next) => {
  try {
    const existing = await companyRow(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Company not found' });
    // Module 2: a company with claims cannot vanish under its claim
    // history — plain-word refusal instead of a database error.
    try {
      const [[claimCount]] = await pool.query(
        'SELECT COUNT(*) AS c FROM distribution_claims WHERE company_id = ?', [req.params.id]);
      if (Number(claimCount.c) > 0) {
        return validationError(res, { company: [
          `This company has ${claimCount.c} claim(s). Claims history must stay, so the company cannot be deleted.`] });
      }
    } catch (_) { /* claims table not migrated yet: nothing to guard */ }
    // Principal sync must not resurrect a deliberately deleted company:
    // remember its brands as excluded (manual re-add clears this).
    try {
      const [links] = await pool.query(
        'SELECT brand_id FROM distribution_company_brands WHERE company_id = ?',
        [req.params.id]);
      await dist.recordCompanySyncExclusions(links.map((r) => Number(r.brand_id)));
    } catch (_) { /* exclusions table not migrated yet */ }
    await pool.query('DELETE FROM distribution_companies WHERE id = ?', [req.params.id]);
    res.status(204).send();
  } catch (e) { next(e); }
});

// ---- Customer documents (licence / NTN certificate) ----
// Files live under <storage>/customer-documents/ (same storage root as
// prescription attachments, served signed/authed only, never public).
// Backup copies this folder beside every database backup
// (services/backupService.js) and restore copies it back.
function documentsDir() {
  return path.join(storageRoot(), 'customer-documents');
}
function serializeDocument(row) {
  return {
    id: Number(row.id),
    customer_id: Number(row.customer_id),
    slot: row.slot,
    original_name: row.original_name,
    mime_type: row.mime_type,
    size_bytes: Number(row.size_bytes),
    uploaded_by: row.uploaded_by ? Number(row.uploaded_by) : null,
    uploaded_by_name: row.uploaded_by_name || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
    url: signedStorageUrl(row.stored_path),
    download_url: `/api/customers/${row.customer_id}/documents/${row.id}/download`,
  };
}
async function loadCustomer(id) {
  const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [id]);
  return rows[0] || null;
}
// View: documents.view/manage (admin bypasses via can), or the salesman
// linked to this login when the customer is assigned to him.
async function canViewDocuments(user, customer) {
  if (can(user, 'distribution.documents.view', 'distribution.documents.manage')) return true;
  if (!customer.distribution_salesman_id) return false;
  const [rows] = await pool.query(
    'SELECT id FROM distribution_salesmen WHERE user_id = ? AND id = ? LIMIT 1',
    [user.id, customer.distribution_salesman_id]);
  return rows.length > 0;
}
async function documentGate(req, res, { manage = false } = {}) {
  const customer = await loadCustomer(req.params.id);
  if (!customer) {
    res.status(404).json({ message: 'Customer not found' });
    return null;
  }
  const allowed = manage
    ? can(req.user, 'distribution.documents.manage')
    : await canViewDocuments(req.user, customer);
  if (!allowed) {
    res.status(403).json({ message: 'This action is unauthorized.' });
    return null;
  }
  return customer;
}

router.get('/customers/:id/documents', async (req, res, next) => {
  try {
    const customer = await documentGate(req, res);
    if (!customer) return;
    const [rows] = await pool.query(
      `SELECT d.*, u.name AS uploaded_by_name FROM customer_documents d
       LEFT JOIN users u ON u.id = d.uploaded_by
       WHERE d.customer_id = ? ORDER BY d.slot`, [customer.id]);
    res.json(rows.map(serializeDocument));
  } catch (e) { next(e); }
});

// Single store path for BOTH direct upload and Scan-with-Phone
// (routes/documentCapture.js): identical slot/type/size/magic-byte
// validation, identical replace-keeps-no-old-copy rule, identical
// audit row (actor = the logged-in desktop user in both cases).
// Throws {status:422, message} on a validation refusal.
async function saveCustomerDocument({ customer, slot, originalName, buffer, userId, source = 'upload' }) {
  const verdict = dist.validateDocumentUpload({
    slot, originalName, size: buffer ? buffer.length : 0,
    head: buffer ? buffer.subarray(0, 8) : null,
  });
  if (!verdict.ok) {
    throw Object.assign(new Error(verdict.message), { status: 422 });
  }
  fs.mkdirSync(documentsDir(), { recursive: true });
  const storedName = `${customer.id}-${slot}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${verdict.ext}`;
  const dest = path.join(documentsDir(), storedName);
  fs.writeFileSync(dest, buffer);
  const storedPath = `customer-documents/${storedName}`;
  const [existing] = await pool.query(
    'SELECT * FROM customer_documents WHERE customer_id = ? AND slot = ? LIMIT 1',
    [customer.id, slot]);
  const before = existing[0] || null;
  try {
    if (before) {
      // Replace keeps no old copy (design decision).
      await pool.query(
        `UPDATE customer_documents SET original_name = ?, stored_path = ?, mime_type = ?,
           size_bytes = ?, uploaded_by = ? WHERE id = ?`,
        [String(originalName).slice(0, 255), storedPath, verdict.mime,
          buffer.length, userId, before.id]);
      const old = resolveStorageFile(storageRoot(), before.stored_path);
      if (old && old.full !== dest) { try { fs.unlinkSync(old.full); } catch (_) {} }
    } else {
      await pool.query(
        `INSERT INTO customer_documents
           (customer_id, slot, original_name, stored_path, mime_type, size_bytes, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [customer.id, slot, String(originalName).slice(0, 255), storedPath,
          verdict.mime, buffer.length, userId]);
    }
  } catch (e) {
    try { fs.unlinkSync(dest); } catch (_) {}
    throw e;
  }
  const [rows] = await pool.query(
    `SELECT d.*, u.name AS uploaded_by_name FROM customer_documents d
     LEFT JOIN users u ON u.id = d.uploaded_by
     WHERE d.customer_id = ? AND d.slot = ? LIMIT 1`, [customer.id, slot]);
  const row = rows[0];
  try {
    await recordHistory({
      userId, entityType: 'customer_document', entityId: row.id,
      action: before ? 'updated' : 'created',
      reason: source === 'phone' ? 'Scan with Phone' : 'Direct upload',
      before, after: row,
    });
  } catch (e) {
    // Audit failure must not lose a stored licence copy; surface in log.
    console.error('[audit] customer document history write failed:', e.message);
  }
  return { row, document: serializeDocument(row), replaced: Boolean(before) };
}

router.post('/customers/:id/documents', async (req, res, next) => {
  const files = Array.isArray(req.files) ? req.files : [];
  const cleanup = () => { for (const f of files) { try { fs.unlinkSync(f.path); } catch (_) {} } };
  try {
    const customer = await documentGate(req, res, { manage: true });
    if (!customer) { cleanup(); return; }
    const file = files.find((f) => f.fieldname === 'file') || files[0];
    if (!file) return validationError(res, { file: ['Choose a JPG, PNG or PDF file to upload.'] });
    const slot = String(req.body?.slot || '');
    let buffer = null;
    try { buffer = fs.readFileSync(file.path); } catch (_) { buffer = null; }
    cleanup();
    const { document } = await saveCustomerDocument({
      customer, slot, originalName: file.originalname, buffer,
      userId: req.user.id, source: 'upload',
    });
    res.status(201).json(document);
  } catch (e) {
    cleanup();
    if (e && e.status === 422) return validationError(res, { file: [e.message] });
    next(e);
  }
});

router.get('/customers/:id/documents/:docId/download', async (req, res, next) => {
  try {
    const customer = await documentGate(req, res);
    if (!customer) return;
    const [rows] = await pool.query(
      'SELECT * FROM customer_documents WHERE id = ? AND customer_id = ? LIMIT 1',
      [req.params.docId, customer.id]);
    if (!rows.length) return res.status(404).json({ message: 'Document not found' });
    const resolved = resolveStorageFile(storageRoot(), rows[0].stored_path);
    if (!resolved) return res.status(404).json({ message: 'Document file is missing on this computer.' });
    res.set('Content-Type', rows[0].mime_type);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Disposition',
      `attachment; filename="${String(rows[0].original_name).replace(/["\r\n]/g, '_')}"`);
    res.sendFile(resolved.full);
  } catch (e) { next(e); }
});

router.delete('/customers/:id/documents/:docId', async (req, res, next) => {
  try {
    const customer = await documentGate(req, res, { manage: true });
    if (!customer) return;
    const [rows] = await pool.query(
      'SELECT * FROM customer_documents WHERE id = ? AND customer_id = ? LIMIT 1',
      [req.params.docId, customer.id]);
    if (!rows.length) return res.status(404).json({ message: 'Document not found' });
    await pool.query('DELETE FROM customer_documents WHERE id = ?', [rows[0].id]);
    const resolved = resolveStorageFile(storageRoot(), rows[0].stored_path);
    if (resolved) { try { fs.unlinkSync(resolved.full); } catch (_) {} }
    res.status(204).send();
  } catch (e) { next(e); }
});

module.exports = router;
// Shared with routes/documentCapture.js (Scan with Phone).
module.exports.saveCustomerDocument = saveCustomerDocument;
module.exports.serializeDocument = serializeDocument;
module.exports.loadCustomer = loadCustomer;
