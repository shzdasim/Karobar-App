// Trade Schemes routes — mirrors the .NET TradeSchemeController
// (native-win/src/Karobar.Api/Controllers/TradeSchemeController.cs) and
// TradeSchemeService (GetActiveSchemesAsync / EnrichSchemesAsync).
//
// A scheme targets one product, brand, or category (target_type/target_id),
// has one or more bonus slabs (min_qty, optional max_qty, bonus_qty, optional
// bonus_product_id), and is evaluated highest-priority-first. scheme_type:
//   ratio — "buy min_qty, get bonus_qty free", repeated per multiplier
//   slab  — tiered brackets: the single bracket the qty falls into wins;
//           a SINGLE open-ended slab ("10 + 1", no max) repeats per
//           multiplier like a ratio (qty 100 earns 10, not 1)
// bonus_type: 'pack' (bonus counted in packs) or 'unit' (loose units).
// sale_type: 'all' | 'wholesale' | 'retail'. customer_id NULL = all customers.
//
// Tables: trade_schemes + trade_scheme_slabs (see server/schema.sql).
// Permissions: trade-scheme.view / .create / .update / .delete
// (trade-scheme.manage is accepted as an alias for the write actions, as in
// .NET). active-lookup additionally accepts sale-invoice.view/create, since
// the sale-invoice form is its main caller.
const express = require('express');
const { pool } = require('../db');
const { paginate, pageParams, validationError, serialize, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

const VIEW = ['trade-scheme.view', 'trade-scheme.manage'];
const LOOKUP_VIEW = ['trade-scheme.view', 'trade-scheme.manage', 'sale-invoice.view', 'sale-invoice.create'];
const CREATE = ['trade-scheme.create', 'trade-scheme.manage'];
const UPDATE = ['trade-scheme.update', 'trade-scheme.manage'];
const DELETE = ['trade-scheme.delete', 'trade-scheme.manage'];

const SCHEME_TYPES = ['ratio', 'slab'];
const TARGET_TYPES = ['product', 'brand', 'category'];
const BONUS_TYPES = ['pack', 'unit'];
const SALE_TYPES = ['all', 'wholesale', 'retail'];

// ---------------------------------------------------------------------------
// Table-existence guard (.NET returns an empty list when the tables are not
// installed yet instead of 500ing). Cached after the first check.
// ---------------------------------------------------------------------------
let tablesChecked = false;
let tablesExist = false;
async function hasTables() {
  if (tablesChecked) return tablesExist;
  try {
    const [rows] = await pool.query(
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('trade_schemes', 'trade_scheme_slabs')"
    );
    tablesExist = Number(rows[0].n) === 2;
  } catch (e) {
    tablesExist = false;
  }
  tablesChecked = true;
  return tablesExist;
}

// The Node customers table has no eligible_for_schemes column (the .NET one
// does). Check once; the gate is simply skipped when the column is absent.
let eligChecked = false;
let eligColumnExists = false;
async function hasEligibleColumn() {
  if (eligChecked) return eligColumnExists;
  try {
    const [rows] = await pool.query(
      "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'customers' AND column_name = 'eligible_for_schemes'"
    );
    eligColumnExists = Number(rows[0].n) === 1;
  } catch (e) {
    eligColumnExists = false;
  }
  eligChecked = true;
  return eligColumnExists;
}

// ---------------------------------------------------------------------------
// Enrichment — mirrors TradeSchemeService.EnrichSchemesAsync: attach slabs
// (with bonus product), plus the target product/brand/category and customer.
// ---------------------------------------------------------------------------
function num(v) {
  const n = Number(v);
  return Number.isNaN(n) ? 0 : n;
}

async function enrichSchemes(schemes) {
  if (!schemes.length) return schemes;
  const ids = [...new Set(schemes.map((s) => num(s.id)).filter((id) => id > 0))];

  // Slabs, ordered by min_qty.
  let slabsByScheme = {};
  if (ids.length) {
    const [slabs] = await pool.query(
      `SELECT * FROM trade_scheme_slabs WHERE trade_scheme_id IN (${ids.map(() => '?').join(',')}) ORDER BY min_qty ASC, id ASC`,
      ids
    );
    const bonusIds = [...new Set(slabs.map((s) => num(s.bonus_product_id)).filter((id) => id > 0))];
    let bonusProds = {};
    if (bonusIds.length) {
      const [prows] = await pool.query(
        `SELECT id, name, product_code, pack_size, unit_sale_price, pack_sale_price, whole_sale_unit_price, whole_sale_pack_price, quantity
         FROM products WHERE id IN (${bonusIds.map(() => '?').join(',')})`,
        bonusIds
      );
      for (const p of prows) bonusProds[p.id] = p;
    }
    for (const sl of slabs) {
      const bp = num(sl.bonus_product_id) > 0 ? bonusProds[num(sl.bonus_product_id)] || null : null;
      // mysql2 returns DECIMAL columns as strings; coerce to numbers like .NET.
      const out = {
        ...sl,
        min_qty: num(sl.min_qty),
        max_qty: sl.max_qty === null || sl.max_qty === undefined ? null : num(sl.max_qty),
        bonus_qty: num(sl.bonus_qty),
        bonus_product: bp,
      };
      (slabsByScheme[sl.trade_scheme_id] = slabsByScheme[sl.trade_scheme_id] || []).push(out);
    }
  }

  // Target entities + customers, batched per type.
  const byType = { product: [], brand: [], category: [] };
  const custIds = [];
  for (const s of schemes) {
    if (num(s.target_id) > 0 && byType[s.target_type]) byType[s.target_type].push(num(s.target_id));
    if (num(s.customer_id) > 0) custIds.push(num(s.customer_id));
  }
  const targets = { product: {}, brand: {}, category: {} };
  if (byType.product.length) {
    const [rows] = await pool.query(
      `SELECT id, name, product_code, brand_id, category_id, pack_size FROM products WHERE id IN (${byType.product.map(() => '?').join(',')})`,
      [...new Set(byType.product)]
    );
    for (const r of rows) targets.product[r.id] = r;
  }
  if (byType.brand.length) {
    const [rows] = await pool.query(
      `SELECT id, name FROM brands WHERE id IN (${byType.brand.map(() => '?').join(',')})`,
      [...new Set(byType.brand)]
    );
    for (const r of rows) targets.brand[r.id] = r;
  }
  if (byType.category.length) {
    const [rows] = await pool.query(
      `SELECT id, name FROM categories WHERE id IN (${byType.category.map(() => '?').join(',')})`,
      [...new Set(byType.category)]
    );
    for (const r of rows) targets.category[r.id] = r;
  }
  let customers = {};
  if (custIds.length) {
    const [rows] = await pool.query(
      `SELECT id, name, phone FROM customers WHERE id IN (${custIds.map(() => '?').join(',')})`,
      [...new Set(custIds)]
    );
    for (const r of rows) customers[r.id] = r;
  }

  return schemes.map((s) => ({
    ...s,
    is_active: num(s.is_active) === 1,
    slabs: slabsByScheme[s.id] || [],
    product: s.target_type === 'product' ? targets.product[num(s.target_id)] || null : null,
    brand: s.target_type === 'brand' ? targets.brand[num(s.target_id)] || null : null,
    category: s.target_type === 'category' ? targets.category[num(s.target_id)] || null : null,
    customer: num(s.customer_id) > 0 ? customers[num(s.customer_id)] || null : null,
  }));
}

// ---------------------------------------------------------------------------
// Payload validation — mirrors TradeSchemeController.ValidateSchemePayloadAsync.
// Returns { payload, slabs } or sends a 422 and returns null.
// ---------------------------------------------------------------------------
function cleanDate(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s === '') return null;
  return s.slice(0, 10);
}

