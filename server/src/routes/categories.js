// Categories routes — mirrors Laravel CategoryController.
// NOTE: index returns a plain array (not paginated) in Laravel.
const express = require('express');
const { pool } = require('../db');
const { validationError, sendCsv, serialize } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

// GET /api/categories/search
router.get('/search', requirePerm('category.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 50, 2000));
    let sql = 'SELECT id, name FROM categories';
    const params = [];
    if (q !== '') { sql += ' WHERE name LIKE ?'; params.push(`%${q}%`); }
    sql += ' ORDER BY name LIMIT ?';
    params.push(limit);
    const [rows] = await pool.query(sql, params);
    res.json(serialize(rows));
  } catch (e) { next(e); }
});

// GET /api/categories/export
router.get('/export', requirePerm('category.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT name FROM categories ORDER BY name');
    sendCsv(res, 'categories_' + new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-') + '.csv',
      ['name'], rows.map((r) => [r.name]));
  } catch (e) { next(e); }
});

// GET /api/categories — plain array with products_count
router.get('/', requirePerm('category.view'), async (req, res, next) => {
  try {
    const q = String(req.query.q || req.query.search || '').trim();
    const where = q !== '' ? ' WHERE c.name LIKE ?' : '';
    const params = q !== '' ? [`%${q}%`] : [];
    const [rows] = await pool.query(
      `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id) AS products_count
       FROM categories c${where} ORDER BY c.name`,
      params
    );
    res.json(serialize(rows));
  } catch (e) { next(e); }
});

// POST /api/categories
router.post('/', requirePerm('category.create'), async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return validationError(res, { name: ['The name field is required.'] });
    if (name.length > 255) return validationError(res, { name: ['The name field must not be greater than 255 characters.'] });
    const [dup] = await pool.query('SELECT id FROM categories WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1', [name]);
    if (dup.length) return validationError(res, { name: ['The name has already been taken.'] });
    const [ins] = await pool.query('INSERT INTO categories (name) VALUES (?)', [name]);
    const [rows] = await pool.query('SELECT * FROM categories WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serialize(rows[0]));
  } catch (e) { next(e); }
});

// GET /api/categories/:id
router.get('/:id', requirePerm('category.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM categories WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const [cnt] = await pool.query('SELECT COUNT(*) AS n FROM products WHERE category_id = ?', [req.params.id]);
    res.json(serialize({ ...rows[0], products_count: Number(cnt[0].n) }));
  } catch (e) { next(e); }
});

// PUT /api/categories/:id
router.put('/:id', requirePerm('category.update'), async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return validationError(res, { name: ['The name field is required.'] });
    if (name.length > 255) return validationError(res, { name: ['The name field must not be greater than 255 characters.'] });
    const [existing] = await pool.query('SELECT * FROM categories WHERE id = ? LIMIT 1', [req.params.id]);
    if (!existing.length) return res.status(404).json({ message: 'Not found' });
    const [dup] = await pool.query('SELECT id FROM categories WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ? LIMIT 1', [name, req.params.id]);
    if (dup.length) return validationError(res, { name: ['The name has already been taken.'] });
    await pool.query('UPDATE categories SET name = ? WHERE id = ?', [name, req.params.id]);
    const [rows] = await pool.query('SELECT * FROM categories WHERE id = ? LIMIT 1', [req.params.id]);
    res.json(serialize(rows[0]));
  } catch (e) { next(e); }
});

// DELETE /api/categories/:id
router.delete('/:id', requirePerm('category.delete'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM categories WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ message: 'Not found' });
    const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM products WHERE category_id = ?', [req.params.id]);
    if (Number(c.n) > 0) {
      return res.status(422).json({ message: 'Cannot delete: category is used by one or more products.' });
    }
    await pool.query('DELETE FROM categories WHERE id = ?', [req.params.id]);
    res.status(204).send();
  } catch (e) { next(e); }
});

module.exports = router;
