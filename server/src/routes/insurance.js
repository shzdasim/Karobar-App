// Insurance / TPA API (gap #7, 2026-12-14).
//   GET/POST/PUT/DELETE /api/insurance/payers[/:id]
//   GET    /api/insurance/payers/:id/ledger     receivable ledger + balance
//   GET/POST /api/insurance/customers/:id/policies
//   PUT/DELETE /api/insurance/policies/:id
//   GET    /api/insurance/claims?payer_id&status&from&to&customer_id&search
//   GET    /api/insurance/claims/:id            claim + payments + ledger
//   POST   /api/insurance/claims/:id/transition {to, approved_amount,
//                                                rejection_reason, claim_no}
//   POST   /api/insurance/claims/:id/payments   insurer payment (partial ok)
//   GET    /api/insurance/report                aging buckets + payer totals
//   POST   /api/insurance/preview               split preview for a policy
// Sale split itself rides on POST/PUT /api/sale-invoices
// (insurance_policy_id); see services/insurance.js for the money contract.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { r2 } = require('../services/invoiceCalc');
const { emitActorEvent } = require('../services/actorContext');
const insurance = require('../services/insurance');
const { deposit, withdraw, resolveAccount, resolveSalePaymentAccount, resolveChequeAccount, SETTLED_NONCASH_METHODS } = require('./accounts');

const router = express.Router();
router.use(authMiddleware);

const READ_PERMS = ['insurance.view', 'customer.view', 'sale-invoice.view',
  'sale-invoice.create', 'barcode-pos.create', 'report.sale-detail.view'];
const MANAGE_PERMS = ['insurance.manage'];
const CLAIM_PERMS = ['insurance.claims.manage', 'insurance.manage'];
const PAY_PERMS = ['insurance.payment.create', 'insurance.claims.manage', 'insurance.manage'];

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
function sendError(res, next, e) {
  if (e.status && e.body) return res.status(e.status).json(e.body);
  if (e.status === 422 && e.message) {
    return res.status(422).json({ message: e.message, errors: { account_id: [e.message] } });
  }
  return next(e);
}
const idParam = (req, res, name = 'id') => {
  if (!/^\d+$/.test(String(req.params[name]))) {
    res.status(404).json({ message: 'Not found' });
    return null;
  }
  return Number(req.params[name]);
};
const str = (v, max) => (v === undefined || v === null || String(v).trim() === ''
  ? null : String(v).trim().slice(0, max));
const boolInt = (v, dflt) => (v === undefined || v === null || v === '' ? dflt
  : (v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true' ? 1 : 0));

function validatePayer(body, partial = false) {
  const errors = {};
  const data = {};
  if (!partial || body.name !== undefined) {
    data.name = str(body.name, 255);
    if (!data.name) errors.name = ['The payer name is required.'];
  }
  if (!partial || body.type !== undefined) {
    data.type = String(body.type || 'insurer').toLowerCase();
    if (!insurance.PAYER_TYPES.includes(data.type)) {
      errors.type = ['Type must be insurer, tpa or corporate.'];
    }
  }
  for (const [field, max] of [['contact_person', 255], ['phone', 50], ['email', 255],
    ['address', 2000], ['claim_submission_info', 4000]]) {
    if (!partial || body[field] !== undefined) data[field] = str(body[field], max);
  }
  if (data.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.email)) {
    errors.email = ['The email must be a valid email address.'];
  }
  if (!partial || body.is_active !== undefined) data.is_active = boolInt(body.is_active, 1);
  return { errors, data };
}

async function serializePayer(conn, row) {
  const [[counts]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM customer_insurance_policies WHERE payer_id = ?) AS policies,
            (SELECT COUNT(*) FROM insurance_claims WHERE payer_id = ?
              AND status NOT IN ('paid','rejected','cancelled')) AS open_claims`,
    [row.id, row.id]);
  return {
    ...row, id: Number(row.id), is_active: insurance.truthy(row.is_active),
    policies_count: Number(counts.policies), open_claims: Number(counts.open_claims),
    receivable_balance: await insurance.payerBalance(conn, row.id),
  };
}

// ---- Payers ----
router.get('/insurance/payers', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    await insurance.ensureInsuranceSchema();
    const where = [];
    const params = [];
    if (String(req.query.search || '').trim()) {
      where.push('name LIKE ?'); params.push(`%${String(req.query.search).trim()}%`);
    }
    if (req.query.active !== undefined && req.query.active !== '') {
      where.push('is_active = ?'); params.push(boolInt(req.query.active, 1));
    }
    const [rows] = await pool.query(
      `SELECT * FROM insurance_payers ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY is_active DESC, name ASC, id ASC`, params);
    const settings = await insurance.loadInsuranceSettings(pool);
    const data = [];
    for (const row of rows) data.push(await serializePayer(pool, row));
    res.json(serialize({ data, insurance_enabled: !!settings.insurance_enabled }));
  } catch (e) { sendError(res, next, e); }
});

router.post('/insurance/payers', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const { errors, data } = validatePayer(req.body || {});
    if (Object.keys(errors).length) return validationError(res, errors);
    await insurance.ensureInsuranceSchema();
    const out = await withTx(async (conn) => {
      const [ins] = await conn.query(
        `INSERT INTO insurance_payers
           (name, type, contact_person, phone, email, address, claim_submission_info, is_active, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [data.name, data.type, data.contact_person, data.phone, data.email,
         data.address, data.claim_submission_info, data.is_active, req.user.id]);
      await emitActorEvent(conn, {
        action: 'insurance_payer_created', entityType: 'insurance_payer',
        entityId: ins.insertId, detail: { name: data.name, type: data.type },
      });
      const [rows] = await conn.query('SELECT * FROM insurance_payers WHERE id = ? LIMIT 1', [ins.insertId]);
      return serializePayer(conn, rows[0]);
    });
    res.status(201).json(serialize({ message: 'Payer created', data: out }));
  } catch (e) { sendError(res, next, e); }
});

