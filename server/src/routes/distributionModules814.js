// Missing-features Modules 8-14 API: Urdu Reports, Company Excel
// Formats, Warranty Splitting, Cheque Register, Samples Register,
// Shift Sales, Invoice Book Serials. Distribution add-on + mode
// gated like Modules 1-7 (prefixes added to the add-on guard list);
// retail counter is never blocked except by an explicit owner-set
// Enforce/Required setting inside the sale path.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const m2 = require('../services/distributionModule2');
const svc = require('../services/distributionModules814');

const router = express.Router();
router.use('/distribution', authMiddleware);
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await svc.ensureModules814Schema(); } catch (_) { /* migrator backstop */ }
  next();
});

function handleError(e, res, next) {
  if (e && e.status && e.body) return res.status(e.status).json(e.body);
  if (e && e.status === 422) return validationError(res, { error: [e.message] });
  return next(e);
}
const wrap = (fn) => async (req, res, next) => {
  try {
    await m2.requireDistributionMode();
    await fn(req, res, next);
  } catch (e) { handleError(e, res, next); }
};
const json = (res, data, status = 200) => res.status(status).json(serialize(data));
const body = (req) => req.body || {};

// ---- Module 8: Urdu Reports ----
const urduView = requirePerm('printing.urdu_reports', 'printing.urdu_reports.view',
  'distribution.reports.view');
router.get('/distribution/urdu-reports/catalog', urduView, wrap(async (req, res) => {
  const s = svc.modules814Settings(await svc.settingsRow(pool));
  json(res, { reports: svc.URDU_REPORTS, papers: svc.PAPER,
    paper_default: s.urdu_reports_paper_default, digits: 'english' });
}));
router.get('/distribution/urdu-reports', urduView, wrap(async (req, res) => {
  json(res, await svc.urduReportData(pool, {
    report: req.query.report || 'sales',
    from: req.query.from, to: req.query.to,
  }));
}));
router.get('/distribution/urdu-reports/print', urduView, wrap(async (req, res) => {
  const data = await svc.urduReportData(pool, {
    report: req.query.report || 'sales',
    from: req.query.from, to: req.query.to,
  });
  const raw = await svc.settingsRow(pool);
  const s = svc.modules814Settings(raw);
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(svc.urduReportHtml(data, {
    paper: req.query.paper || s.urdu_reports_paper_default,
    print: req.query.preview !== '1', setting: raw,
  }));
}));

// ---- Module 9: Company Excel Formats ----
const excelView = requirePerm('distribution.excel_formats',
  'distribution.excel_formats.view', 'distribution.reports.view');
const excelManage = requirePerm('distribution.excel_formats',
  'distribution.excel_formats.manage');
