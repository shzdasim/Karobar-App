// Customers routes — mirrors Laravel CustomerController.
const express = require('express');
const { pool } = require('../db');
const { makeCrud } = require('../crud');
const { serialize, todayStr, validatePartyContact, validationError, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const clinical = require('../services/clinicalChecks');
const channelSep = require('../services/channelSeparation');
const advanceTax = require('../services/advanceTax');
const { sendWhatsAppMessage } = require('../services/whatsappAgent');

const router = express.Router();
router.use(authMiddleware);
// Gap #6: date_of_birth / pregnancy_status / customer_allergies may not
// exist on an unmigrated DB yet — runtime ensure (cached, best-effort so
// a restricted ALTER never takes the whole customers API down; the
// migrator is the backstop).
router.use(async (req, res, next) => {
  try { await clinical.ensureClinicalSchema(); } catch { /* see above */ }
  try { await channelSep.ensureChannelSchema(); } catch { /* migrator backstop */ }
  try { await advanceTax.ensureAdvanceTaxSchema(); } catch { /* migrator backstop */ }
  next();
});

function validateChannelCustomerFields(data) {
  const errors = {};
  if (data.customer_type !== undefined && data.customer_type !== null && data.customer_type !== '') {
    const t = String(data.customer_type).toLowerCase().trim();
    if (!['retail', 'wholesale', 'both'].includes(t)) {
      errors.customer_type = ['The customer_type must be retail, wholesale or both.'];
    } else data.customer_type = t;
  }
  if (data.atl_status !== undefined && data.atl_status !== null && data.atl_status !== '') {
    const atl = String(data.atl_status).toLowerCase().trim();
    if (!advanceTax.ATL_STATUSES.includes(atl)) {
      errors.atl_status = [`The atl_status must be one of: ${advanceTax.ATL_STATUSES.join(', ')}.`];
    } else data.atl_status = atl;
  }
  for (const f of ['retail_credit_limit', 'wholesale_credit_limit']) {
    if (data[f] !== undefined && data[f] !== null && data[f] !== '' && Number(data[f]) < 0) {
      errors[f] = [`The ${f} must be at least 0.`];
    }
  }
  return errors;
}
const PREGNANCY_STATUSES = ['unknown', 'not_pregnant', 'pregnant', 'breastfeeding'];
function validateClinicalCustomerFields(data) {
  const errors = {};
  if (data.date_of_birth !== undefined && data.date_of_birth !== null && data.date_of_birth !== '') {
    const dob = String(data.date_of_birth).slice(0, 10);
    if (!isCalendarDate(dob)) {
      errors.date_of_birth = ['The date_of_birth must be a valid date (YYYY-MM-DD).'];
    } else if (dob > todayStr()) {
      errors.date_of_birth = ['The date_of_birth must not be in the future.'];
    } else {
      data.date_of_birth = dob;
    }
  }
  if (data.pregnancy_status !== undefined && data.pregnancy_status !== null && data.pregnancy_status !== '') {
    const status = String(data.pregnancy_status).toLowerCase().trim().replace(/[\s-]+/g, '_');
    if (!PREGNANCY_STATUSES.includes(status)) {
      errors.pregnancy_status = [`The pregnancy_status must be one of: ${PREGNANCY_STATUSES.join(', ')}.`];
    } else {
      data.pregnancy_status = status;
    }
  }
  return errors;
}

const CUSTOMER_FIELDS = ['name', 'email', 'phone', 'address', 'credit_limit', 'credit_days',
  'credit_status', 'tax_number', 'tax_status', 'is_regular', 'refill_cycle', 'refill_custom_days',
  'reminder_lead_days', 'next_refill_date', 'last_refill_reminded_at', 'last_refill_collected_at',
  'reminder_language', 'regular_notes', 'date_of_birth', 'pregnancy_status',
  'customer_type', 'retail_credit_limit', 'retail_credit_days',
  'wholesale_credit_limit', 'wholesale_credit_days', 'atl_status', 'atl_verified_at'];

const crud = makeCrud({
  table: 'customers',
  perm: 'customer',
  searchCols: ['name', 'phone', 'email'],
  searchSelect: 'id, name, email, phone, address, credit_limit, credit_days, credit_status, tax_number, tax_status, is_regular, customer_type, retail_credit_limit, retail_credit_days, wholesale_credit_limit, wholesale_credit_days, atl_status',
  // Perf Batch 3 (audit Q10): slim list columns — the customers page
  // still loads the full list for counts/regular/bulk-reminder, but
  // not clinical/private columns it never shows (show/edit fetch the
  // full row by id).
  indexSelect: 'customers.id, customers.name, customers.email, customers.phone, customers.address, customers.credit_limit, customers.credit_days, customers.credit_status, customers.tax_number, customers.tax_status, customers.is_regular, customers.refill_cycle, customers.refill_custom_days, customers.reminder_lead_days, customers.next_refill_date, customers.last_refill_reminded_at, customers.last_refill_collected_at, customers.reminder_language, customers.regular_notes, customers.customer_type, customers.retail_credit_limit, customers.retail_credit_days, customers.wholesale_credit_limit, customers.wholesale_credit_days, customers.atl_status, customers.created_at, customers.updated_at',
  indexOrder: 'name',
  searchOrder: "CASE WHEN LOWER(TRIM(name)) LIKE '%walk%in%' THEN 0 ELSE 1 END, name",
  storeFields: CUSTOMER_FIELDS,
  updateFields: CUSTOMER_FIELDS,
  uniqueFields: ['name', 'email'],
  exportHeaders: ['name', 'email', 'phone', 'address', 'credit_limit', 'credit_days', 'credit_status', 'tax_number', 'tax_status'],
  exportRow: (c) => [c.name, c.email, c.phone, c.address, c.credit_limit, c.credit_days, c.credit_status, c.tax_number, c.tax_status],
  beforeStore: async (b, data) => {
    // Audit 2026-12-17: whitespace-only names saved; crud unique check is
    // case-sensitive on SQLite so case-variant duplicates slipped through.
    if (!data.name || !String(data.name).trim()) return { __validationErrors: { name: ['The name field is required.'] } };
    data.name = String(data.name).trim();
    if (data.email) data.email = String(data.email).trim();
    const [dupName] = await pool.query('SELECT id FROM customers WHERE LOWER(TRIM(name)) = LOWER(?) LIMIT 1', [data.name]);
    if (dupName.length) return { __validationErrors: { name: ['The name has already been taken.'] } };
    if (data.email) {
      const [dupEmail] = await pool.query('SELECT id FROM customers WHERE LOWER(TRIM(email)) = LOWER(?) LIMIT 1', [data.email]);
      if (dupEmail.length) return { __validationErrors: { email: ['The email has already been taken.'] } };
    }
    // SWEEP2-A1-BUG-10: malformed email / negative credit_limit were stored
    // verbatim. Field-specific 422 via the crud hook contract.
    const errors = { ...validatePartyContact(data), ...validateClinicalCustomerFields(data), ...validateChannelCustomerFields(data) };
    if (Object.keys(errors).length) return { __validationErrors: errors };
    if (data.is_regular !== undefined) data.is_regular = data.is_regular ? 1 : 0;
    return data;
  },
  beforeUpdate: async (b, data, existing) => {
    if (b.name !== undefined) {
      if (!b.name || !String(b.name).trim()) return { __validationErrors: { name: ['The name field is required.'] } };
      data.name = String(b.name).trim();
      const [dupName] = await pool.query('SELECT id FROM customers WHERE LOWER(TRIM(name)) = LOWER(?) AND id != ? LIMIT 1', [data.name, existing.id]);
      if (dupName.length) return { __validationErrors: { name: ['The name has already been taken.'] } };
    }
    if (data.email) {
      data.email = String(data.email).trim();
      const [dupEmail] = await pool.query('SELECT id FROM customers WHERE LOWER(TRIM(email)) = LOWER(?) AND id != ? LIMIT 1', [data.email, existing.id]);
      if (dupEmail.length) return { __validationErrors: { email: ['The email has already been taken.'] } };
    }
    const errors = { ...validatePartyContact(data), ...validateClinicalCustomerFields(data), ...validateChannelCustomerFields(data) };
    if (Object.keys(errors).length) return { __validationErrors: errors };
    if (data.is_regular !== undefined) data.is_regular = data.is_regular ? 1 : 0;
    return data;
  },
  deleteGuard: async (customer) => {
    const [[c]] = await pool.query('SELECT COUNT(*) AS n FROM sale_invoices WHERE customer_id = ?', [customer.id]);
    if (Number(c.n) > 0) return 'Cannot delete: customer has sale invoices.';
    // R18-BUG-02 (cascade class): customer_ledgers.customer_id is
    // ON DELETE CASCADE, so deleting a customer silently destroyed its
    // ledger history. Block the delete while ledger rows exist.
    const [[l]] = await pool.query('SELECT COUNT(*) AS n FROM customer_ledgers WHERE customer_id = ?', [customer.id]);
    if (Number(l.n) > 0) return 'Cannot delete: customer has ledger entries.';
    // Audit 2026-12-17: sale_returns.customer_id is ON DELETE CASCADE — a
    // customer whose only history is a cash-refund return (no invoice, no
    // ledger row) deleted cleanly and took the return + its stock/cash
    // history with it. Loyalty points and insurance policies cascade too.
    const [[sr]] = await pool.query('SELECT COUNT(*) AS n FROM sale_returns WHERE customer_id = ?', [customer.id]);
    if (Number(sr.n) > 0) return 'Cannot delete: customer has sale returns.';
    for (const [table, label] of [['loyalty_ledger', 'loyalty history'], ['customer_insurance_policies', 'insurance policies']]) {
      try {
        const [[x]] = await pool.query(`SELECT COUNT(*) AS n FROM ${table} WHERE customer_id = ?`, [customer.id]);
        if (Number(x.n) > 0) return `Cannot delete: customer has ${label}.`;
      } catch { /* table absent on an unmigrated DB: nothing to cascade */ }
    }
    return null;
  },
});

// Wholesale-only per-customer price memory (Malik): price + discount
// remembered from saved wholesale bills, auto-picked next bill.
router.get('/:customer/channel-prices', requirePerm('customer.view', 'sale-invoice.view'), async (req, res, next) => {
  try {
    const channel = String(req.query.channel || 'wholesale');
    if (channel !== 'wholesale') return res.json([]);
    res.json(await channelSep.listCustomerPrices(pool, Number(req.params.customer), 'wholesale'));
  } catch (e) { next(e); }
});
router.put('/:customer/channel-prices', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const saved = await channelSep.saveCustomerPriceMemory(pool, {
      customerId: Number(req.params.customer), channel: 'wholesale', items, invoiceId: null,
    });
    res.json({ saved, prices: await channelSep.listCustomerPrices(pool, Number(req.params.customer), 'wholesale') });
  } catch (e) { next(e); }
});