router.put('/insurance/payers/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    const { errors, data } = validatePayer(req.body || {}, true);
    if (Object.keys(errors).length) return validationError(res, errors);
    await insurance.ensureInsuranceSchema();
    const out = await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM insurance_payers WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) return null;
      const keys = Object.keys(data);
      if (keys.length) {
        await conn.query(
          `UPDATE insurance_payers SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
          [...keys.map((k) => data[k]), insurance.nowStr(), id]);
      }
      await emitActorEvent(conn, {
        action: 'insurance_payer_updated', entityType: 'insurance_payer',
        entityId: id, detail: { fields: keys },
      });
      const [fresh] = await conn.query('SELECT * FROM insurance_payers WHERE id = ? LIMIT 1', [id]);
      return serializePayer(conn, fresh[0]);
    });
    if (!out) return res.status(404).json({ message: 'Payer not found' });
    res.json(serialize({ message: 'Payer updated', data: out }));
  } catch (e) { sendError(res, next, e); }
});

router.delete('/insurance/payers/:id', requirePerm(...MANAGE_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    await insurance.ensureInsuranceSchema();
    const out = await withTx(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM insurance_payers WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) return { status: 404, body: { message: 'Payer not found' } };
      const [[refs]] = await conn.query(
        `SELECT (SELECT COUNT(*) FROM customer_insurance_policies WHERE payer_id = ?) AS policies,
                (SELECT COUNT(*) FROM insurance_claims WHERE payer_id = ?) AS claims,
                (SELECT COUNT(*) FROM insurance_ledger WHERE payer_id = ?) AS ledger`,
        [id, id, id]);
      if (Number(refs.policies) || Number(refs.claims) || Number(refs.ledger)) {
        return { status: 422, body: {
          message: 'This payer has policies or claims and cannot be deleted — deactivate it instead.',
          errors: { payer: ['Payer is in use; deactivate it instead of deleting.'] },
        } };
      }
      await conn.query('DELETE FROM insurance_payers WHERE id = ?', [id]);
      await emitActorEvent(conn, {
        action: 'insurance_payer_deleted', entityType: 'insurance_payer',
        entityId: id, detail: { name: rows[0].name },
      });
      return { status: 200, body: { message: 'Payer deleted' } };
    });
    res.status(out.status).json(out.body);
  } catch (e) { sendError(res, next, e); }
});

// GET payer ledger: receivable entries + running balance.
router.get('/insurance/payers/:id/ledger', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    await insurance.ensureInsuranceSchema();
    const [rows] = await pool.query('SELECT * FROM insurance_payers WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Payer not found' });
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const [entries] = await pool.query(
      `SELECT l.*, si.posted_number AS sale_posted_number, c.name AS customer_name
         FROM insurance_ledger l
         LEFT JOIN sale_invoices si ON si.id = l.sale_invoice_id
         LEFT JOIN insurance_claims cl ON cl.id = l.claim_id
         LEFT JOIN customers c ON c.id = cl.customer_id
        WHERE l.payer_id = ? ORDER BY l.id DESC LIMIT ?`, [id, limit]);
    const [[totals]] = await pool.query(
      `SELECT COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) AS debit,
              COALESCE(SUM(CASE WHEN amount < 0 THEN -amount ELSE 0 END), 0) AS credit,
              COALESCE(SUM(amount), 0) AS balance
         FROM insurance_ledger WHERE payer_id = ?`, [id]);
    res.json(serialize({
      payer: await serializePayer(pool, rows[0]),
      balance: r2(Number(totals.balance)),
      total_receivable_added: r2(Number(totals.debit)),
      total_settled_or_written_off: r2(Number(totals.credit)),
      entries: entries.map((e) => ({
        ...e, id: Number(e.id), amount: r2(Number(e.amount)),
        balance_after: r2(Number(e.balance_after)),
        detail: insurance.parseJson(e.detail, null),
      })),
    }));
  } catch (e) { sendError(res, next, e); }
});

// ---- Policies ----
async function serializePolicy(conn, row) {
  const annualCap = row.annual_cap === null || row.annual_cap === undefined
    ? null : r2(Number(row.annual_cap));
  let used = 0;
  if (annualCap !== null) {
    used = await insurance.annualUsed(conn, row.id, { year: new Date().getUTCFullYear() });
  }
  const today = insurance.dateOnly(insurance.nowStr());
  const validFrom = insurance.dateOnly(row.valid_from);
  const validTo = insurance.dateOnly(row.valid_to);
  return {
    ...row,
    id: Number(row.id), customer_id: Number(row.customer_id), payer_id: Number(row.payer_id),
    copay_percent: r2(Number(row.copay_percent || 0)),
    per_claim_cap: row.per_claim_cap === null || row.per_claim_cap === undefined
      ? null : r2(Number(row.per_claim_cap)),
    annual_cap: annualCap, annual_used: used,
    annual_remaining: annualCap === null ? null : Math.max(0, r2(annualCap - used)),
    valid_from: validFrom, valid_to: validTo,
    is_primary: insurance.truthy(row.is_primary),
    is_active: insurance.truthy(row.is_active),
    payer_is_active: row.payer_is_active === undefined ? undefined : insurance.truthy(row.payer_is_active),
    is_valid_today: insurance.truthy(row.is_active)
      && (!validFrom || today >= validFrom) && (!validTo || today <= validTo),
  };
}

function validatePolicy(body, partial = false) {
  const errors = {};
  const data = {};
  const has = (k) => body[k] !== undefined;
  if (!partial || has('payer_id')) {
    data.payer_id = Number(body.payer_id) || null;
    if (!data.payer_id) errors.payer_id = ['Select a payer (insurer / TPA).'];
  }
  if (!partial || has('member_no')) {
    data.member_no = str(body.member_no, 100);
    if (!data.member_no) errors.member_no = ['The member number is required.'];
  }
  if (!partial || has('plan_name')) data.plan_name = str(body.plan_name, 255);
  if (!partial || has('copay_percent')) {
    data.copay_percent = body.copay_percent === '' || body.copay_percent === null
      || body.copay_percent === undefined ? 0 : Number(body.copay_percent);
    if (!Number.isFinite(data.copay_percent) || data.copay_percent < 0 || data.copay_percent > 100) {
      errors.copay_percent = ['Co-pay % must be between 0 and 100.'];
    } else data.copay_percent = r2(data.copay_percent);
  }
  for (const field of ['per_claim_cap', 'annual_cap']) {
    if (!partial || has(field)) {
      const v = body[field];
      data[field] = v === undefined || v === null || v === '' ? null : Number(v);
      if (data[field] !== null && (!Number.isFinite(data[field]) || data[field] < 0)) {
        errors[field] = ['Cap must be 0 or more, or empty for no cap.'];
      } else if (data[field] !== null) data[field] = r2(data[field]);
    }
  }
  for (const field of ['valid_from', 'valid_to']) {
    if (!partial || has(field)) {
      const v = body[field] ? String(body[field]).slice(0, 10) : null;
      if (v && !isCalendarDate(v)) errors[field] = ['Must be a valid date (YYYY-MM-DD).'];
      data[field] = v;
    }
  }
  if (data.valid_from && data.valid_to && data.valid_to < data.valid_from) {
    errors.valid_to = ['Valid-to date cannot be before valid-from date.'];
  }
  if (!partial || has('is_primary')) data.is_primary = boolInt(body.is_primary, 0);
  if (!partial || has('is_active')) data.is_active = boolInt(body.is_active, 1);
  if (!partial || has('notes')) data.notes = str(body.notes, 2000);
  return { errors, data };
}

router.get('/insurance/customers/:id/policies', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const customerId = idParam(req, res); if (!customerId) return;
    await insurance.ensureInsuranceSchema();
    const settings = await insurance.loadInsuranceSettings(pool);
    const [rows] = await pool.query(
      `SELECT pol.*, pay.name AS payer_name, pay.type AS payer_type,
              pay.is_active AS payer_is_active
         FROM customer_insurance_policies pol
         JOIN insurance_payers pay ON pay.id = pol.payer_id
        WHERE pol.customer_id = ?
        ORDER BY pol.is_primary DESC, pol.is_active DESC, pol.id ASC`, [customerId]);
    const data = [];
    for (const row of rows) data.push(await serializePolicy(pool, row));
    res.json(serialize({ data, insurance_enabled: !!settings.insurance_enabled }));
  } catch (e) { sendError(res, next, e); }
});

router.post('/insurance/customers/:id/policies', requirePerm(...MANAGE_PERMS, 'customer.update'), async (req, res, next) => {
  try {
    const customerId = idParam(req, res); if (!customerId) return;
    const { errors, data } = validatePolicy(req.body || {});
    if (Object.keys(errors).length) return validationError(res, errors);
    await insurance.ensureInsuranceSchema();
    const out = await withTx(async (conn) => {
      const [cust] = await conn.query('SELECT id, name FROM customers WHERE id = ? LIMIT 1', [customerId]);
      if (!cust.length) return { status: 404, body: { message: 'Customer not found' } };
      const [payer] = await conn.query('SELECT id FROM insurance_payers WHERE id = ? LIMIT 1', [data.payer_id]);
      if (!payer.length) {
        return { status: 422, body: { message: 'The given data was invalid.',
          errors: { payer_id: ['The selected payer does not exist.'] } } };
      }
      const [[existing]] = await conn.query(
        'SELECT COUNT(*) AS n FROM customer_insurance_policies WHERE customer_id = ?', [customerId]);
      const isPrimary = data.is_primary || Number(existing.n) === 0 ? 1 : 0;
      if (isPrimary) {
        await conn.query(
          'UPDATE customer_insurance_policies SET is_primary = 0 WHERE customer_id = ?', [customerId]);
      }
      const [ins] = await conn.query(
        `INSERT INTO customer_insurance_policies
           (customer_id, payer_id, member_no, plan_name, copay_percent, per_claim_cap,
            annual_cap, valid_from, valid_to, is_primary, is_active, notes, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [customerId, data.payer_id, data.member_no, data.plan_name, data.copay_percent,
         data.per_claim_cap, data.annual_cap, data.valid_from, data.valid_to,
         isPrimary, data.is_active, data.notes, req.user.id]);
      await emitActorEvent(conn, {
        action: 'insurance_policy_created', entityType: 'customer', entityId: customerId,
        detail: { policy_id: Number(ins.insertId), payer_id: data.payer_id, member_no: data.member_no },
      });
      const [rows] = await conn.query(
        `SELECT pol.*, pay.name AS payer_name, pay.type AS payer_type, pay.is_active AS payer_is_active
           FROM customer_insurance_policies pol JOIN insurance_payers pay ON pay.id = pol.payer_id
          WHERE pol.id = ? LIMIT 1`, [ins.insertId]);
      return { status: 201, body: { message: 'Insurance policy added', data: await serializePolicy(conn, rows[0]) } };
    });
    res.status(out.status).json(serialize(out.body));
  } catch (e) { sendError(res, next, e); }
});