router.get('/distribution/excel-formats/columns', excelView, wrap(async (req, res) => {
  json(res, { columns: svc.EXCEL_COLUMNS, auto_send: false });
}));
router.get('/distribution/excel-formats/reminders', excelView, wrap(async (req, res) => {
  json(res, await svc.excelReminders(pool));
}));
router.get('/distribution/excel-formats', excelView, wrap(async (req, res) => {
  json(res, { formats: await svc.listExcelFormats(pool,
    req.query.company_id ? Number(req.query.company_id) : null) });
}));
router.post('/distribution/excel-formats', excelManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.saveExcelFormat(conn, body(req), req.user)), 201);
}));
router.post('/distribution/excel-formats/validate', excelView, wrap(async (req, res) => {
  const { columns, errors } = svc.validateExcelColumns(body(req).columns);
  const data = body(req).company_id
    ? await svc.companyExcelData(pool, {
      companyId: body(req).company_id, month: body(req).month })
    : null;
  json(res, { ok: errors.length === 0 && !(data?.errors.length),
    columns, errors: [...errors, ...(data?.errors || [])],
    totals: data?.totals || null, rows: data?.rows.length ?? null });
}));
router.get('/distribution/excel-formats/preview', excelView, wrap(async (req, res) => {
  json(res, await svc.companyExcelData(pool, {
    companyId: req.query.company_id, month: req.query.month }));
}));
router.get('/distribution/excel-formats/download', excelView, wrap(async (req, res) => {
  let columns = null; let formatRow = null;
  if (req.query.format_id) {
    const all = await svc.listExcelFormats(pool);
    formatRow = all.find((f) => Number(f.id) === Number(req.query.format_id));
    if (!formatRow) {
      return res.status(422).json({ message: 'That format was not found.' });
    }
    columns = formatRow.columns;
  } else {
    const parsed = svc.validateExcelColumns(
      String(req.query.columns || '').split(',').filter(Boolean));
    if (parsed.errors.length) {
      return res.status(422).json({ message: parsed.errors.join(' ') });
    }
    columns = parsed.columns.length ? parsed.columns
      : svc.EXCEL_COLUMNS.map((c) => ({ key: c.key, heading: c.label, format: c.format }));
  }
  const companyId = req.query.company_id || formatRow?.company_id;
  const data = await svc.companyExcelData(pool,
    { companyId, month: req.query.month });
  const format = String(req.query.format || 'xlsx').toLowerCase();
  const file = svc.excelFormatFile(data, columns, format === 'csv' ? 'csv' : 'xlsx');
  if (formatRow) {
    await pool.query(
      `UPDATE company_excel_formats SET last_downloaded_at = CURRENT_TIMESTAMP,
         last_downloaded_month = ? WHERE id = ?`,
      [data.month, formatRow.id]).catch(() => {});
  }
  const safe = `${data.company.name}-${data.month}`.replace(/[^\w-]+/g, '-');
  if (format === 'csv') {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${safe}.csv"`);
    return res.send(file);
  }
  res.set('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${safe}.xlsx"`);
  return res.send(file);
}));

// ---- Module 10: Warranty Splitting ----
const warrantyView = requirePerm('sales.warranty', 'sales.warranty.view');
const warrantyManage = requirePerm('sales.warranty', 'sales.warranty.manage');
router.get('/distribution/warranty/groups', warrantyView, wrap(async (req, res) => {
  json(res, { groups: await svc.listWarrantyGroups(pool) });
}));
router.post('/distribution/warranty/groups', warrantyManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.saveWarrantyGroup(conn, body(req), req.user)), 201);
}));
router.post('/distribution/warranty/assign-product', warrantyManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.assignProductWarranty(conn, body(req), req.user)));
}));
router.get('/distribution/warranty/invoice/:id', warrantyView, wrap(async (req, res) => {
  json(res, await svc.warrantySplitForInvoice(pool, req.params.id));
}));
router.get('/distribution/warranty/invoice/:id/print', warrantyView, wrap(async (req, res) => {
  const split = await svc.warrantySplitForInvoice(pool, req.params.id);
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(svc.warrantyPrintHtml(split, {
    paper: req.query.paper || 'a4', print: req.query.preview !== '1',
    setting: await svc.settingsRow(pool),
  }));
}));
router.post('/distribution/warranty/serial', warrantyManage, wrap(async (req, res) => {
  const itemId = Number(body(req).sale_invoice_item_id);
  if (!itemId) return res.status(422).json({ message: 'Choose an invoice line.' });
  await pool.query('UPDATE sale_invoice_items SET warranty_serial = ? WHERE id = ?',
    [String(body(req).warranty_serial || '').trim() || null, itemId]);
  json(res, { ok: true, sale_invoice_item_id: itemId,
    warranty_serial: body(req).warranty_serial || null });
}));

// ---- Module 11: Cheque Register ----
const chequeView = requirePerm('money.cheques', 'money.cheques.view');
const chequeManage = requirePerm('money.cheques', 'money.cheques.manage');
router.get('/distribution/cheques', chequeView, wrap(async (req, res) => {
  json(res, await svc.listCheques(pool, {
    status: req.query.status, direction: req.query.direction,
    from: req.query.from, to: req.query.to,
  }));
}));
router.post('/distribution/cheques', chequeManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.createCheque(conn, body(req), req.user)), 201);
}));
for (const action of ['deposit', 'clear', 'bounce']) {
  router.post(`/distribution/cheques/:id/${action}`, chequeManage, wrap(async (req, res) => {
    json(res, await svc.withTx((conn) =>
      svc.transitionCheque(conn, Number(req.params.id), action, body(req), req.user)));
  }));
}
router.get('/distribution/cheques/deposit-slip', chequeView, wrap(async (req, res) => {
  const { cheques } = await svc.listCheques(pool, { status: 'deposited' });
  const list = req.query.account_id
    ? cheques.filter((c) => Number(c.deposit_account_id) === Number(req.query.account_id))
    : cheques;
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(svc.depositSlipHtml(list, list[0]?.deposit_account_name || '',
    req.query.preview !== '1', await svc.settingsRow(pool)));
}));

