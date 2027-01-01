// Company Ledger + Purchase-to-Principal API (Missing-features
// Module 1). Mounted at /api, paths /distribution/company-ledger/*.
// Distribution add-on + distribution business mode required, same
// gate as claims. Permissions:
//   distribution.company_ledger.view          read ledger/aging/export
//   distribution.company_ledger.manage        allocations + manual entries
//   distribution.company_ledger.approve-opening  opening import decisions
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError, todayStr, isCalendarDate } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const cl = require('../services/distributionCompanyLedger');

const router = express.Router();
router.use('/distribution/company-ledger', authMiddleware);
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await cl.ensureCompanyLedgerSchema(); } catch (_) { /* migrator backstop */ }
  next();
});

const view = requirePerm(
  'distribution.company_ledger',
  'distribution.company_ledger.view',
  'distribution.company_ledger.manage',
  'distribution.company_ledger.approve-opening');
const manage = requirePerm(
  'distribution.company_ledger', 'distribution.company_ledger.manage');
const approveOpening = requirePerm(
  'distribution.company_ledger', 'distribution.company_ledger.approve-opening');

function handleError(e, res, next) {
  if (e && e.status && e.body) return res.status(e.status).json(e.body);
  if (e && e.status === 422) return validationError(res, { error: [e.message] });
  return next(e);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { handleError(e, res, next); }
};
async function requireMode() { await cl.requireDistributionMode(); }
function dateParam(req, name) {
  const v = req.query[name];
  if (v === undefined || v === null || v === '') return null;
  const s = String(v).slice(0, 10);
  if (!isCalendarDate(s)) {
    const e = new Error(`${name} is not a valid date (expected YYYY-MM-DD).`);
    e.status = 422;
    e.body = { message: e.message, errors: { [name]: [e.message] } };
    throw e;
  }
  return s;
}
const idParam = (req, name = 'id') => Number(req.params[name]);

// ---- Summary / ledger / aging / print / export ----
router.get('/distribution/company-ledger/summary', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.companiesSummary(pool, {
    asOf: dateParam(req, 'as_of') || dateParam(req, 'to'),
  })));
}));

router.get('/distribution/company-ledger/export.xlsx', view, wrap(async (req, res) => {
  await requireMode();
  const buf = await cl.summaryXlsx(pool, { asOf: dateParam(req, 'as_of') });
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', 'attachment; filename="company-ledger-summary.xlsx"');
  res.send(buf);
}));

router.get('/distribution/company-ledger/aging', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.allCompaniesAging(pool, {
    asOf: dateParam(req, 'as_of') || todayStr(),
  })));
}));

router.get('/distribution/company-ledger/companies/:companyId/ledger', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.companyLedger(pool, idParam(req, 'companyId'), {
    from: dateParam(req, 'from'), to: dateParam(req, 'to'),
  })));
}));

router.get('/distribution/company-ledger/companies/:companyId/aging', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.companyAging(pool, idParam(req, 'companyId'), {
    asOf: dateParam(req, 'as_of') || todayStr(),
  })));
}));

router.get('/distribution/company-ledger/companies/:companyId/print-data', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.printData(pool, idParam(req, 'companyId'), {
    from: dateParam(req, 'from'), to: dateParam(req, 'to'),
  })));
}));

router.get('/distribution/company-ledger/companies/:companyId/export.xlsx', view, wrap(async (req, res) => {
  await requireMode();
  const buf = await cl.companyLedgerXlsx(pool, idParam(req, 'companyId'), {
    from: dateParam(req, 'from'), to: dateParam(req, 'to'),
  });
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition',
    `attachment; filename="company-ledger-${idParam(req, 'companyId')}.xlsx"`);
  res.send(buf);
}));

router.get('/distribution/company-ledger/unallocated-purchases', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.unallocatedPurchases(pool, {
    from: dateParam(req, 'from'), to: dateParam(req, 'to'),
    supplierId: req.query.supplier_id ? Number(req.query.supplier_id) : null,
    q: String(req.query.q || req.query.search || '').trim(),
    limit: req.query.limit ? Number(req.query.limit) : 500,
  })));
}));

