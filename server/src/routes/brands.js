// Brands routes — mirrors Laravel BrandController (incl. expiry intimation).
const express = require('express');
const { pool } = require('../db');
const { makeCrud } = require('../crud');
const { serialize } = require('../helpers');
const { authMiddleware } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

// Port of BrandController::evaluateBatchIntimation (date math, no DB).
function evaluateBatchIntimation(expiryDateStr, policy, policyMonths, policyDays) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const expiry = new Date(expiryDateStr + 'T00:00:00'); expiry.setHours(0, 0, 0, 0);
  const daysRemaining = Math.round((expiry - today) / 86400000);
  if (policy === 'non_returnable') {
    return { days_remaining: daysRemaining, return_deadline_date: null, days_until_return_deadline: null,
      intimation_status: daysRemaining < 0 ? 'expired_non_returnable' : 'non_returnable', is_intimation_due: false };
  }
  if (policy === 'accepts_expired') {
    const isDue = daysRemaining <= 30;
    return { days_remaining: daysRemaining, return_deadline_date: expiryDateStr, days_until_return_deadline: daysRemaining,
      intimation_status: daysRemaining < 0 ? 'expired_returnable' : (daysRemaining <= 30 ? 'intimate_now' : 'safe'), is_intimation_due: isDue };
  }
  const effectiveDays = policyDays > 0 ? policyDays : (policyMonths > 0 ? (policyMonths === 12 ? 365 : (policyMonths === 24 ? 730 : policyMonths * 30)) : 90);
  const deadline = new Date(expiry);
  if (policyMonths > 0) deadline.setMonth(deadline.getMonth() - policyMonths);
  else deadline.setDate(deadline.getDate() - effectiveDays);
  const daysUntilDeadline = Math.round((deadline - today) / 86400000);
  let status, isDue;
  if (daysRemaining < 0) { status = 'expired_window_missed'; isDue = true; }
  else if (daysUntilDeadline < 0) { status = 'return_window_open'; isDue = true; }
  else if (daysUntilDeadline <= 30) { status = 'intimate_now'; isDue = true; }
  else { status = 'safe'; isDue = false; }
  const pad = (n) => String(n).padStart(2, '0');
  const dl = `${deadline.getFullYear()}-${pad(deadline.getMonth() + 1)}-${pad(deadline.getDate())}`;
  return { days_remaining: daysRemaining, return_deadline_date: dl, days_until_return_deadline: daysUntilDeadline, intimation_status: status, is_intimation_due: isDue };
}

function normalizeExpiryPolicy(v) {
  let policy = v.expiry_return_policy || 'before_expiry';
  if (!['before_expiry', 'accepts_expired', 'non_returnable'].includes(policy)) policy = 'before_expiry';
  let months, days;
  if (policy === 'accepts_expired' || policy === 'non_returnable') {
    months = 0; days = 0;
  } else {
    months = v.expiry_return_months !== undefined && v.expiry_return_months !== '' && v.expiry_return_months !== null ? Math.max(0, parseInt(v.expiry_return_months, 10)) : null;
    days = v.expiry_return_days !== undefined && v.expiry_return_days !== '' && v.expiry_return_days !== null ? Math.max(0, parseInt(v.expiry_return_days, 10)) : null;
    if (months !== null && months > 0 && (days === null || days === 0)) {
      days = months === 12 ? 365 : (months === 24 ? 730 : months * 30);
    } else if (days !== null && days > 0 && (months === null || months === 0)) {
      months = days === 365 ? 12 : (days === 730 ? 24 : Math.round(days / 30));
    } else if (months === null && days === null) {
      months = 3; days = 90;
    }
  }
  return {
    expiry_return_policy: policy,
    expiry_return_months: months ?? 0,
    expiry_return_days: days ?? 0,
    expiry_return_notes: v.expiry_return_notes !== undefined ? (v.expiry_return_notes === null ? null : String(v.expiry_return_notes).trim()) : undefined,
  };
}