// ---- Module 12: Samples Register ----
const sampleView = requirePerm('distribution.samples', 'distribution.samples.view',
  'distribution.medrep.view');
const sampleManage = requirePerm('distribution.samples', 'distribution.samples.manage');
router.get('/distribution/samples', sampleView, wrap(async (req, res) => {
  json(res, await svc.samplesOverview(pool,
    { from: req.query.from, to: req.query.to }));
}));
router.post('/distribution/samples/receive', sampleManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.receiveSample(conn, body(req), req.user)), 201);
}));
router.post('/distribution/samples/issue', sampleManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.issueSample(conn, body(req), req.user)), 201);
}));
router.post('/distribution/samples/issue-visit', sampleManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) =>
    svc.issueVisitSamples(conn, body(req).visit_id, req.user)));
}));
router.post('/distribution/samples/mark-product', sampleManage, wrap(async (req, res) => {
  const pid = Number(body(req).product_id);
  if (!pid) return res.status(422).json({ message: 'Choose a product.' });
  await pool.query('UPDATE products SET is_sample_only = ? WHERE id = ?',
    [body(req).is_sample_only === false ? 0 : 1, pid]);
  json(res, { ok: true, product_id: pid,
    is_sample_only: body(req).is_sample_only !== false });
}));

// ---- Module 13: Shift Sales ----
const shiftView = requirePerm('money.shifts', 'money.shifts.view');
const shiftManage = requirePerm('money.shifts', 'money.shifts.manage');
const shiftApprove = requirePerm('money.shifts', 'money.shifts.approve');
router.get('/distribution/shifts', shiftView, wrap(async (req, res) => {
  json(res, await svc.listShifts(pool, {
    from: req.query.from, to: req.query.to,
    userId: req.query.user_id ? Number(req.query.user_id) : null,
  }));
}));
router.post('/distribution/shifts/open', shiftManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.openShift(conn, body(req), req.user)), 201);
}));
router.post('/distribution/shifts/:id/close', shiftManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) =>
    svc.closeShift(conn, Number(req.params.id), body(req), req.user)));
}));
router.post('/distribution/shifts/:id/approve', shiftApprove, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) =>
    svc.approveShift(conn, Number(req.params.id), body(req), req.user)));
}));
router.get('/distribution/shifts/:id/z-report', shiftView, wrap(async (req, res) => {
  const { shifts } = await svc.listShifts(pool);
  const shift = shifts.find((s) => Number(s.id) === Number(req.params.id));
  if (!shift) return res.status(404).json({ message: 'That shift was not found.' });
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(svc.shiftZReportHtml(shift, req.query.preview !== '1',
    await svc.settingsRow(pool)));
}));

// ---- Module 14: Invoice Book Serials ----
const bookView = requirePerm('sales.invoice_books', 'sales.invoice_books.view');
const bookManage = requirePerm('sales.invoice_books', 'sales.invoice_books.manage');
router.get('/distribution/invoice-books', bookView, wrap(async (req, res) => {
  json(res, await svc.listInvoiceBooks(pool));
}));
router.post('/distribution/invoice-books', bookManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.createInvoiceBook(conn, body(req), req.user)), 201);
}));
router.get('/distribution/invoice-books/audit', bookView, wrap(async (req, res) => {
  json(res, await svc.serialAudit(pool,
    req.query.book_id ? Number(req.query.book_id) : null));
}));
router.post('/distribution/invoice-books/use-serial', bookManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.useSerial(conn, body(req), req.user)));
}));
router.post('/distribution/invoice-books/cancel-serial', bookManage, wrap(async (req, res) => {
  json(res, await svc.withTx((conn) => svc.cancelSerial(conn, body(req), req.user)));
}));

// ---- Opening / migration (preview-first) ----
const openingManage = requirePerm('money.cheques.manage',
  'distribution.samples.manage', 'sales.invoice_books.manage',
  'money.cheques', 'distribution.samples', 'sales.invoice_books');
router.post('/distribution/opening/:kind/preview', openingManage, wrap(async (req, res) => {
  json(res, await svc.openingPreview(pool, req.params.kind, body(req).rows));
}));
router.post('/distribution/opening/:kind/apply', openingManage, wrap(async (req, res) => {
  if (body(req).confirm !== true) {
    return res.status(422).json({
      message: 'Preview first, then confirm to apply opening rows.' });
  }
  json(res, await svc.withTx((conn) =>
    svc.openingApply(conn, req.params.kind, body(req).rows, req.user)), 201);
}));

module.exports = router;