// GET /api/customers/:customer/credit-summary
router.get('/:customer/credit-summary', requirePerm('customer.view'), async (req, res, next) => {
  try {
    const id = req.params.customer;
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [id]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const c = rows[0];
    const [[bal]] = await pool.query(
      `SELECT COALESCE(SUM(total - total_receive), 0) AS net FROM sale_invoices
       WHERE customer_id = ? AND (status IS NULL OR status != 'reversed')`, [id]);
    const netBalance = Math.round(Number(bal.net) * 100) / 100;
    const creditLimit = c.credit_limit !== null && c.credit_limit !== undefined ? Number(c.credit_limit) : null;
    const availableCredit = creditLimit !== null ? Math.max(0, Math.round((creditLimit - netBalance) * 100) / 100) : null;
    const isLimitExceeded = creditLimit !== null && creditLimit > 0 && netBalance > creditLimit;
    const today = todayStr();
    const [open] = await pool.query(
      `SELECT id, posted_number, date, due_date, total, total_receive, (total - total_receive) AS due
       FROM sale_invoices
       WHERE customer_id = ? AND invoice_type = 'credit' AND (status IS NULL OR status != 'reversed')
         AND (total - total_receive) > 0 ORDER BY date`,
      [id]
    );
    let totalOverdue = 0, overdueCount = 0, oldestDue = null;
    for (const inv of open) {
      const dueDate = String(inv.due_date || inv.date || '').slice(0, 10);
      if (dueDate && dueDate < today) {
        totalOverdue += Number(inv.due);
        overdueCount++;
        if (!oldestDue || dueDate < oldestDue) oldestDue = dueDate;
      }
    }
    res.json({
      customer_id: c.id, name: c.name, phone: c.phone,
      credit_status: c.credit_status || 'active',
      credit_limit: creditLimit, credit_days: c.credit_days ?? 30,
      customer_type: c.customer_type || 'both',
      retail_credit: channelSep.creditTermsFor(c, 'retail'),
      wholesale_credit: channelSep.creditTermsFor(c, 'wholesale'),
      net_balance: netBalance, current_balance: netBalance,
      available_credit: availableCredit, is_limit_exceeded: isLimitExceeded,
      total_overdue: Math.round(totalOverdue * 100) / 100,
      overdue_invoices_count: overdueCount, oldest_due_date: oldestDue,
    });
  } catch (e) { next(e); }
});