router.put('/insurance/policies/:id', requirePerm(...MANAGE_PERMS, 'customer.update'), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    const { errors, data } = validatePolicy(req.body || {}, true);
    if (Object.keys(errors).length) return validationError(res, errors);
    await insurance.ensureInsuranceSchema();
    const out = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM customer_insurance_policies WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) return { status: 404, body: { message: 'Policy not found' } };
      if (data.payer_id) {
        const [payer] = await conn.query('SELECT id FROM insurance_payers WHERE id = ? LIMIT 1', [data.payer_id]);
        if (!payer.length) {
          return { status: 422, body: { message: 'The given data was invalid.',
            errors: { payer_id: ['The selected payer does not exist.'] } } };
        }
      }
      const merged = { ...rows[0], ...data };
      if (merged.valid_from && merged.valid_to
        && insurance.dateOnly(merged.valid_to) < insurance.dateOnly(merged.valid_from)) {
        return { status: 422, body: { message: 'The given data was invalid.',
          errors: { valid_to: ['Valid-to date cannot be before valid-from date.'] } } };
      }
      if (data.is_primary) {
        await conn.query(
          'UPDATE customer_insurance_policies SET is_primary = 0 WHERE customer_id = ? AND id != ?',
          [rows[0].customer_id, id]);
      }
      const keys = Object.keys(data);
      if (keys.length) {
        await conn.query(
          `UPDATE customer_insurance_policies SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
          [...keys.map((k) => data[k]), insurance.nowStr(), id]);
      }
      await emitActorEvent(conn, {
        action: 'insurance_policy_updated', entityType: 'customer',
        entityId: Number(rows[0].customer_id), detail: { policy_id: id, fields: keys },
      });
      const [fresh] = await conn.query(
        `SELECT pol.*, pay.name AS payer_name, pay.type AS payer_type, pay.is_active AS payer_is_active
           FROM customer_insurance_policies pol JOIN insurance_payers pay ON pay.id = pol.payer_id
          WHERE pol.id = ? LIMIT 1`, [id]);
      return { status: 200, body: { message: 'Insurance policy updated', data: await serializePolicy(conn, fresh[0]) } };
    });
    res.status(out.status).json(serialize(out.body));
  } catch (e) { sendError(res, next, e); }
});

router.delete('/insurance/policies/:id', requirePerm(...MANAGE_PERMS, 'customer.update'), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    await insurance.ensureInsuranceSchema();
    const out = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM customer_insurance_policies WHERE id = ? LIMIT 1', [id]);
      if (!rows.length) return { status: 404, body: { message: 'Policy not found' } };
      const [[refs]] = await conn.query(
        'SELECT COUNT(*) AS n FROM insurance_claims WHERE policy_id = ?', [id]);
      if (Number(refs.n)) {
        return { status: 422, body: {
          message: 'This policy has claims and cannot be deleted — deactivate it instead.',
          errors: { policy: ['Policy has claims; deactivate it instead of deleting.'] } } };
      }
      const wasPrimary = insurance.truthy(rows[0].is_primary);
      await conn.query('DELETE FROM customer_insurance_policies WHERE id = ?', [id]);
      if (wasPrimary) {
        const [nextRows] = await conn.query(
          `SELECT id FROM customer_insurance_policies
            WHERE customer_id = ? ORDER BY is_active DESC, id ASC LIMIT 1`, [rows[0].customer_id]);
        if (nextRows.length) {
          await conn.query(
            'UPDATE customer_insurance_policies SET is_primary = 1 WHERE id = ?', [nextRows[0].id]);
        }
      }
      await emitActorEvent(conn, {
        action: 'insurance_policy_deleted', entityType: 'customer',
        entityId: Number(rows[0].customer_id), detail: { policy_id: id },
      });
      return { status: 200, body: { message: 'Insurance policy deleted' } };
    });
    res.status(out.status).json(out.body);
  } catch (e) { sendError(res, next, e); }
});

// Split preview (POS/forms may also compute locally from the policy).
router.post('/insurance/preview', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    await insurance.ensureInsuranceSchema();
    const body = req.body || {};
    const settings = await insurance.loadInsuranceSettings(pool);
    const [cust] = await pool.query('SELECT id, name FROM customers WHERE id = ? LIMIT 1',
      [Number(body.customer_id) || 0]);
    const split = await insurance.validatePolicyForSale(pool, {
      settings, customerId: Number(body.customer_id) || null,
      customerName: cust[0]?.name, policyId: Number(body.policy_id) || null,
      date: body.date, total: Number(body.total) || 0,
      excludeInvoiceId: body.exclude_invoice_id ? Number(body.exclude_invoice_id) : null,
    });
    if (!split) return validationError(res, { policy_id: ['Select an insurance policy.'] });
    const { policy, ...rest } = split;
    res.json(serialize({ data: { ...rest, policy_id: Number(policy.id) } }));
  } catch (e) { sendError(res, next, e); }
});

// ---- Claims ----
const CLAIM_SELECT = `
  SELECT cl.*, pay.name AS payer_name, pay.type AS payer_type,
         c.name AS customer_name, c.phone AS customer_phone,
         si.posted_number AS sale_posted_number,
         pol.member_no, pol.plan_name
    FROM insurance_claims cl
    JOIN insurance_payers pay ON pay.id = cl.payer_id
    LEFT JOIN customers c ON c.id = cl.customer_id
    LEFT JOIN sale_invoices si ON si.id = cl.sale_invoice_id
    LEFT JOIN customer_insurance_policies pol ON pol.id = cl.policy_id`;

function claimFilters(req) {
  const where = [];
  const params = [];
  if (req.query.payer_id) { where.push('cl.payer_id = ?'); params.push(Number(req.query.payer_id)); }
  if (req.query.customer_id) { where.push('cl.customer_id = ?'); params.push(Number(req.query.customer_id)); }
  if (req.query.status) {
    const statuses = String(req.query.status).split(',').map((s) => s.trim())
      .filter((s) => insurance.CLAIM_STATUSES.includes(s));
    if (statuses.length) {
      where.push(`cl.status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
  }
  if (req.query.from) { where.push('cl.claim_date >= ?'); params.push(String(req.query.from).slice(0, 10)); }
  if (req.query.to) { where.push('cl.claim_date <= ?'); params.push(String(req.query.to).slice(0, 10)); }
  if (String(req.query.search || '').trim()) {
    const s = `%${String(req.query.search).trim()}%`;
    where.push(`(cl.claim_no LIKE ? OR cl.pre_auth_no LIKE ? OR si.posted_number LIKE ?
      OR c.name LIKE ? OR pol.member_no LIKE ? OR pay.name LIKE ?)`);
    params.push(s, s, s, s, s, s);
  }
  return { where, params };
}

