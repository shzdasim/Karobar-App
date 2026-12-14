// Clinical checks API (gap #6, 2026-12-14).
//   GET/POST/PUT/DELETE /api/clinical/interaction-rules[/:id]
// Customer allergies live in routes/customers.js
// (GET/PUT /api/customers/:id/allergies). Sale-time enforcement is in
// services/clinicalChecks.js, run by the sale create/update handlers.
//
// Rules are editable shop data: drug_a/drug_b are ingredient names
// (drug_a_type/drug_b_type = 'drug') or class names ('class', e.g.
// 'nsaid', 'ace inhibitor'). The seeded list is a limited set of common
// major pairs — see SEED_NOTE, returned with every list response.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const clinical = require('../services/clinicalChecks');

const router = express.Router();
router.use(authMiddleware);
router.param('id', (req, res, next, val) => {
  if (!/^\d+$/.test(String(val))) return res.status(404).json({ message: 'Interaction rule not found' });
  next();
});

const READ_PERMS = ['setting.view', 'product.view', 'customer.view',
  'sale-invoice.view', 'sale-invoice.create', 'barcode-pos.create'];
const WRITE_PERMS = ['setting.update', 'product.update'];

function serializeRule(row) {
  const out = serialize(row);
  out.is_active = Number(row.is_active ?? 1) === 1;
  return out;
}

// Validate + canonicalize a rule payload (merged with existing on PUT).
// Canonical order (type, then normalized term) makes the unique key
// dedupe A+B vs B+A. Returns { data } or { errors }.
function validateRule(body, existing = {}) {
  const errors = {};
  const pick = (k) => (body[k] !== undefined ? body[k] : existing[k]);
  let drugA = pick('drug_a'); let drugB = pick('drug_b');
  let typeA = String(pick('drug_a_type') || 'drug').toLowerCase();
  let typeB = String(pick('drug_b_type') || 'drug').toLowerCase();
  const severity = String(pick('severity') || 'major').toLowerCase();
  const message = pick('message') ?? pick('description');
  const recommendation = pick('recommendation');
  let isActive = pick('is_active');
  isActive = isActive === undefined || isActive === null
    ? 1 : (isActive === true || isActive === 1 || isActive === '1'
      || String(isActive).toLowerCase() === 'true' ? 1 : 0);

  for (const [field, val] of [['drug_a', drugA], ['drug_b', drugB]]) {
    if (val === undefined || val === null || String(val).trim() === '') {
      errors[field] = [`The ${field} field is required.`];
    } else if (String(val).length > 255) {
      errors[field] = [`The ${field} field must not be greater than 255 characters.`];
    }
  }
  for (const [field, val] of [['drug_a_type', typeA], ['drug_b_type', typeB]]) {
    if (!['drug', 'class'].includes(val)) {
      errors[field] = [`The ${field} must be drug or class.`];
    }
  }
  if (!clinical.SEVERITIES.includes(severity)) {
    errors.severity = [`The severity must be one of: ${clinical.SEVERITIES.join(', ')}.`];
  }
  for (const [field, val] of [['message', message], ['recommendation', recommendation]]) {
    if (val !== undefined && val !== null && String(val).length > 2000) {
      errors[field] = [`The ${field} field must not be greater than 2000 characters.`];
    }
  }
  if (Object.keys(errors).length) return { errors };

  const norm = (term, type) => (type === 'class'
    ? clinical.normalizeClass(term) : clinical.normalizeTerm(term));
  drugA = norm(drugA, typeA);
  drugB = norm(drugB, typeB);
  if (!drugA) errors.drug_a = ['The drug_a field is required.'];
  if (!drugB) errors.drug_b = ['The drug_b field is required.'];
  if (drugA && drugB && drugA === drugB && typeA === typeB) {
    errors.drug_b = ['drug_a and drug_b must be different.'];
  }
  if (Object.keys(errors).length) return { errors };
  if (`${typeA}:${drugA}` > `${typeB}:${drugB}`) {
    [drugA, drugB] = [drugB, drugA];
    [typeA, typeB] = [typeB, typeA];
  }
  return {
    data: {
      drug_a: drugA, drug_a_type: typeA,
      drug_b: drugB, drug_b_type: typeB,
      severity,
      message: message === undefined || message === null || String(message).trim() === ''
        ? null : String(message).trim(),
      recommendation: recommendation === undefined || recommendation === null
        || String(recommendation).trim() === '' ? null : String(recommendation).trim(),
      is_active: isActive,
    },
  };
}