// Refill reminders (WhatsApp agent + Cloud API fallback).
function buildRefillMessage(c, storeName) {
  const name = c.name || 'Customer';
  const due = c.next_refill_date ? String(c.next_refill_date).slice(0, 10) : 'soon';
  return `Hello ${name}, this is a friendly reminder from ${storeName || 'Karobar App'} that your medication refill is due on ${due}. Please reply or visit us to reorder.`;
}

router.get('/:customer/refill-reminder-preview', requirePerm('customer.view'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const [setRows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
    const storeName = setRows[0]?.store_name || 'Karobar App';
    const message = buildRefillMessage(rows[0], storeName);
    res.json({ customer: serialize(rows[0]), message });
  } catch (e) { next(e); }
});
router.post('/:customer/send-refill-reminder', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const c = rows[0];
    if (!c.phone) return res.status(422).json({ message: 'Customer has no phone number.', sent: false });
    const [setRows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
    const storeName = setRows[0]?.store_name || 'Karobar App';
    const msg = req.body?.message ? String(req.body.message) : buildRefillMessage(c, storeName);
    const result = await sendWhatsAppMessage({ phone: c.phone, message: msg });
    res.json({ ...result, sent: !!result.ok });
  } catch (e) { next(e); }
});
router.post('/:customer/advance-refill-cycle', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const c = rows[0];
    const days = Math.max(1, Number(req.body?.days || c.refill_interval_days || 30));
    const base = c.next_refill_date ? new Date(String(c.next_refill_date).slice(0, 10) + 'T00:00:00') : new Date();
    base.setDate(base.getDate() + days);
    const nextIso = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
    try {
      await pool.query('UPDATE customers SET next_refill_date = ? WHERE id = ?', [nextIso, c.id]);
    } catch { /* column may not exist on legacy schema */ }
    const [fresh] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [c.id]);
    res.json({ message: `Refill cycle advanced to ${nextIso}.`, next_refill_date: nextIso, customer: serialize(fresh[0] || c) });
  } catch (e) { next(e); }
});
router.post('/send-bulk-refill-reminders', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.customer_ids) ? req.body.customer_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.json({ message: 'No customers selected.', sent: 0, failed: 0 });
    const [rows] = await pool.query(`SELECT * FROM customers WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    const [setRows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1');
    const storeName = setRows[0]?.store_name || 'Karobar App';
    let sent = 0;
    let failed = 0;
    for (const c of rows) {
      if (!c.phone) { failed++; continue; }
      try {
        const r = await sendWhatsAppMessage({ phone: c.phone, message: buildRefillMessage(c, storeName) });
        if (r.ok) sent++; else failed++;
      } catch { failed++; }
    }
    res.json({ message: `Refill reminders processed: ${sent} sent, ${failed} failed.`, sent, failed });
  } catch (e) { next(e); }
});

// --- Customer allergies (gap #6 clinical checks) ---
// GET  /api/customers/:customer/allergies
// PUT  /api/customers/:customer/allergies  { allergies: [{ allergen,
//        allergen_type: drug|class|other, severity, reaction, notes }] }
// PUT replaces the customer's whole allergy set atomically.
const ALLERGY_TYPES = ['drug', 'class', 'other'];
const ALLERGY_SEVERITIES = ['mild', 'moderate', 'severe', 'anaphylaxis', 'unknown'];
function serializeAllergy(row) {
  return {
    id: Number(row.id),
    customer_id: Number(row.customer_id),
    allergen: row.allergen,
    allergen_type: row.allergen_type,
    severity: row.severity,
    reaction: row.reaction ?? null,
    notes: row.notes ?? null,
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
  };
}
async function loadAllergies(customerId) {
  const [rows] = await pool.query(
    'SELECT * FROM customer_allergies WHERE customer_id = ? ORDER BY id', [customerId]);
  return rows.map(serializeAllergy);
}
router.get('/:customer/allergies',
  requirePerm('customer.view', 'sale-invoice.view', 'sale-invoice.create', 'barcode-pos.create'),
  async (req, res, next) => {
    try {
      const [rows] = await pool.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
      if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
      res.json({ customer_id: Number(req.params.customer), allergies: await loadAllergies(req.params.customer) });
    } catch (e) { next(e); }
  });
router.put('/:customer/allergies', requirePerm('customer.update'), async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT id FROM customers WHERE id = ? LIMIT 1', [req.params.customer]);
    if (!rows.length) return res.status(404).json({ message: 'Customer not found' });
    const list = req.body?.allergies;
    if (!Array.isArray(list)) {
      return validationError(res, { allergies: ['The allergies field must be an array.'] });
    }
    if (list.length > 100) {
      return validationError(res, { allergies: ['At most 100 allergies per customer.'] });
    }
    const errors = {};
    const cleaned = [];
    const seen = new Set();
    list.forEach((entry, i) => {
      const e = entry || {};
      const allergen = String(e.allergen || '').trim();
      const rawAllergenType = String(e.allergen_type || 'drug').toLowerCase().trim();
      const allergenType = rawAllergenType === 'drug_class' ? 'class'
        : ['food', 'environment'].includes(rawAllergenType) ? 'other' : rawAllergenType;
      const severity = String(e.severity || 'moderate').toLowerCase().trim();
      if (!allergen) errors[`allergies.${i}.allergen`] = ['The allergen field is required.'];
      else if (allergen.length > 255) errors[`allergies.${i}.allergen`] = ['The allergen must not be greater than 255 characters.'];
      if (!ALLERGY_TYPES.includes(allergenType)) {
        errors[`allergies.${i}.allergen_type`] = [`The allergen_type must be one of: ${ALLERGY_TYPES.join(', ')}.`];
      }
      if (!ALLERGY_SEVERITIES.includes(severity)) {
        errors[`allergies.${i}.severity`] = [`The severity must be one of: ${ALLERGY_SEVERITIES.join(', ')}.`];
      }
      for (const f of ['reaction', 'notes']) {
        if (e[f] !== undefined && e[f] !== null && String(e[f]).length > 2000) {
          errors[`allergies.${i}.${f}`] = [`The ${f} must not be greater than 2000 characters.`];
        }
      }
      const key = `${allergenType}:${allergen.toLowerCase()}`;
      if (allergen && !seen.has(key)) {
        seen.add(key);
        cleaned.push({
          allergen,
          allergen_type: allergenType,
          severity,
          reaction: e.reaction ? String(e.reaction).trim() : null,
          notes: e.notes ? String(e.notes).trim() : null,
        });
      }
    });
    if (Object.keys(errors).length) return validationError(res, errors);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await conn.query('DELETE FROM customer_allergies WHERE customer_id = ?', [req.params.customer]);
      for (const a of cleaned) {
        // eslint-disable-next-line no-await-in-loop
        await conn.query(
          `INSERT INTO customer_allergies
             (customer_id, allergen, allergen_type, severity, reaction, notes, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [req.params.customer, a.allergen, a.allergen_type, a.severity,
            a.reaction, a.notes, req.user.id]);
      }
      await conn.commit();
    } catch (e) {
      await conn.rollback().catch(() => {});
      throw e;
    } finally {
      conn.release();
    }
    res.json({ customer_id: Number(req.params.customer), allergies: await loadAllergies(req.params.customer) });
  } catch (e) { next(e); }
});

router.use(crud);
module.exports = router;