function toNumOrNull(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

async function validateSchemePayload(req, res, isUpdate, existing) {
  const b = req.body || {};
  const errors = {};

  const name = typeof b.name === 'string' ? b.name.trim() : '';
  const schemeType = typeof b.scheme_type === 'string' ? b.scheme_type.trim() : '';
  const targetType = typeof b.target_type === 'string' ? b.target_type.trim() : '';
  const targetId = toNumOrNull(b.target_id);
  const bonusType = typeof b.bonus_type === 'string' ? b.bonus_type.trim() : '';
  const saleType = typeof b.sale_type === 'string' ? b.sale_type.trim() : '';
  const customerId = toNumOrNull(b.customer_id);
  const startDate = cleanDate(b.start_date);
  const endDate = cleanDate(b.end_date);
  const priority = b.priority === undefined || b.priority === null || b.priority === '' ? 0 : parseInt(b.priority, 10) || 0;
  const notes = typeof b.notes === 'string' && b.notes.trim() !== '' ? b.notes.trim() : null;
  const isActive = b.is_active === undefined
    ? (isUpdate && existing ? num(existing.is_active) === 1 : true)
    : (b.is_active === true || b.is_active === 1 || b.is_active === '1' || b.is_active === 'true');

  if (!name) errors.name = ['The name field is required.'];
  if (name && name.length > 255) errors.name = ['The name field must not be greater than 255 characters.'];
  if (!SCHEME_TYPES.includes(schemeType)) errors.scheme_type = ['The selected scheme type is invalid.'];
  if (!TARGET_TYPES.includes(targetType)) errors.target_type = ['The selected target type is invalid.'];
  if (!targetId || targetId <= 0) errors.target_id = ['The target id field is required.'];
  if (!BONUS_TYPES.includes(bonusType)) errors.bonus_type = ['The selected bonus type is invalid.'];
  if (!SALE_TYPES.includes(saleType)) errors.sale_type = ['The selected sale type is invalid.'];
  // SWEEP-A3-BUG-02: an end_date before start_date was accepted (201) and the
  // scheme could never be active. Equal dates are a valid one-day scheme.
  if (startDate && endDate && endDate < startDate) {
    errors.end_date = ['The end date must be on or after the start date.'];
  }

  // Slabs.
  const slabs = [];
  if (!Array.isArray(b.slabs) || b.slabs.length === 0) {
    errors.slabs = ['At least one slab is required.'];
  } else {
    b.slabs.forEach((item, idx) => {
      if (!item || typeof item !== 'object') {
        errors[`slabs.${idx}`] = ['Invalid slab.'];
        return;
      }
      const minQty = Number(item.min_qty);
      const maxQty = item.max_qty === undefined || item.max_qty === null || item.max_qty === '' ? null : Number(item.max_qty);
      const bonusQty = Number(item.bonus_qty);
      const bonusProductId = toNumOrNull(item.bonus_product_id);
      if (!(minQty >= 0.01)) errors[`slabs.${idx}.min_qty`] = ['Minimum quantity must be at least 0.01.'];
      if (!(bonusQty >= 0.01)) errors[`slabs.${idx}.bonus_qty`] = ['Bonus quantity must be at least 0.01.'];
      if (maxQty !== null && !Number.isNaN(maxQty) && maxQty < minQty) {
        errors[`slabs.${idx}.max_qty`] = ['Max quantity must be greater than or equal to min quantity.'];
      }
      slabs.push({ min_qty: minQty, max_qty: maxQty, bonus_qty: bonusQty, bonus_product_id: bonusProductId });
    });
  }

  if (Object.keys(errors).length) {
    validationError(res, errors);
    return null;
  }

  // Target must exist (mirrors .NET).
  const targetTable = { product: 'products', brand: 'brands', category: 'categories' }[targetType];
  const [[t]] = await pool.query(`SELECT COUNT(*) AS n FROM ${targetTable} WHERE id = ?`, [targetId]);
  if (Number(t.n) === 0) {
    validationError(res, { target_id: [`Selected ${targetType} does not exist.`] });
    return null;
  }
  if (customerId) {
    const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM customers WHERE id = ?', [customerId]);
    if (Number(c.n) === 0) {
      validationError(res, { customer_id: ['Selected customer does not exist.'] });
      return null;
    }
  }
  for (const s of slabs) {
    if (s.bonus_product_id) {
      const [[p]] = await pool.query('SELECT COUNT(*) AS n FROM products WHERE id = ?', [s.bonus_product_id]);
      if (Number(p.n) === 0) {
        validationError(res, { slabs: ['Selected bonus product does not exist.'] });
        return null;
      }
    }
  }

  return {
    payload: {
      name,
      scheme_type: schemeType,
      target_type: targetType,
      target_id: targetId,
      bonus_type: bonusType,
      customer_id: customerId,
      sale_type: saleType,
      start_date: startDate,
      end_date: endDate,
      is_active: isActive ? 1 : 0,
      priority,
      notes,
    },
    slabs,
  };
}

async function loadScheme(id) {
  const [rows] = await pool.query('SELECT * FROM trade_schemes WHERE id = ? LIMIT 1', [id]);
  return rows[0] || null;
}

// ---------------------------------------------------------------------------
// GET /api/trade-schemes/active-lookup
// Active schemes applicable to a product/customer/date (mirrors
// TradeSchemeService.GetActiveSchemesAsync). Query params: product_id,
// customer_id, date (YYYY-MM-DD, default today), sale_type.
// With product_id, only schemes whose target matches that product (direct
// product, its brand, or its category) are returned; without it, all active
// schemes in scope are returned. Ordered priority DESC, id ASC.
// NOTE: defined before /:id so "active-lookup" is not captured as an id.
// ---------------------------------------------------------------------------
router.get('/active-lookup', requirePerm(...LOOKUP_VIEW), async (req, res, next) => {
  try {
    if (!(await hasTables())) return res.json({ schemes: [] });

    const saleType = typeof req.query.sale_type === 'string' ? req.query.sale_type.trim().toLowerCase() : '';
    const customerId = toNumOrNull(req.query.customer_id);
    const productId = toNumOrNull(req.query.product_id);
    const checkDate = cleanDate(req.query.date) || todayStr();

    // Customer eligibility gate (.NET: customers.eligible_for_schemes).
    if (customerId && (await hasEligibleColumn())) {
      const [crows] = await pool.query('SELECT eligible_for_schemes FROM customers WHERE id = ? LIMIT 1', [customerId]);
      if (crows.length && crows[0].eligible_for_schemes !== null && num(crows[0].eligible_for_schemes) !== 1) {
        return res.json({ schemes: [] });
      }
    }

    const where = ['is_active = 1',
      '(start_date IS NULL OR DATE(start_date) <= DATE(?))',
      '(end_date IS NULL OR DATE(end_date) >= DATE(?))'];
    const params = [checkDate, checkDate];
    if (saleType && saleType !== 'all') {
      where.push("(sale_type = 'all' OR sale_type IS NULL OR sale_type = '' OR LOWER(sale_type) = LOWER(?))");
      params.push(saleType);
    }
    if (customerId) {
      where.push('(customer_id IS NULL OR customer_id = ?)');
      params.push(customerId);
    } else {
      where.push('customer_id IS NULL');
    }

    let schemes;
    if (productId) {
      // Resolve the product's brand/category so brand- and category-scoped
      // schemes can match it.
      const [prows] = await pool.query(
        'SELECT brand_id, category_id FROM products WHERE id = ? LIMIT 1',
        [productId]
      );
      const brandId = prows.length ? num(prows[0].brand_id) : 0;
      const categoryId = prows.length ? num(prows[0].category_id) : 0;
      const [rows] = await pool.query(
        `SELECT * FROM trade_schemes WHERE ${where.join(' AND ')}
         AND ((target_type = 'product' AND target_id = ?)
           OR (target_type = 'brand' AND target_id = ?)
           OR (target_type = 'category' AND target_id = ?))
         ORDER BY priority DESC, id ASC`,
        [...params, productId, brandId, categoryId]
      );
      schemes = rows;
    } else {
      const [rows] = await pool.query(
        `SELECT * FROM trade_schemes WHERE ${where.join(' AND ')} ORDER BY priority DESC, id ASC`,
        params
      );
      schemes = rows;
    }

    res.json({ schemes: serialize(await enrichSchemes(schemes)) });
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// GET /api/trade-schemes — paginated list (per_page=-1 returns a plain array).
// Filters: search (name/notes/target name), status (active|inactive),
// target_type, sale_type.
// ---------------------------------------------------------------------------
router.get('/', requirePerm(...VIEW), async (req, res, next) => {
  try {
    if (!(await hasTables())) {
      if (String(req.query.per_page) === '-1') return res.json([]);
      return res.json(paginate(req, 0, [], 25, 1));
    }
    const { perPage, page, offset } = pageParams(req, 25, 2000);
    const search = String(req.query.search || '').trim();
    const status = String(req.query.status || '').trim().toLowerCase();
    const targetType = String(req.query.target_type || '').trim();
    const saleType = String(req.query.sale_type || '').trim().toLowerCase();

    const where = ['1=1'];
    const params = [];
    if (search !== '') {
      const s = `%${search}%`;
      where.push(`(
        ts.name LIKE ? OR ts.notes LIKE ?
        OR (ts.target_type = 'product' AND EXISTS (SELECT 1 FROM products p WHERE p.id = ts.target_id AND p.name LIKE ?))
        OR (ts.target_type = 'brand' AND EXISTS (SELECT 1 FROM brands b WHERE b.id = ts.target_id AND b.name LIKE ?))
        OR (ts.target_type = 'category' AND EXISTS (SELECT 1 FROM categories c WHERE c.id = ts.target_id AND c.name LIKE ?))
      )`);
      params.push(s, s, s, s, s);
    }
    if (status === 'active') {
      const today = todayStr();
      where.push("ts.is_active = 1 AND (ts.start_date IS NULL OR DATE(ts.start_date) <= DATE(?)) AND (ts.end_date IS NULL OR DATE(ts.end_date) >= DATE(?))");
      params.push(today, today);
    } else if (status === 'inactive') {
      where.push('ts.is_active = 0');
    }
    if (TARGET_TYPES.includes(targetType)) {
      where.push('ts.target_type = ?');
      params.push(targetType);
    }
    if (saleType && saleType !== 'all') {
      where.push("(ts.sale_type = 'all' OR ts.sale_type = ?)");
      params.push(saleType);
    }
    const whereSql = 'WHERE ' + where.join(' AND ');
    const orderSql = 'ORDER BY ts.priority DESC, ts.id DESC';

    if (String(req.query.per_page) === '-1') {
      const [rows] = await pool.query(`SELECT ts.* FROM trade_schemes ts ${whereSql} ${orderSql}`, params);
      return res.json(serialize(await enrichSchemes(rows)));
    }

    const [[cnt]] = await pool.query(`SELECT COUNT(*) AS n FROM trade_schemes ts ${whereSql}`, params);
    const [rows] = await pool.query(
      `SELECT ts.* FROM trade_schemes ts ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
      [...params, perPage, offset]
    );
    res.json(paginate(req, Number(cnt.n), await enrichSchemes(rows), perPage, page));
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// GET /api/trade-schemes/:id
// ---------------------------------------------------------------------------
router.get('/:id', requirePerm(...VIEW), async (req, res, next) => {
  try {
    if (!(await hasTables())) return res.status(404).json({ message: 'Trade scheme not found.' });
    const scheme = await loadScheme(req.params.id);
    if (!scheme) return res.status(404).json({ message: 'Trade scheme not found.' });
    const [enriched] = await enrichSchemes([scheme]);
    res.json(serialize(enriched));
  } catch (e) { next(e); }
});

// ---------------------------------------------------------------------------
// POST /api/trade-schemes
// ---------------------------------------------------------------------------
router.post('/', requirePerm(...CREATE), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    if (!(await hasTables())) {
      return res.status(422).json({ message: 'Trade scheme tables are not installed yet. Run the trade_schemes migration in server/schema.sql first.' });
    }
    const validated = await validateSchemePayload(req, res, false, null);
    if (!validated) return;
    const { payload, slabs } = validated;

    await conn.beginTransaction();
    const cols = Object.keys(payload);
    const [ins] = await conn.query(
      `INSERT INTO trade_schemes (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      cols.map((c) => payload[c])
    );
    const schemeId = ins.insertId;
    for (const s of slabs) {
      await conn.query(
        'INSERT INTO trade_scheme_slabs (trade_scheme_id, min_qty, max_qty, bonus_qty, bonus_product_id) VALUES (?, ?, ?, ?, ?)',
        [schemeId, s.min_qty, s.max_qty, s.bonus_qty, s.bonus_product_id]
      );
    }
    await conn.commit();

    const created = await loadScheme(schemeId);
    const [enriched] = await enrichSchemes([created]);
    res.status(201).json({ message: 'Trade scheme created successfully', scheme: serialize(enriched) });
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    next(e);
  } finally {
    conn.release();
  }
});

// ---------------------------------------------------------------------------
// PUT /api/trade-schemes/:id — replaces the scheme and its slabs.
// ---------------------------------------------------------------------------
router.put('/:id', requirePerm(...UPDATE), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    if (!(await hasTables())) return res.status(404).json({ message: 'Trade scheme not found.' });
    const existing = await loadScheme(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Trade scheme not found.' });
    const validated = await validateSchemePayload(req, res, true, existing);
    if (!validated) return;
    const { payload, slabs } = validated;

    await conn.beginTransaction();
    const cols = Object.keys(payload);
    await conn.query(
      `UPDATE trade_schemes SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`,
      [...cols.map((c) => payload[c]), req.params.id]
    );
    await conn.query('DELETE FROM trade_scheme_slabs WHERE trade_scheme_id = ?', [req.params.id]);
    for (const s of slabs) {
      await conn.query(
        'INSERT INTO trade_scheme_slabs (trade_scheme_id, min_qty, max_qty, bonus_qty, bonus_product_id) VALUES (?, ?, ?, ?, ?)',
        [req.params.id, s.min_qty, s.max_qty, s.bonus_qty, s.bonus_product_id]
      );
    }
    await conn.commit();

    const updated = await loadScheme(req.params.id);
    const [enriched] = await enrichSchemes([updated]);
    res.json({ message: 'Trade scheme updated successfully', scheme: serialize(enriched) });
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    next(e);
  } finally {
    conn.release();
  }
});

// ---------------------------------------------------------------------------
// DELETE /api/trade-schemes/:id
// ---------------------------------------------------------------------------
router.delete('/:id', requirePerm(...DELETE), async (req, res, next) => {
  const conn = await pool.getConnection();
  try {
    if (!(await hasTables())) return res.status(404).json({ message: 'Trade scheme not found.' });
    const existing = await loadScheme(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Trade scheme not found.' });
    await conn.beginTransaction();
    await conn.query('DELETE FROM trade_scheme_slabs WHERE trade_scheme_id = ?', [req.params.id]);
    await conn.query('DELETE FROM trade_schemes WHERE id = ?', [req.params.id]);
    await conn.commit();
    res.json({ message: 'Trade scheme deleted successfully' });
  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }
    next(e);
  } finally {
    conn.release();
  }
});

// ---------------------------------------------------------------------------
// POST /api/trade-schemes/:id/toggle-active
// ---------------------------------------------------------------------------
router.post('/:id/toggle-active', requirePerm(...UPDATE), async (req, res, next) => {
  try {
    if (!(await hasTables())) return res.status(404).json({ message: 'Trade scheme not found.' });
    const existing = await loadScheme(req.params.id);
    if (!existing) return res.status(404).json({ message: 'Trade scheme not found.' });
    const nextActive = num(existing.is_active) === 1 ? 0 : 1;
    await pool.query('UPDATE trade_schemes SET is_active = ? WHERE id = ?', [nextActive, req.params.id]);
    res.json({
      message: nextActive ? 'Scheme activated' : 'Scheme deactivated',
      is_active: nextActive === 1,
    });
  } catch (e) { next(e); }
});

module.exports = router;
