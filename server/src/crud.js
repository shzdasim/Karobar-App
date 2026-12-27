// Generic CRUD factory for simple master-data resources (brands, categories,
// customers, suppliers). Mirrors the Laravel controllers: paginated index,
// quick search, show, store, update, destroy, CSV export.
const express = require('express');
const { pool } = require('./db');
const { paginate, pageParams, validationError, sendCsv, serialize } = require('./helpers');
const { requirePerm } = require('./auth');

// R13-BUG-03: per-column string lengths, read once from the schema and
// cached per table. A blanket 255 check is wrong here — lengths vary
// (doctors.phone is 60, pmdc_number 100, specialization 191, address 500),
// and TEXT columns have no limit to hit. Validating against the real column
// length turns the raw MySQL "Data too long" 500 into a 422.
// R15-BUG-04: TEXT is NOT unlimited — TEXT caps at 65,535, so an uncapped
// TEXT field still 500s past that (product description, 66,000 chars). The
// validator now includes TEXT/MEDIUMTEXT/LONGTEXT at their real capacities,
// so a 66k description 422s with its 65,535 limit instead of 500ing.
const varcharLengthsCache = new Map();
async function varcharLengths(table) {
  if (varcharLengthsCache.has(table)) return varcharLengthsCache.get(table);
  let map = new Map();
  try {
    const [rows] = await pool.query(
      `SELECT COLUMN_NAME, CHARACTER_MAXIMUM_LENGTH FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND DATA_TYPE IN ('varchar', 'char', 'text', 'mediumtext', 'longtext')`,
      [table]);
    for (const r of rows) map.set(r.COLUMN_NAME, Number(r.CHARACTER_MAXIMUM_LENGTH));
  } catch (e) {
    // Fail CLOSED (SQ1-BUG-02): a silent empty map disabled length
    // validation across 56 call sites for the whole of Run SQL-1. If the
    // schema cannot be read, surface the 500 loudly instead of storing
    // overlong values.
    console.error(`[varcharLengths] cannot read lengths for table ${table}:`, e && e.message ? e.message : e);
    throw e;
  }
  varcharLengthsCache.set(table, map);
  return map;
}

async function checkStringLengths(res, table, data) {
  const lengths = await varcharLengths(table);
  for (const [field, value] of Object.entries(data)) {
    const max = lengths.get(field);
    if (max && typeof value === 'string' && value.length > max) {
      return validationError(res, { [field]: [`The ${field} field must not be greater than ${max} characters.`] });
    }
  }
  return null;
}