async function duplicateRule(data, excludeId = null) {
  const [rows] = await pool.query(
    `SELECT id FROM drug_interaction_rules
      WHERE drug_a = ? AND drug_a_type = ? AND drug_b = ? AND drug_b_type = ?
        AND (? IS NULL OR id != ?) LIMIT 1`,
    [data.drug_a, data.drug_a_type, data.drug_b, data.drug_b_type, excludeId, excludeId]);
  return rows[0] || null;
}

// GET /api/clinical/interaction-rules
router.get('/clinical/interaction-rules', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    await clinical.ensureClinicalSchema();
    const [rows] = await pool.query(
      'SELECT * FROM drug_interaction_rules ORDER BY is_active DESC, severity, drug_a, drug_b');
    res.json({
      data: rows.map(serializeRule),
      total: rows.length,
      seed_note: clinical.SEED_NOTE,
    });
  } catch (e) { next(e); }
});

// POST /api/clinical/interaction-rules
router.post('/clinical/interaction-rules', requirePerm(...WRITE_PERMS), async (req, res, next) => {
  try {
    await clinical.ensureClinicalSchema();
    const { data, errors } = validateRule(req.body || {});
    if (errors) return validationError(res, errors);
    if (await duplicateRule(data)) {
      return validationError(res, { drug_b: ['An interaction rule for this pair already exists.'] });
    }
    const [ins] = await pool.query(
      `INSERT INTO drug_interaction_rules
         (drug_a, drug_a_type, drug_b, drug_b_type, severity, message, recommendation, is_active, source, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'custom', ?)`,
      [data.drug_a, data.drug_a_type, data.drug_b, data.drug_b_type, data.severity,
        data.message, data.recommendation, data.is_active, req.user.id]);
    const [rows] = await pool.query(
      'SELECT * FROM drug_interaction_rules WHERE id = ? LIMIT 1', [ins.insertId]);
    res.status(201).json(serializeRule(rows[0]));
  } catch (e) { next(e); }
});

// PUT /api/clinical/interaction-rules/:id
router.put('/clinical/interaction-rules/:id', requirePerm(...WRITE_PERMS), async (req, res, next) => {
  try {
    await clinical.ensureClinicalSchema();
    const [existing] = await pool.query(
      'SELECT * FROM drug_interaction_rules WHERE id = ? LIMIT 1', [req.params.id]);
    if (!existing.length) return res.status(404).json({ message: 'Interaction rule not found' });
    const { data, errors } = validateRule(req.body || {}, existing[0]);
    if (errors) return validationError(res, errors);
    if (await duplicateRule(data, Number(req.params.id))) {
      return validationError(res, { drug_b: ['An interaction rule for this pair already exists.'] });
    }
    await pool.query(
      `UPDATE drug_interaction_rules
          SET drug_a = ?, drug_a_type = ?, drug_b = ?, drug_b_type = ?,
              severity = ?, message = ?, recommendation = ?, is_active = ?
        WHERE id = ?`,
      [data.drug_a, data.drug_a_type, data.drug_b, data.drug_b_type, data.severity,
        data.message, data.recommendation, data.is_active, req.params.id]);
    const [rows] = await pool.query(
      'SELECT * FROM drug_interaction_rules WHERE id = ? LIMIT 1', [req.params.id]);
    res.json(serializeRule(rows[0]));
  } catch (e) { next(e); }
});

// DELETE /api/clinical/interaction-rules/:id
router.delete('/clinical/interaction-rules/:id', requirePerm(...WRITE_PERMS), async (req, res, next) => {
  try {
    await clinical.ensureClinicalSchema();
    const [del] = await pool.query(
      'DELETE FROM drug_interaction_rules WHERE id = ?', [req.params.id]);
    if (!del.affectedRows) return res.status(404).json({ message: 'Interaction rule not found' });
    res.json({ message: 'Interaction rule deleted' });
  } catch (e) { next(e); }
});

module.exports = router;