router.get('/insurance/claims', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    await insurance.ensureInsuranceSchema();
    const { where, params } = claimFilters(req);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const page = Math.max(1, Number(req.query.page) || 1);
    const perPage = Math.min(200, Math.max(1, Number(req.query.per_page) || 50));
    const [[cnt]] = await pool.query(
      `SELECT COUNT(*) AS n FROM insurance_claims cl
         JOIN insurance_payers pay ON pay.id = cl.payer_id
         LEFT JOIN customers c ON c.id = cl.customer_id
         LEFT JOIN sale_invoices si ON si.id = cl.sale_invoice_id
         LEFT JOIN customer_insurance_policies pol ON pol.id = cl.policy_id ${clause}`, params);
    const [rows] = await pool.query(
      `${CLAIM_SELECT} ${clause} ORDER BY cl.id DESC LIMIT ? OFFSET ?`,
      [...params, perPage, (page - 1) * perPage]);
    const settings = await insurance.loadInsuranceSettings(pool);
    res.json(serialize({
      data: rows.map((r) => insurance.serializeClaim(r)),
      total: Number(cnt.n), page, per_page: perPage,
      insurance_enabled: !!settings.insurance_enabled,
    }));
  } catch (e) { sendError(res, next, e); }
});

router.get('/insurance/claims/:id', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    await insurance.ensureInsuranceSchema();
    const [rows] = await pool.query(`${CLAIM_SELECT} WHERE cl.id = ? LIMIT 1`, [id]);
    if (!rows.length) return res.status(404).json({ message: 'Claim not found' });
    const [payments] = await pool.query(
      `SELECT p.*, a.name AS account_name FROM insurance_claim_payments p
         LEFT JOIN accounts a ON a.id = p.account_id
        WHERE p.claim_id = ? ORDER BY p.id ASC`, [id]);
    const [ledger] = await pool.query(
      'SELECT * FROM insurance_ledger WHERE claim_id = ? ORDER BY id ASC', [id]);
    res.json(serialize({
      data: insurance.serializeClaim(rows[0]),
      payments: payments.map((p) => ({ ...p, id: Number(p.id), amount: r2(Number(p.amount)),
        payment_date: insurance.dateOnly(p.payment_date) })),
      ledger: ledger.map((e) => ({ ...e, id: Number(e.id), amount: r2(Number(e.amount)),
        balance_after: r2(Number(e.balance_after)), detail: insurance.parseJson(e.detail, null) })),
      allowed_transitions: insurance.CLAIM_TRANSITIONS[rows[0].status] || [],
    }));
  } catch (e) { sendError(res, next, e); }
});