router.get('/distribution/company-ledger/audit', view, wrap(async (req, res) => {
  await requireMode();
  const where = [];
  const params = [];
  if (req.query.company_id) { where.push('a.company_id = ?'); params.push(Number(req.query.company_id)); }
  if (req.query.entity_type) { where.push('a.entity_type = ?'); params.push(String(req.query.entity_type)); }
  if (req.query.entity_id) { where.push('a.entity_id = ?'); params.push(Number(req.query.entity_id)); }
  const [rows] = await pool.query(
    `SELECT a.*, co.name AS company_name, u.name AS user_name
       FROM distribution_company_ledger_audit a
       LEFT JOIN distribution_companies co ON co.id = a.company_id
       LEFT JOIN users u ON u.id = a.user_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.id DESC LIMIT 500`, params);
  res.json(serialize({
    audit: rows.map((r) => ({
      ...r, id: Number(r.id),
      company_id: r.company_id ? Number(r.company_id) : null,
      entity_id: r.entity_id ? Number(r.entity_id) : null,
      amount: r.amount === null ? null : Number(r.amount),
      signed_amount: r.signed_amount === null ? null : Number(r.signed_amount),
      before: r.before_json ? JSON.parse(r.before_json) : null,
      after: r.after_json ? JSON.parse(r.after_json) : null,
      before_json: undefined, after_json: undefined,
    })),
  }));
}));

// ---- Purchase principal allocations ----
router.get('/distribution/company-ledger/allocations', view, wrap(async (req, res) => {
  await requireMode();
  const where = [];
  const params = [];
  if (req.query.purchase_invoice_id) {
    where.push('a.purchase_invoice_id = ?');
    params.push(Number(req.query.purchase_invoice_id));
  }
  if (req.query.company_id) { where.push('a.company_id = ?'); params.push(Number(req.query.company_id)); }
  if (req.query.supplier_id) { where.push('a.supplier_id = ?'); params.push(Number(req.query.supplier_id)); }
  const [rows] = await pool.query(
    `SELECT a.*, co.name AS company_name, co.code AS company_code,
            sup.name AS supplier_name, pi.posted_number, pi.invoice_number,
            pi.posted_date AS invoice_date, pi.total_amount AS invoice_total
       FROM distribution_purchase_company_allocations a
       JOIN distribution_companies co ON co.id = a.company_id
       JOIN purchase_invoices pi ON pi.id = a.purchase_invoice_id
       LEFT JOIN suppliers sup ON sup.id = a.supplier_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.allocation_date DESC, a.id DESC LIMIT 1000`, params);
  const { serializeAllocation } = require('../services/distributionCompanyLedger');
  res.json(serialize({
    allocations: rows.map((r) => (serializeAllocation
      ? serializeAllocation(r)
      : { ...r, id: Number(r.id), amount: Number(r.amount) })),
  }));
}));

router.post('/distribution/company-ledger/allocations', manage, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.createAllocation(conn, req.body || {}, req.user));
  res.status(201).json(serialize(out));
}));

router.put('/distribution/company-ledger/allocations/:id', manage, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.updateAllocation(
    conn, idParam(req), req.body || {}, req.user));
  res.json(serialize(out));
}));

router.delete('/distribution/company-ledger/allocations/:id', manage, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.deleteAllocation(
    conn, idParam(req), req.body || {}, req.user));
  res.json(serialize(out));
}));

router.get('/distribution/company-ledger/purchases/:purchaseId/allocations', view, wrap(async (req, res) => {
  await requireMode();
  const summary = await cl.invoiceAllocationsSummary(pool, idParam(req, 'purchaseId'));
  if (!summary) return res.status(404).json({ message: 'Purchase invoice not found' });
  return res.json(serialize(summary));
}));

router.post('/distribution/company-ledger/purchases/:purchaseId/allocations', manage, wrap(async (req, res) => {
  await requireMode();
  const allocations = (req.body || {}).allocations || (req.body || {}).company_allocations;
  if (!Array.isArray(allocations)) {
    return validationError(res, { allocations: ['Give the full allocation list for this purchase (empty list clears it).'] });
  }
  const out = await cl.withTx((conn) => cl.replaceInvoiceAllocations(
    conn, idParam(req, 'purchaseId'), allocations, req.user, req.body || {}));
  return res.json(serialize(out));
}));