function makeCrud(cfg) {
  const router = express.Router();
  const {
    table, perm, searchCols, searchSelect, indexSelect, indexOrder = 'name', searchOrder,
    storeFields, updateFields, uniqueFields = [], exportHeaders, exportRow,
    beforeStore, beforeUpdate, showExtra, deleteGuard, searchWhere,
  } = cfg;

  const permName = (action) => `${perm}.${action}`;

  // GET /search — quick lookup, plain array
  router.get('/search', requirePerm(permName('view')), async (req, res, next) => {
    try {
      const q = String(req.query.q || '').trim();
      // Perf Batch 3 (audit Q10): search is a picker lookup — cap at
      // 250 (was 10,000 = multi-MB payloads). Typing searches server-
      // side, so anyone past the cap is still findable.
      const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 50, 250));
      let sql = `SELECT ${searchSelect} FROM ${cfg.searchFrom || table}`;
      const params = [];
      if (q !== '') {
        const like = searchWhere ? searchWhere(q) : { sql: `${searchCols.map((c) => `${c} LIKE ?`).join(' OR ')}`, params: searchCols.map(() => `%${q}%`) };
        sql += ' WHERE ' + like.sql;
        params.push(...like.params);
      }
      sql += ` ORDER BY ${searchOrder || indexOrder} LIMIT ?`;
      params.push(limit);
      const [rows] = await pool.query(sql, params);
      res.json(serialize(rows));
    } catch (e) { next(e); }
  });

  // GET /export — CSV
  router.get('/export', requirePerm(permName('view')), async (req, res, next) => {
    try {
      const [rows] = await pool.query(`SELECT * FROM ${table} ORDER BY ${indexOrder}`);
      const file = `${table}_` + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv';
      sendCsv(res, file, exportHeaders, rows.map(exportRow));
    } catch (e) { next(e); }
  });

  // GET / — paginated index (or plain array when plainWhenUnpaged && !req.query.page)
  router.get('/', requirePerm(permName('view')), async (req, res, next) => {
    try {
      const wantPlain = Boolean(cfg.plainWhenUnpaged && req.query.page === undefined);
      const { perPage, page, offset } = pageParams(req, wantPlain ? 10000 : 25, 10000);
      const qName = String(req.query.q_name || req.query.q || req.query.search || '').trim();
      const where = [];
      const params = [];
      if (qName !== '') {
        where.push(`(${searchCols.map((c) => `${c} LIKE ?`).join(' OR ')})`);
        searchCols.forEach(() => params.push(`%${qName}%`));
      }
      if (cfg.indexFilter) {
        const extra = cfg.indexFilter(req);
        if (extra) { where.push(extra.sql); params.push(...extra.params); }
      }
      const whereSql = where.length ? ' WHERE ' + where.join(' AND ') : '';
      let select = indexSelect;
      let from = table;
      if (cfg.indexJoins) { from += cfg.indexJoins; }
      if (wantPlain) {
        const [rows] = await pool.query(
          `SELECT ${select} FROM ${from}${whereSql} ORDER BY ${indexOrder} LIMIT ?`,
          [...params, perPage]
        );
        let outRows = rows;
        if (cfg.afterIndex) outRows = await cfg.afterIndex(rows);
        return res.json(serialize(outRows));
      }
      const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM ${table}${whereSql}`, params);
      const total = Number(cnt.n);
      const [rows] = await pool.query(
        `SELECT ${select} FROM ${from}${whereSql} ORDER BY ${indexOrder} LIMIT ? OFFSET ?`,
        [...params, perPage, offset]
      );
      let outRows = rows;
      if (cfg.afterIndex) outRows = await cfg.afterIndex(rows);
      res.json(paginate(req, total, outRows, perPage, page));
    } catch (e) { next(e); }
  });

  // POST / — create
  router.post('/', requirePerm(permName('create')), async (req, res, next) => {
    try {
      const b = req.body || {};
      let data = {};
      for (const f of storeFields) {
        if (b[f] !== undefined && b[f] !== '') data[f] = b[f];
      }
      if (await checkStringLengths(res, table, data)) return;
      if (beforeStore) {
        const r = await beforeStore(b, data, res);
        // A hook returning false means "reject this create". It MUST send a
        // response: returning bare left the request hanging forever (the
        // multipart brand form hit exactly this before multer existed).
        if (r === false) return validationError(res, { name: ['Validation failed.'] });
        // SWEEP2-A1-BUG-10: a hook may reject with field-specific errors
        // ({ __validationErrors: { email: [...] } }) instead of the generic
        // "Validation failed." above.
        if (r && r.__validationErrors) return validationError(res, r.__validationErrors);
        if (r) data = r;
      }
      for (const uf of uniqueFields) {
        if (data[uf] === undefined) continue;
        const [dup] = await pool.query(`SELECT id FROM ${table} WHERE ${uf} = ? LIMIT 1`, [data[uf]]);
        if (dup.length) return validationError(res, { [uf]: [`The ${uf} has already been taken.`] });
      }
      const fields = Object.keys(data);
      if (!fields.length) return validationError(res, { name: ['The name field is required.'] });
      const [ins] = await pool.query(
        `INSERT INTO ${table} (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`,
        fields.map((f) => data[f])
      );
      const [rows] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [ins.insertId]);
      let out = rows[0];
      if (showExtra) out = await showExtra(out);
      res.status(201).json(serialize(out));
    } catch (e) { next(e); }
  });

  // GET /:id — show
  router.get('/:id', requirePerm(permName('view')), async (req, res, next) => {
    try {
      const [rows] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [req.params.id]);
      if (!rows.length) return res.status(404).json({ message: 'Not found' });
      let out = rows[0];
      if (showExtra) out = await showExtra(out);
      res.json(serialize(out));
    } catch (e) { next(e); }
  });

  // PUT /:id — update
  router.put('/:id', requirePerm(permName('update')), async (req, res, next) => {
    try {
      const [existing] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [req.params.id]);
      if (!existing.length) return res.status(404).json({ message: 'Not found' });
      const b = req.body || {};
      let data = {};
      for (const f of updateFields) {
        if (b[f] !== undefined) data[f] = b[f] === '' ? null : b[f];
      }
      if (await checkStringLengths(res, table, data)) return;
      if (beforeUpdate) {
        const r = await beforeUpdate(b, data, existing[0], res);
        // Same as the store hook: a `false` return must answer, not hang.
        if (r === false) return validationError(res, { name: ['Validation failed.'] });
        // SWEEP2-A1-BUG-10: field-specific hook rejections (see store).
        if (r && r.__validationErrors) return validationError(res, r.__validationErrors);
        if (r) data = r;
      }
      for (const uf of uniqueFields) {
        if (data[uf] === undefined || data[uf] === null) continue;
        const [dup] = await pool.query(`SELECT id FROM ${table} WHERE ${uf} = ? AND id != ? LIMIT 1`, [data[uf], req.params.id]);
        if (dup.length) return validationError(res, { [uf]: [`The ${uf} has already been taken.`] });
      }
      const fields = Object.keys(data);
      if (fields.length) {
        const sets = fields.map((f) => `${f} = ?`).join(', ');
        await pool.query(`UPDATE ${table} SET ${sets} WHERE id = ?`, [...fields.map((f) => data[f]), req.params.id]);
      }
      const [rows] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [req.params.id]);
      let out = rows[0];
      if (showExtra) out = await showExtra(out);
      res.json(serialize(out));
    } catch (e) { next(e); }
  });

  // DELETE /:id — destroy
  router.delete('/:id', requirePerm(permName('delete')), async (req, res, next) => {
    try {
      const [rows] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [req.params.id]);
      if (!rows.length) return res.status(404).json({ message: 'Not found' });
      if (deleteGuard) {
        const msg = await deleteGuard(rows[0]);
        if (msg) return res.status(422).json({ message: msg });
      }
      await pool.query(`DELETE FROM ${table} WHERE id = ?`, [req.params.id]);
      res.status(204).send();
    } catch (e) { next(e); }
  });

  return router;
}

module.exports = { makeCrud, checkStringLengths };