const crud = makeCrud({
  table: 'brands',
  perm: 'brand',
  searchCols: ['name'],
  searchSelect: 'id, name, expiry_return_policy, expiry_return_months, expiry_return_days, expiry_return_notes',
  indexSelect: 'brands.id, brands.name, brands.image, brands.expiry_return_policy, brands.expiry_return_months, brands.expiry_return_days, brands.expiry_return_notes, (SELECT COUNT(*) FROM products p WHERE p.brand_id = brands.id) AS products_count',
  indexOrder: 'name',
  storeFields: ['name', 'image', 'expiry_return_policy', 'expiry_return_months', 'expiry_return_days', 'expiry_return_notes'],
  updateFields: ['name', 'image', 'expiry_return_policy', 'expiry_return_months', 'expiry_return_days', 'expiry_return_notes'],
  uniqueFields: ['name'],
  exportHeaders: ['name', 'expiry_return_policy', 'expiry_return_months', 'expiry_return_days', 'expiry_return_notes', 'image'],
  exportRow: (b) => [b.name, b.expiry_return_policy || 'before_expiry', b.expiry_return_months ?? 3, b.expiry_return_days ?? 90, b.expiry_return_notes, b.image],
  indexFilter: (req) => {
    const policy = String(req.query.policy || 'all').trim();
    if (!policy || policy === 'all') return null;
    if (['before_expiry', 'accepts_expired', 'non_returnable'].includes(policy)) {
      return { sql: 'brands.expiry_return_policy = ?', params: [policy] };
    }
    const m = /^before_(\d+)$/.exec(policy);
    if (m) return { sql: 'brands.expiry_return_policy = ? AND brands.expiry_return_months = ?', params: ['before_expiry', parseInt(m[1], 10)] };
    return null;
  },
  beforeStore: async (b, data) => {
    // Audit 2026-12-17: whitespace-only names saved, and the crud unique
    // check is case-sensitive on SQLite, so 'Panadol'/'panadol ' duped.
    if (!data.name || !String(data.name).trim()) return { __validationErrors: { name: ['The name field is required.'] } };
    data.name = String(data.name).trim();
    const [dup] = await pool.query('SELECT id FROM brands WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1', [data.name]);
    if (dup.length) return { __validationErrors: { name: ['The name has already been taken.'] } };
    return { ...data, ...normalizeExpiryPolicy({ ...data, expiry_return_policy: data.expiry_return_policy }) };
  },
  beforeUpdate: async (b, data, existing) => {
    if (b.name !== undefined) {
      if (!b.name || !String(b.name).trim()) return { __validationErrors: { name: ['The name field is required.'] } };
      data.name = String(b.name).trim();
      const [dup] = await pool.query('SELECT id FROM brands WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ? LIMIT 1', [data.name, existing.id]);
      if (dup.length) return { __validationErrors: { name: ['The name has already been taken.'] } };
    }
    if (b.expiry_return_policy !== undefined || b.expiry_return_months !== undefined || b.expiry_return_days !== undefined || b.expiry_return_notes !== undefined) {
      const merged = {
        expiry_return_policy: data.expiry_return_policy ?? existing.expiry_return_policy ?? 'before_expiry',
        expiry_return_months: data.expiry_return_months ?? existing.expiry_return_months ?? 3,
        expiry_return_days: data.expiry_return_days ?? existing.expiry_return_days ?? 90,
        expiry_return_notes: data.expiry_return_notes ?? existing.expiry_return_notes,
      };
      return { ...data, ...normalizeExpiryPolicy(merged) };
    }
    return data;
  },
  afterIndex: async (rows) => {
    if (!rows.length) return rows;
    const ids = rows.map((r) => r.id);
    const [batches] = await pool.query(
      `SELECT p.brand_id, b.expiry_date, b.quantity FROM batches b
       JOIN products p ON p.id = b.product_id
       WHERE p.brand_id IN (${ids.map(() => '?').join(',')}) AND b.expiry_date IS NOT NULL AND b.quantity > 0`,
      ids
    );
    const byBrand = {};
    for (const b of batches) (byBrand[b.brand_id] = byBrand[b.brand_id] || []).push(b);
    return rows.map((brand) => {
      let dueCount = 0, dueUnits = 0;
      for (const br of (byBrand[brand.id] || [])) {
        const ev = evaluateBatchIntimation(
          String(br.expiry_date).slice(0, 10),
          String(brand.expiry_return_policy || 'before_expiry'),
          Number(brand.expiry_return_months ?? 3),
          Number(brand.expiry_return_days ?? 90)
        );
        if (ev.is_intimation_due) { dueCount++; dueUnits += Number(br.quantity); }
      }
      return { ...brand, intimation_due_count: dueCount, intimation_due_units: dueUnits };
    });
  },
  showExtra: async (brand) => {
    const [cnt] = await pool.query('SELECT COUNT(*) AS n FROM products WHERE brand_id = ?', [brand.id]);
    brand.products_count = Number(cnt[0].n);
    const [rows] = await pool.query(
      `SELECT b.id AS batch_id, b.batch_number, b.expiry_date, b.quantity,
              p.id AS product_id, p.name AS product_name, p.product_code, p.pack_size,
              COALESCE(s.name, '') AS supplier_name
       FROM batches b JOIN products p ON p.id = b.product_id
       LEFT JOIN suppliers s ON s.id = p.supplier_id
       WHERE p.brand_id = ? AND b.expiry_date IS NOT NULL AND b.quantity > 0
       ORDER BY b.expiry_date ASC LIMIT 150`,
      [brand.id]
    );
    brand.intimation_batches = rows.map((r) => ({
      ...r,
      ...evaluateBatchIntimation(
        String(r.expiry_date).slice(0, 10),
        String(brand.expiry_return_policy || 'before_expiry'),
        Number(brand.expiry_return_months ?? 3),
        Number(brand.expiry_return_days ?? 90)
      ),
    }));
    return brand;
  },
  deleteGuard: async (brand) => {
    const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM products WHERE brand_id = ?', [brand.id]);
    if (Number(c.n) > 0) return 'Cannot delete: brand is used by one or more products.';
    return null;
  },
});

router.use(crud);
module.exports = router;