// ---- Manual entries: payment / receipt / adjustment / reversal ----
router.get('/distribution/company-ledger/entries', view, wrap(async (req, res) => {
  await requireMode();
  const where = [];
  const params = [];
  if (req.query.company_id) { where.push('e.company_id = ?'); params.push(Number(req.query.company_id)); }
  if (req.query.entry_type) { where.push('e.entry_type = ?'); params.push(String(req.query.entry_type)); }
  const [rows] = await pool.query(
    `SELECT e.*, co.name AS company_name, co.code AS company_code,
            sup.name AS supplier_name, acc.name AS account_name,
            u.name AS created_by_name
       FROM distribution_company_ledger_entries e
       JOIN distribution_companies co ON co.id = e.company_id
       LEFT JOIN suppliers sup ON sup.id = e.supplier_id
       LEFT JOIN accounts acc ON acc.id = e.account_id
       LEFT JOIN users u ON u.id = e.created_by
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY e.entry_date DESC, e.id DESC LIMIT 1000`, params);
  res.json(serialize({ entries: rows.map((r) => cl.serializeEntry(r)) }));
}));

router.post('/distribution/company-ledger/entries', manage, wrap(async (req, res) => {
  await requireMode();
  const entry = await cl.withTx((conn) => cl.createManualEntry(conn, req.body || {}, req.user));
  res.status(201).json(serialize({ entry }));
}));

router.post('/distribution/company-ledger/entries/:id/reverse', manage, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.reverseEntry(
    conn, idParam(req), req.body || {}, req.user));
  res.status(201).json(serialize(out));
}));

// ---- Opening COMPANYS import / parked review ----
router.post('/distribution/company-ledger/opening/preview', view, wrap(async (req, res) => {
  await requireMode();
  const rows = (req.body || {}).rows || (req.body || {}).items;
  // park:true parks the review batch in the same call (still posts
  // nothing); plain preview writes nothing at all.
  if ((req.body || {}).park === true) {
    if (!require('../auth').can(req.user,
      'distribution.company_ledger', 'distribution.company_ledger.approve-opening')) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    const out = await cl.withTx((conn) => cl.importOpening(conn, req.body || {}, req.user));
    return res.status(out.duplicate ? 200 : 201).json(serialize(out));
  }
  return res.json(serialize(await cl.previewOpening(pool, rows)));
}));

router.post('/distribution/company-ledger/opening/pd2010-preview', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.pd2010Preview(pool, req.body || {})));
}));

router.get('/distribution/company-ledger/opening/pd2010-preview', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.pd2010Preview(pool, {})));
}));

router.post('/distribution/company-ledger/opening/import', approveOpening, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.importOpening(conn, req.body || {}, req.user));
  res.status(out.duplicate ? 200 : 201).json(serialize(out));
}));

router.get('/distribution/company-ledger/opening/batches', view, wrap(async (req, res) => {
  await requireMode();
  const [rows] = await pool.query(
    `SELECT b.*, u.name AS created_by_name,
            SUM(CASE WHEN i.status = 'parked' THEN 1 ELSE 0 END) AS parked_count,
            SUM(CASE WHEN i.status = 'approved' THEN 1 ELSE 0 END) AS approved_count,
            SUM(CASE WHEN i.status = 'rejected' THEN 1 ELSE 0 END) AS rejected_count,
            COUNT(i.id) AS item_count
       FROM distribution_company_opening_batches b
       LEFT JOIN distribution_company_opening_items i ON i.batch_id = b.id
       LEFT JOIN users u ON u.id = b.created_by
      GROUP BY b.id, u.name
      ORDER BY b.id DESC LIMIT 200`);
  res.json(serialize({
    batches: rows.map((b) => ({
      id: Number(b.id), source: b.source, status: b.status,
      reference: b.reference || null, note: b.note || null,
      total_payable: Number(b.total_payable), total_receivable: Number(b.total_receivable),
      net_signed: Math.round((Number(b.total_payable) - Number(b.total_receivable)) * 100) / 100,
      item_count: Number(b.item_count || 0),
      parked_count: Number(b.parked_count || 0),
      approved_count: Number(b.approved_count || 0),
      rejected_count: Number(b.rejected_count || 0),
      created_by: b.created_by ? Number(b.created_by) : null,
      created_by_name: b.created_by_name || null,
      created_at: b.created_at || null,
    })),
  }));
}));

