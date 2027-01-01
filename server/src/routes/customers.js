// Customers routes — mirrors Laravel CustomerController.
const express = require('express');
const { pool } = require('../db');
const { makeCrud } = require('../crud');
const { serialize, todayStr, validatePartyContact, validationError, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const clinical = require('../services/clinicalChecks');
const channelSep = require('../services/channelSeparation');
const advanceTax = require('../services/advanceTax');
const distribution = require('../services/distribution');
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
  try { await distribution.ensureDistributionSchema(); } catch { /* migrator backstop */ }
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


// Distribution Module 1 customer identity fields (all optional; NTN
// reuses tax_number). Licence status is computed, never stored.
const DISTRIBUTION_CUSTOMER_FIELDS = ['distribution_customer_type', 'proprietor_name',
  'landmark', 'mobile', 'contact_person', 'contact_mobile', 'town_id', 'area_id',
  'area_name', 'distribution_salesman_id', 'supply_day', 'price_list',
  // Block & Zone Routes: customer route order + day override
  // (zone/block themselves are derived from the town, never stored twice).
  'route_sequence', 'route_day',
  'drug_licence_no', 'drug_licence_category', 'drug_licence_expiry',
  'registration_no', 'registration_expiry', 'strn', 'cnic', 'specialisation',
  // Module 4 Urdu print identity (optional; empty = English in Urdu bill).
  'urdu_name', 'urdu_address', 'print_language'];
const isSqliteDriver = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
// SQL twin of distribution.licenceStatus() for list select + filter.
// Warn window reads the setting so badges and the filter agree.
function licenceStatusSql() {
  const licNo = "COALESCE(NULLIF(TRIM(customers.drug_licence_no), ''), NULLIF(TRIM(customers.registration_no), ''))";
  const licExp = `CASE WHEN NULLIF(TRIM(customers.drug_licence_no), '') IS NOT NULL
    THEN customers.drug_licence_expiry ELSE customers.registration_expiry END`;
  const warn = "COALESCE((SELECT distribution_licence_warn_days FROM settings WHERE id = 1), 30)";
  const today = isSqliteDriver ? "date('now')" : 'CURDATE()';
  const horizon = isSqliteDriver
    ? `date('now', '+' || ${warn} || ' days')`
    : `DATE_ADD(CURDATE(), INTERVAL ${warn} DAY)`;
  return `CASE WHEN ${licNo} IS NULL OR ${licExp} IS NULL OR ${licExp} = '' THEN 'missing'
    WHEN ${licExp} < ${today} THEN 'expired'
    WHEN ${licExp} <= ${horizon} THEN 'expiring' ELSE 'valid' END`;
}
async function validateDistributionCustomerFields(data, existing = {}) {
  const errors = {};
  for (const f of ['drug_licence_expiry', 'registration_expiry']) {
    if (data[f] !== undefined && data[f] !== null && data[f] !== '') {
      const v = String(data[f]).slice(0, 10);
      if (!isCalendarDate(v)) errors[f] = [`The ${f} must be a valid date (YYYY-MM-DD).`];
      else data[f] = v;
    }
  }
  for (const [f, table] of [['town_id', 'distribution_towns'],
    ['area_id', 'distribution_areas'], ['distribution_salesman_id', 'distribution_salesmen']]) {
    if (data[f] !== undefined && data[f] !== null && data[f] !== '') {
      const n = Number(data[f]);
      if (!Number.isInteger(n) || n <= 0) {
        errors[f] = [`The ${f} must be a valid id.`];
      } else {
        data[f] = n;
        const [rows] = await pool.query(`SELECT id FROM ${table} WHERE id = ? LIMIT 1`, [n]);
        if (!rows.length) errors[f] = [`The selected ${f} does not exist.`];
      }
    } else if (data[f] === '') data[f] = null;
  }
  if (data.print_language !== undefined && data.print_language !== null && data.print_language !== '') {
    const lang = String(data.print_language).toLowerCase();
    if (!['english', 'urdu', 'both'].includes(lang)) {
      errors.print_language = ['Print language must be english, urdu or both.'];
    } else data.print_language = lang;
  } else if (data.print_language === '') data.print_language = null;
  if (data.route_sequence !== undefined) {
    const routeSvc = require('../services/distributionRoutes');
    data.route_sequence = routeSvc.normalizeSequence(data.route_sequence);
    if (Number.isNaN(data.route_sequence)) {
      errors.route_sequence = ['Route sequence must be a whole number (1, 2, 3…) or empty.'];
    }
  }
  if (data.route_day !== undefined) {
    const routeSvc = require('../services/distributionRoutes');
    const days = routeSvc.normalizeRouteDays(data.route_day);
    if (data.route_day && !days) {
      errors.route_day = ['Route day must be a weekday name (Monday to Sunday) or empty.'];
    } else data.route_day = days;
  }
  const townId = data.town_id !== undefined ? data.town_id : existing.town_id;
  const areaId = data.area_id !== undefined ? data.area_id : existing.area_id;
  // Zone/block are derived from the town, never stored on the
  // customer. A block_id/zone_id sent without (or against) the town
  // used to be silently dropped, then Recovery could not place the
  // customer (full-test B2) — say so in plain words instead.
  for (const [f, col, word] of [['block_id', 'block_id', 'Block'], ['zone_id', 'zone_id', 'Zone']]) {
    if (data[f] === undefined || data[f] === null || data[f] === '') continue;
    const wanted = Number(data[f]);
    if (!townId) {
      errors[f] = [`${word} comes from the town. Choose the customer's town first — the ${word.toLowerCase()} follows it.`];
    } else if (!errors.town_id) {
      const [trows] = await pool.query(
        `SELECT ${col} AS v FROM distribution_towns WHERE id = ? LIMIT 1`, [townId]);
      if (trows.length && Number(trows[0].v || 0) !== wanted) {
        errors[f] = [`That ${word.toLowerCase()} does not match the selected town. Change the town, or move the town to that ${word.toLowerCase()} in Towns, Blocks & Zones.`];
      }
    }
    delete data[f];
  }
  if (!errors.area_id && townId && areaId) {
    const [rows] = await pool.query(
      'SELECT town_id FROM distribution_areas WHERE id = ? LIMIT 1', [areaId]);
    if (rows.length && Number(rows[0].town_id) !== Number(townId)) {
      errors.area_id = ['The selected area does not belong to the selected town.'];
    }
  }
  return errors;
}
async function enrichCustomer(row) {
  if (!row) return row;
  const out = { ...row };
  try {
    const ctx = await distribution.distributionContext();
    out.licence_status = distribution.licenceStatus(out, { warnDays: ctx.warn_days });
  } catch (_) {
    out.licence_status = distribution.licenceStatus(out);
  }
  out.town_name = null; out.salesman_name = null;
  out.zone_id = null; out.zone_name = null; out.block_id = null; out.block_name = null;
  try {
    if (out.town_id) {
      const [t] = await pool.query(
        `SELECT t.name, t.zone_id, t.block_id, z.name AS zone_name, b.name AS block_name
           FROM distribution_towns t
           LEFT JOIN distribution_zones z ON z.id = t.zone_id
           LEFT JOIN distribution_blocks b ON b.id = t.block_id
          WHERE t.id = ? LIMIT 1`, [out.town_id]);
      out.town_name = t[0]?.name || null;
      out.zone_id = t[0]?.zone_id ? Number(t[0].zone_id) : null;
      out.zone_name = t[0]?.zone_name || null;
      out.block_id = t[0]?.block_id ? Number(t[0].block_id) : null;
      out.block_name = t[0]?.block_name || null;
    }
    if (out.distribution_salesman_id) {
      const [sm] = await pool.query(
        'SELECT name FROM distribution_salesmen WHERE id = ? LIMIT 1', [out.distribution_salesman_id]);
      out.salesman_name = sm[0]?.name || null;
    }
    if (out.area_id) {
      const [a] = await pool.query('SELECT name FROM distribution_areas WHERE id = ? LIMIT 1', [out.area_id]);
      if (a.length) out.area_name = a[0].name;
    }
  } catch (_) { /* masters absent on an unmigrated DB */ }
  return out;
}

const CUSTOMER_FIELDS = ['name', 'email', 'phone', 'address', 'credit_limit', 'credit_days',
  'credit_status', 'tax_number', 'tax_status', 'is_regular', 'refill_cycle', 'refill_custom_days',
  'reminder_lead_days', 'next_refill_date', 'last_refill_reminded_at', 'last_refill_collected_at',
  'reminder_language', 'regular_notes', 'date_of_birth', 'pregnancy_status',
  'customer_type', 'retail_credit_limit', 'retail_credit_days',
  'wholesale_credit_limit', 'wholesale_credit_days', 'atl_status', 'atl_verified_at',
  ...DISTRIBUTION_CUSTOMER_FIELDS];

const crud = makeCrud({
  table: 'customers',
  perm: 'customer',
  searchCols: ['customers.name', 'customers.phone', 'customers.email', 'customers.mobile',
    'customers.tax_number', 'customers.drug_licence_no', 'customers.registration_no'],
  searchSelect: `customers.id, customers.name, customers.email, customers.phone, customers.address,
    customers.credit_limit, customers.credit_days, customers.credit_status, customers.tax_number,
    customers.tax_status, customers.is_regular, customers.customer_type, customers.retail_credit_limit,
    customers.retail_credit_days, customers.wholesale_credit_limit, customers.wholesale_credit_days,
    customers.atl_status, ${DISTRIBUTION_CUSTOMER_FIELDS.filter((f) => f !== 'area_name').map((f) => `customers.${f}`).join(', ')},
    COALESCE(da.name, customers.area_name) AS area_name, dt.name AS town_name, ds.name AS salesman_name, dt.zone_id AS zone_id, dz.name AS zone_name, dt.block_id AS block_id, db.name AS block_name, (${licenceStatusSql()}) AS licence_status`,
  searchFrom: `customers
    LEFT JOIN distribution_towns dt ON dt.id = customers.town_id
    LEFT JOIN distribution_salesmen ds ON ds.id = customers.distribution_salesman_id
    LEFT JOIN distribution_areas da ON da.id = customers.area_id
    LEFT JOIN distribution_zones dz ON dz.id = dt.zone_id
    LEFT JOIN distribution_blocks db ON db.id = dt.block_id`,
  // Perf Batch 3 (audit Q10): slim list columns — the customers page
  // still loads the full list for counts/regular/bulk-reminder, but
  // not clinical/private columns it never shows (show/edit fetch the
  // full row by id).
  indexSelect: 'customers.id, customers.name, customers.email, customers.phone, customers.address, customers.credit_limit, customers.credit_days, customers.credit_status, customers.tax_number, customers.tax_status, customers.is_regular, customers.refill_cycle, customers.refill_custom_days, customers.reminder_lead_days, customers.next_refill_date, customers.last_refill_reminded_at, customers.last_refill_collected_at, customers.reminder_language, customers.regular_notes, customers.customer_type, customers.retail_credit_limit, customers.retail_credit_days, customers.wholesale_credit_limit, customers.wholesale_credit_days, customers.atl_status, ' + DISTRIBUTION_CUSTOMER_FIELDS.filter((f) => f !== 'area_name').map((f) => `customers.${f}`).join(', ') + ', COALESCE(da.name, customers.area_name) AS area_name, dt.name AS town_name, ds.name AS salesman_name, dt.zone_id AS zone_id, dz.name AS zone_name, dt.block_id AS block_id, db.name AS block_name, (' + licenceStatusSql() + ') AS licence_status, customers.created_at, customers.updated_at',
  indexJoins: ` LEFT JOIN distribution_towns dt ON dt.id = customers.town_id
    LEFT JOIN distribution_salesmen ds ON ds.id = customers.distribution_salesman_id
    LEFT JOIN distribution_areas da ON da.id = customers.area_id
    LEFT JOIN distribution_zones dz ON dz.id = dt.zone_id
    LEFT JOIN distribution_blocks db ON db.id = dt.block_id`,
  indexOrder: 'customers.name',
  searchOrder: "CASE WHEN LOWER(TRIM(customers.name)) LIKE '%walk%in%' THEN 0 ELSE 1 END, customers.name",
  storeFields: CUSTOMER_FIELDS,
  updateFields: CUSTOMER_FIELDS,
  uniqueFields: ['name', 'email'],
  exportHeaders: ['name', 'email', 'phone', 'address', 'credit_limit', 'credit_days', 'credit_status', 'tax_number', 'tax_status'],
  exportRow: (c) => [c.name, c.email, c.phone, c.address, c.credit_limit, c.credit_days, c.credit_status, c.tax_number, c.tax_status],
  indexFilter: (req) => {
    const where = [];
    const params = [];
    for (const f of ['town_id', 'distribution_salesman_id']) {
      const v = Number(req.query[f]);
      if (Number.isInteger(v) && v > 0) { where.push(`customers.${f} = ?`); params.push(v); }
    }
    for (const q of ['zone_id', 'block_id']) {
      const v = Number(req.query[q]);
      if (Number.isInteger(v) && v > 0) {
        // Subquery, not a join alias: the count query has no joins.
        where.push(`customers.town_id IN (SELECT id FROM distribution_towns WHERE ${q} = ?)`);
        params.push(v);
      }
    }
    const type = String(req.query.distribution_customer_type || '').trim();
    if (type) { where.push('customers.distribution_customer_type = ?'); params.push(type); }
    const status = String(req.query.licence_status || '').trim().toLowerCase();
    if (['valid', 'expiring', 'expired', 'missing'].includes(status)) {
      where.push(`(${licenceStatusSql()}) = ?`);
      params.push(status);
    }
    return where.length ? { sql: where.join(' AND '), params } : null;
  },
  showExtra: enrichCustomer,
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
    const errors = { ...validatePartyContact(data), ...validateClinicalCustomerFields(data), ...validateChannelCustomerFields(data), ...(await validateDistributionCustomerFields(Object.assign(data, { block_id: b?.block_id, zone_id: b?.zone_id }))) };
    if (Object.keys(errors).length) return { __validationErrors: errors };
    delete data.block_id; delete data.zone_id;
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
    const errors = { ...validatePartyContact(data), ...validateClinicalCustomerFields(data), ...validateChannelCustomerFields(data), ...(await validateDistributionCustomerFields(Object.assign(data, { block_id: b?.block_id, zone_id: b?.zone_id }), existing)) };
    if (Object.keys(errors).length) return { __validationErrors: errors };
    delete data.block_id; delete data.zone_id;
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