router.post('/insurance/claims/:id/transition', requirePerm(...CLAIM_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    const to = String(req.body?.to || req.body?.status || '').trim().toLowerCase();
    if (!insurance.CLAIM_STATUSES.includes(to)) {
      return validationError(res, { status: [`Status must be one of: ${insurance.CLAIM_STATUSES.join(', ')}.`] });
    }
    await insurance.ensureInsuranceSchema();
    const out = await withTx(async (conn) => {
      const [rows] = await conn.query(
        'SELECT * FROM insurance_claims WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return null;
      const claim = rows[0];
      if (to === 'cancelled') insurance.assertClaimNotPaid(claim, 'cancel the claim on');
      await insurance.transitionClaim(conn, claim, {
        to, approvedAmount: req.body?.approved_amount,
        rejectionReason: req.body?.rejection_reason,
        claimNo: req.body?.claim_no, notes: req.body?.notes,
        userId: req.user.id,
      });
      const [fresh] = await conn.query(`${CLAIM_SELECT} WHERE cl.id = ? LIMIT 1`, [id]);
      return insurance.serializeClaim(fresh[0]);
    });
    if (!out) return res.status(404).json({ message: 'Claim not found' });
    res.json(serialize({ message: `Claim moved to ${to}`, data: out }));
  } catch (e) { sendError(res, next, e); }
});