router.get('/distribution/company-ledger/opening/batches/:id', view, wrap(async (req, res) => {
  await requireMode();
  const batch = await cl.openingBatchDetail(pool, idParam(req));
  if (!batch) return res.status(404).json({ message: 'Opening batch not found' });
  return res.json(serialize({ batch }));
}));

router.put('/distribution/company-ledger/opening/items/:id', approveOpening, wrap(async (req, res) => {
  await requireMode();
  const item = await cl.withTx((conn) => cl.updateOpeningItem(
    conn, idParam(req), req.body || {}, req.user));
  res.json(serialize({ item }));
}));

router.post('/distribution/company-ledger/opening/items/:id/approve', approveOpening, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.approveOpeningItem(
    conn, idParam(req), req.body || {}, req.user));
  res.json(serialize(out));
}));

router.post('/distribution/company-ledger/opening/items/:id/reject', approveOpening, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.rejectOpeningItem(
    conn, idParam(req), req.body || {}, req.user));
  res.json(serialize(out));
}));

router.post('/distribution/company-ledger/opening/batches/:id/approve', approveOpening, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.decideOpeningBatch(
    conn, idParam(req), 'approve', req.body || {}, req.user));
  res.json(serialize(out));
}));

router.post('/distribution/company-ledger/opening/batches/:id/reject', approveOpening, wrap(async (req, res) => {
  await requireMode();
  const out = await cl.withTx((conn) => cl.decideOpeningBatch(
    conn, idParam(req), 'reject', req.body || {}, req.user));
  res.json(serialize(out));
}));


// ---- Compatibility aliases (frontend contract shapes) ----
router.get('/distribution/company-ledger/purchases/unallocated', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.unallocatedPurchases(pool, {
    from: dateParam(req, 'from'), to: dateParam(req, 'to'),
    supplierId: req.query.supplier_id ? Number(req.query.supplier_id) : null,
    q: String(req.query.q || req.query.search || '').trim(),
  })));
}));

router.get('/distribution/company-ledger/export', view, wrap(async (req, res) => {
  await requireMode();
  const companyId = req.query.company_id ? Number(req.query.company_id) : null;
  const buf = companyId
    ? await cl.companyLedgerXlsx(pool, companyId, {
      from: dateParam(req, 'from'), to: dateParam(req, 'to'),
    })
    : await cl.summaryXlsx(pool, { asOf: dateParam(req, 'to') });
  res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', 'attachment; filename="company-ledger.xlsx"');
  res.send(buf);
}));

router.get('/distribution/company-ledger/opening', view, wrap(async (req, res) => {
  await requireMode();
  const [rows] = await pool.query(
    'SELECT id FROM distribution_company_opening_batches ORDER BY id DESC LIMIT 200');
  const batches = [];
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    const batch = await cl.openingBatchDetail(pool, Number(r.id));
    batches.push({
      ...batch,
      rows: batch.items.map((i) => ({
        ...i, company_id: i.matched_company_id, matched: i.match_status === 'matched',
        amount: i.signed_amount,
      })),
      total: batch.net_signed,
    });
  }
  res.json(serialize({ batches }));
}));

for (const action of ['approve', 'reject']) {
  router.post(`/distribution/company-ledger/opening/:id/${action}`, approveOpening, wrap(async (req, res) => {
    await requireMode();
    const out = await cl.withTx((conn) => cl.decideOpeningBatch(
      conn, idParam(req), action, req.body || {}, req.user));
    res.json(serialize(out));
  }));
}

// GET /company-ledger/:companyId — ledger (numeric id only, so the
// named routes above always win).
router.get('/distribution/company-ledger/:companyId(\\d+)', view, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await cl.companyLedger(pool, idParam(req, 'companyId'), {
    from: dateParam(req, 'from'), to: dateParam(req, 'to'),
  })));
}));

module.exports = router;