// Record an insurer payment (partial allowed). Money deposits into the
// named account (cash -> Cash in Hand). A cheque is PENDING: it neither
// settles the claim (paid_amount / status / receivable ledger unchanged)
// nor deposits — settlement happens only on clearance via
// POST /insurance/claims/:id/payments/:paymentId/cheque-status. Pending
// cheques reserve against the outstanding approved amount so the claim
// cannot be over-committed while a cheque is in flight.
router.post('/insurance/claims/:id/payments', requirePerm(...PAY_PERMS), async (req, res, next) => {
  try {
    const id = idParam(req, res); if (!id) return;
    const body = req.body || {};
    const amount = r2(Number(body.amount));
    const method = String(body.payment_method || 'bank_transfer').toLowerCase();
    if (!(amount > 0)) return validationError(res, { amount: ['Payment amount must be more than 0.'] });
    if (!['cash', 'bank_transfer', 'card', 'mobile_wallet', 'cheque', 'other'].includes(method)) {
      return validationError(res, { payment_method: ['Invalid payment method.'] });
    }
    const paymentDate = body.payment_date ? String(body.payment_date).slice(0, 10)
      : insurance.dateOnly(insurance.nowStr());
    if (!isCalendarDate(paymentDate)) {
      return validationError(res, { payment_date: ['Must be a valid date (YYYY-MM-DD).'] });
    }
    const idemKey = body.idempotency_key || req.headers['idempotency-key'] || null;
    await insurance.ensureInsuranceSchema();
    const out = await withTx(async (conn) => {
      if (idemKey) {
        const [existing] = await conn.query(
          'SELECT * FROM insurance_claim_payments WHERE idempotency_key = ? LIMIT 1',
          [String(idemKey).slice(0, 191)]);
        if (existing.length) {
          if (Number(existing[0].claim_id) !== id || r2(Number(existing[0].amount)) !== amount
            || (existing[0].payment_method || '') !== method) {
            const e = new Error('Idempotency key already used with a different payment.');
            e.status = 409; e.body = { message: e.message, already_posted: true };
            throw e;
          }
          const [fresh] = await conn.query(`${CLAIM_SELECT} WHERE cl.id = ? LIMIT 1`, [id]);
          return { status: 200, body: {
            message: 'Insurer payment already recorded', already_posted: true,
            payment: { ...existing[0], amount }, data: insurance.serializeClaim(fresh[0]),
          } };
        }
      }
      const [rows] = await conn.query(
        'SELECT * FROM insurance_claims WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
      if (!rows.length) return { status: 404, body: { message: 'Claim not found' } };
      const claim = rows[0];
      if (!['approved', 'partially_paid'].includes(claim.status)) {
        return { status: 422, body: {
          message: `Payments can only be recorded on an approved claim (this claim is ${claim.status}).`,
          errors: { status: [`Claim is ${claim.status}; approve it before recording payment.`] } } };
      }
      const approved = r2(Number(claim.approved_amount ?? claim.claim_amount ?? 0));
      const paidBefore = r2(Number(claim.paid_amount || 0));
      const [[pendingRow]] = await conn.query(
        `SELECT COALESCE(SUM(amount), 0) AS s FROM insurance_claim_payments
          WHERE claim_id = ? AND payment_method = 'cheque' AND cheque_status = 'pending'`,
        [id]);
      const pendingCheques = r2(Number(pendingRow?.s || 0));
      const outstanding = r2(approved - paidBefore - pendingCheques);
      if (amount > outstanding + 0.009) {
        return { status: 422, body: {
          message: `Payment Rs. ${amount.toFixed(2)} exceeds the outstanding approved amount Rs. ${outstanding.toFixed(2)}.`,
          errors: { amount: [`Outstanding is Rs. ${outstanding.toFixed(2)}.`] } } };
      }
      let account = null;
      if (method === 'cash') {
        account = await resolveAccount(conn, body.account_id ? Number(body.account_id) : null, 'cash');
      } else if (SETTLED_NONCASH_METHODS.includes(method)) {
        account = await resolveSalePaymentAccount(
          conn, body.account_id ? Number(body.account_id) : null, method);
      } else if (body.account_id) {
        const [accRows] = await conn.query('SELECT * FROM accounts WHERE id = ? LIMIT 1',
          [Number(body.account_id)]);
        account = accRows[0] || null;
        if (!account) {
          return { status: 422, body: {
            message: 'The selected account does not exist.',
            errors: { account_id: ['The selected account does not exist.'] } } };
        }
        if (account.type !== 'bank' || !account.is_active) {
          return { status: 422, body: {
            message: 'A cheque must clear into an active bank account.',
            errors: { account_id: ['A cheque must clear into an active bank account.'] } } };
        }
      }
      const [ins] = await conn.query(
        `INSERT INTO insurance_claim_payments
           (claim_id, payer_id, amount, payment_date, payment_method, account_id,
            reference, notes, idempotency_key, created_by, terminal_id, cheque_status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, claim.payer_id, amount, paymentDate, method, account?.id || null,
         str(body.reference, 255), str(body.notes, 2000),
         idemKey ? String(idemKey).slice(0, 191) : null, req.user.id,
         require('../services/actorContext').currentTerminalId(),
         method === 'cheque' ? 'pending' : null]);
      if (method === 'cheque') {
        await emitActorEvent(conn, {
          action: 'insurance_claim_cheque_pending', entityType: 'insurance_claim', entityId: id,
          detail: { amount, payment_id: Number(ins.insertId), account_id: account?.id || null },
        });
        const [freshPending] = await conn.query(`${CLAIM_SELECT} WHERE cl.id = ? LIMIT 1`, [id]);
        const [payPending] = await conn.query(
          'SELECT * FROM insurance_claim_payments WHERE id = ? LIMIT 1', [ins.insertId]);
        return { status: 201, body: {
          message: 'Cheque recorded as pending — the claim settles when the cheque clears',
          payment: { ...payPending[0], id: Number(payPending[0].id), amount },
          data: insurance.serializeClaim(freshPending[0]),
          pending_cheque_amount: r2(pendingCheques + amount),
        } };
      }
      const paidAfter = r2(paidBefore + amount);
      const status = paidAfter >= approved - 0.009 ? 'paid' : 'partially_paid';
      await conn.query(
        `UPDATE insurance_claims SET paid_amount = ?, status = ?,
           paid_at = ?, updated_at = ? WHERE id = ?`,
        [paidAfter, status, status === 'paid' ? insurance.nowStr() : claim.paid_at,
         insurance.nowStr(), id]);
      const freshClaim = { ...claim, paid_amount: paidAfter, status };
      await insurance.syncClaimLedger(conn, freshClaim, {
        entryType: 'claim_payment',
        reason: `Insurer payment received (${method})${body.reference ? ` ref ${body.reference}` : ''}`,
        userId: req.user.id,
        detail: { payment_id: Number(ins.insertId), payment_method: method,
          account_id: account?.id || null, reference: str(body.reference, 255) },
      });
      if (account) {
        await deposit(conn, account, amount, 'insurance_claim_payment', Number(ins.insertId),
          `Insurance claim #${id} payment received`, req.user.id);
      }
      await emitActorEvent(conn, {
        action: 'insurance_claim_payment', entityType: 'insurance_claim', entityId: id,
        detail: { amount, payment_method: method, account_id: account?.id || null,
          paid_amount: paidAfter, status },
      });
      const [fresh] = await conn.query(`${CLAIM_SELECT} WHERE cl.id = ? LIMIT 1`, [id]);
      const [payRows] = await conn.query(
        'SELECT * FROM insurance_claim_payments WHERE id = ? LIMIT 1', [ins.insertId]);
      return { status: 201, body: {
        message: status === 'paid' ? 'Claim paid in full' : 'Partial insurer payment recorded',
        payment: { ...payRows[0], id: Number(payRows[0].id), amount },
        data: insurance.serializeClaim(fresh[0]),
      } };
    });
    res.status(out.status).json(serialize(out.body));
  } catch (e) { sendError(res, next, e); }
});

// Cheque lifecycle for an insurer payment: pending -> cleared (settles
// the claim + deposits into the bank account) or bounced/reversed
// (pending: reservation released, nothing moved; cleared: deposit
// withdrawn back, paid_amount/status/ledger reversed). Re-clearing or
// re-reversing is an idempotent replay, never a second movement.
router.post('/insurance/claims/:id/payments/:paymentId/cheque-status',
  requirePerm(...PAY_PERMS), async (req, res, next) => {
    try {
      const id = idParam(req, res); if (!id) return;
      const paymentId = idParam(req, res, 'paymentId'); if (!paymentId) return;
      const body = req.body || {};
      const status = String(body.status || body.cheque_status || '').trim().toLowerCase();
      if (!['cleared', 'bounced', 'reversed'].includes(status)) {
        return validationError(res, { status: ['Status must be cleared, bounced or reversed.'] });
      }
      await insurance.ensureInsuranceSchema();
      const out = await withTx(async (conn) => {
        const [claimRows] = await conn.query(
          'SELECT * FROM insurance_claims WHERE id = ? LIMIT 1 FOR UPDATE', [id]);
        if (!claimRows.length) return { status: 404, body: { message: 'Claim not found' } };
        const claim = claimRows[0];
        const [payRows] = await conn.query(
          'SELECT * FROM insurance_claim_payments WHERE id = ? AND claim_id = ? LIMIT 1 FOR UPDATE',
          [paymentId, id]);
        if (!payRows.length) return { status: 404, body: { message: 'Insurer payment not found' } };
        const payment = payRows[0];
        if (payment.payment_method !== 'cheque') {
          return { status: 422, body: {
            message: 'Only a cheque payment has a clearance lifecycle.',
            errors: { payment_method: ['Only a cheque payment can be cleared or bounced.'] } } };
        }
        const amount = r2(Number(payment.amount));
        const approved = r2(Number(claim.approved_amount ?? claim.claim_amount ?? 0));
        const paidBefore = r2(Number(claim.paid_amount || 0));
        const reply = async (message, extra = {}) => {
          const [fresh] = await conn.query(`${CLAIM_SELECT} WHERE cl.id = ? LIMIT 1`, [id]);
          const [freshPay] = await conn.query(
            'SELECT * FROM insurance_claim_payments WHERE id = ? LIMIT 1', [paymentId]);
          return { status: 200, body: {
            message, ...extra,
            payment: { ...freshPay[0], id: Number(freshPay[0].id), amount },
            data: insurance.serializeClaim(fresh[0]),
          } };
        };
        if (status === 'cleared') {
          if (payment.cheque_status === 'cleared') {
            return reply('Cheque already cleared', { already_posted: true });
          }
          if (['bounced', 'reversed'].includes(payment.cheque_status)) {
            return { status: 422, body: {
              message: `A ${payment.cheque_status} cheque cannot be cleared. Record a new payment.`,
              errors: { status: [`Cheque is ${payment.cheque_status}.`] } } };
          }
          if (payment.cheque_status === null) {
            // Legacy cheque recorded before pending-cheque handling: it
            // already settled the claim but never deposited. Clearing
            // now only deposits — paid_amount/ledger must not move again.
            const legacyAccount = await resolveChequeAccount(conn,
              body.account_id ? Number(body.account_id) : (payment.account_id || null));
            if (legacyAccount.type !== 'bank' || !legacyAccount.is_active) {
              return { status: 422, body: {
                message: 'A cheque must clear into an active bank account.',
                errors: { account_id: ['A cheque must clear into an active bank account.'] } } };
            }
            await conn.query(
              `UPDATE insurance_claim_payments
                  SET cheque_status = 'cleared', cleared_at = ?, account_id = ?
                WHERE id = ?`,
              [insurance.nowStr(), legacyAccount.id, paymentId]);
            await deposit(conn, legacyAccount, amount, 'insurance_claim_payment', paymentId,
              `Insurance claim #${id} cheque cleared`, req.user.id);
            return reply('Cheque cleared — amount deposited');
          }
          if (!['approved', 'partially_paid'].includes(claim.status)
            || amount > r2(approved - paidBefore) + 0.009) {
            return { status: 422, body: {
              message: `Cheque Rs. ${amount.toFixed(2)} cannot clear against this claim (${claim.status}, outstanding Rs. ${r2(approved - paidBefore).toFixed(2)}).`,
              errors: { status: ['Claim is not awaiting this cheque amount.'] } } };
          }
          const account = await resolveChequeAccount(conn,
            body.account_id ? Number(body.account_id) : (payment.account_id || null));
          if (account.type !== 'bank' || !account.is_active) {
            return { status: 422, body: {
              message: 'A cheque must clear into an active bank account.',
              errors: { account_id: ['A cheque must clear into an active bank account.'] } } };
          }
          await conn.query(
            `UPDATE insurance_claim_payments
                SET cheque_status = 'cleared', cleared_at = ?, account_id = ?
              WHERE id = ?`,
            [insurance.nowStr(), account.id, paymentId]);
          const paidAfter = r2(paidBefore + amount);
          const claimStatus = paidAfter >= approved - 0.009 ? 'paid' : 'partially_paid';
          await conn.query(
            `UPDATE insurance_claims SET paid_amount = ?, status = ?,
               paid_at = ?, updated_at = ? WHERE id = ?`,
            [paidAfter, claimStatus,
             claimStatus === 'paid' ? insurance.nowStr() : claim.paid_at,
             insurance.nowStr(), id]);
          await insurance.syncClaimLedger(conn,
            { ...claim, paid_amount: paidAfter, status: claimStatus }, {
              entryType: 'claim_payment',
              reason: `Insurer cheque cleared${payment.reference ? ` ref ${payment.reference}` : ''}`,
              userId: req.user.id,
              detail: { payment_id: paymentId, payment_method: 'cheque', account_id: account.id },
            });
          await deposit(conn, account, amount, 'insurance_claim_payment', paymentId,
            `Insurance claim #${id} cheque cleared`, req.user.id);
          await emitActorEvent(conn, {
            action: 'insurance_claim_cheque_cleared', entityType: 'insurance_claim', entityId: id,
            detail: { amount, payment_id: paymentId, account_id: account.id, paid_amount: paidAfter, status: claimStatus },
          });
          return reply(claimStatus === 'paid'
            ? 'Cheque cleared — claim paid in full' : 'Cheque cleared — partial payment settled');
        }
        // bounced / reversed
        if (['bounced', 'reversed'].includes(payment.cheque_status)) {
          return reply(`Cheque already ${payment.cheque_status}`, { already_posted: true });
        }
        if (payment.cheque_status === 'cleared' || payment.cheque_status === null) {
          const [txns] = await conn.query(
            `SELECT * FROM account_transactions
              WHERE reference_type = 'insurance_claim_payment' AND reference_id = ?
                AND type = 'deposit' ORDER BY id DESC LIMIT 1`, [paymentId]);
          if (txns.length) {
            const [[acc]] = await conn.query(
              'SELECT * FROM accounts WHERE id = ? LIMIT 1', [txns[0].account_id]);
            if (acc) {
              await withdraw(conn, acc, r2(Number(txns[0].amount)),
                'insurance_claim_payment_reversal', paymentId,
                `Insurance claim #${id} cheque ${status} — reversal`, req.user.id);
            }
          }
          const paidAfter = Math.max(0, r2(paidBefore - amount));
          const claimStatus = paidAfter >= approved - 0.009 && approved > 0
            ? 'paid' : (paidAfter > 0 ? 'partially_paid' : 'approved');
          await conn.query(
            `UPDATE insurance_claims SET paid_amount = ?, status = ?,
               paid_at = ?, updated_at = ? WHERE id = ?`,
            [paidAfter, claimStatus,
             claimStatus === 'paid' ? claim.paid_at : null, insurance.nowStr(), id]);
          await insurance.syncClaimLedger(conn,
            { ...claim, paid_amount: paidAfter, status: claimStatus }, {
              entryType: 'claim_payment_reversal',
              reason: `Insurer cheque ${status} — payment reversed`,
              userId: req.user.id,
              detail: { payment_id: paymentId, payment_method: 'cheque' },
            });
        }
        await conn.query(
          `UPDATE insurance_claim_payments
              SET cheque_status = ?, reversed_at = ? WHERE id = ?`,
          [status, insurance.nowStr(), paymentId]);
        await emitActorEvent(conn, {
          action: `insurance_claim_cheque_${status}`, entityType: 'insurance_claim', entityId: id,
          detail: { amount, payment_id: paymentId },
        });
        return reply(`Cheque marked ${status}`);
      });
      res.status(out.status).json(serialize(out.body));
    } catch (e) { sendError(res, next, e); }
  });

// Claim report: totals, status counts, aging buckets (outstanding only),
// per-payer receivable. Filters: payer_id, status, from, to.
router.get('/insurance/report', requirePerm(...READ_PERMS), async (req, res, next) => {
  try {
    await insurance.ensureInsuranceSchema();
    const { where, params } = claimFilters(req);
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const [rows] = await pool.query(`${CLAIM_SELECT} ${clause} ORDER BY cl.claim_date ASC, cl.id ASC`, params);
    const claims = rows.map((r) => insurance.serializeClaim(r));
    const buckets = { '0-30': { count: 0, amount: 0 }, '31-60': { count: 0, amount: 0 },
      '61-90': { count: 0, amount: 0 }, '90+': { count: 0, amount: 0 } };
    const byStatus = {};
    const byPayer = new Map();
    const totals = { claims: claims.length, claim_amount: 0, approved_amount: 0,
      paid_amount: 0, outstanding: 0, patient_amount: 0, bill_total: 0 };
    for (const c of claims) {
      totals.claim_amount = r2(totals.claim_amount + c.claim_amount);
      totals.approved_amount = r2(totals.approved_amount + (c.approved_amount || 0));
      totals.paid_amount = r2(totals.paid_amount + c.paid_amount);
      totals.outstanding = r2(totals.outstanding + c.outstanding);
      totals.patient_amount = r2(totals.patient_amount + c.patient_amount);
      totals.bill_total = r2(totals.bill_total + c.bill_total);
      byStatus[c.status] = byStatus[c.status] || { count: 0, claim_amount: 0, outstanding: 0 };
      byStatus[c.status].count += 1;
      byStatus[c.status].claim_amount = r2(byStatus[c.status].claim_amount + c.claim_amount);
      byStatus[c.status].outstanding = r2(byStatus[c.status].outstanding + c.outstanding);
      if (c.outstanding > 0 && c.aging_bucket) {
        buckets[c.aging_bucket].count += 1;
        buckets[c.aging_bucket].amount = r2(buckets[c.aging_bucket].amount + c.outstanding);
      }
      const key = c.payer_id;
      if (!byPayer.has(key)) {
        byPayer.set(key, { payer_id: key, payer_name: c.payer_name, claims: 0,
          claim_amount: 0, paid_amount: 0, outstanding: 0 });
      }
      const p = byPayer.get(key);
      p.claims += 1;
      p.claim_amount = r2(p.claim_amount + c.claim_amount);
      p.paid_amount = r2(p.paid_amount + c.paid_amount);
      p.outstanding = r2(p.outstanding + c.outstanding);
    }
    // Ledger balance per payer is the receivable truth (all claims, not
    // just the filtered set) — include it alongside filtered totals.
    const payers = [];
    for (const p of byPayer.values()) {
      payers.push({ ...p, ledger_balance: await insurance.payerBalance(pool, p.payer_id) });
    }
    const settings = await insurance.loadInsuranceSettings(pool);
    res.json(serialize({
      insurance_enabled: !!settings.insurance_enabled,
      totals, by_status: byStatus, aging: buckets,
      by_payer: payers.sort((a, b) => b.outstanding - a.outstanding),
      claims,
    }));
  } catch (e) { sendError(res, next, e); }
});

module.exports = router;
