// Distribution Module 2 API (2026-12-27): Company Claims, Recovery,
// Group-by Reports, Day/Cash Book, Dead Stock, dashboard widgets.
// Mounted at /api (paths /distribution/claims|recovery|reports|books|
// dead-stock|widgets). Claims/Recovery/Group reports need the
// Distribution add-on + a distribution mode; Day/Cash Book and Dead
// Stock work in Retail too (Malik decision).
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool } = require('../db');
const { serialize, validationError, todayStr } = require('../helpers');
const { authMiddleware, requirePerm, can } = require('../auth');
const dist = require('../services/distribution');
const m2 = require('../services/distributionModule2');
const { storageRoot, resolveStorageFile } = require('./storageFiles');

const router = express.Router();
router.use('/distribution', authMiddleware);
// Module 5: non-buyer API blocked; expired = read-only (collect/export allowed).
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await m2.ensureModule2Schema(); } catch (_) { /* migrator backstop */ }
  next();
});

const claimsView = requirePerm('claims.view', 'claims.create', 'claims.approve', 'claims.settle', 'distribution.view');
const claimsCreate = requirePerm('claims.create', 'distribution.manage');
const claimsApprove = requirePerm('claims.approve');
const claimsSettle = requirePerm('claims.settle');
const recoveryView = requirePerm('recovery.view', 'recovery.collect', 'distribution.view');
const recoveryCollect = requirePerm('recovery.collect');
const reportsView = requirePerm('distribution.reports.view', 'distribution.reports.export', 'distribution.view');
const reportsExport = requirePerm('distribution.reports.export');
const booksView = requirePerm('books.view', 'books.close', 'account.view');
const booksClose = requirePerm('books.close');
const deadView = requirePerm('dead-stock.view', 'dead-stock.action', 'product.view');
const deadAction = requirePerm('dead-stock.action');

function handleError(e, res, next) {
  if (e && e.status && e.body) return res.status(e.status).json(e.body);
  if (e && e.status === 422) return validationError(res, { error: [e.message] });
  return next(e);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { handleError(e, res, next); }
};
async function requireMode() { await m2.requireDistributionMode(); }

// ---- Widgets (both modes; distribution widgets hide in Retail) ----
router.get('/distribution/widgets', wrap(async (req, res) => {
  res.json(serialize(await m2.dashboardWidgets(pool)));
}));

// ================= CLAIMS =================
router.get('/distribution/claims', claimsView, wrap(async (req, res) => {
  await requireMode();
  const where = [];
  const params = [];
  if (req.query.status) { where.push('c.status = ?'); params.push(String(req.query.status)); }
  if (req.query.company_id) { where.push('c.company_id = ?'); params.push(Number(req.query.company_id)); }
  if (req.query.claim_type) { where.push('c.claim_type = ?'); params.push(String(req.query.claim_type)); }
  const q = String(req.query.q || req.query.search || '').trim();
  if (q) {
    where.push('(c.claim_number LIKE ? OR co.name LIKE ? OR c.company_reference LIKE ?)');
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const [rows] = await pool.query(
    `SELECT c.*, co.name AS company_name, sup.name AS supplier_name
       FROM distribution_claims c
       JOIN distribution_companies co ON co.id = c.company_id
       LEFT JOIN suppliers sup ON sup.id = c.supplier_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY c.claim_date DESC, c.id DESC LIMIT 1000`, params);
  const summary = await m2.claimsSummary(pool);
  const settings = await m2.loadModule2Settings(pool);
  res.json(serialize({
    claims: rows.map((r) => m2.serializeClaim(r)),
    summary, settings,
  }));
}));

router.get('/distribution/claims/summary', claimsView, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await m2.claimsSummary(pool)));
}));

router.get('/distribution/claims/expiry-candidates', claimsView, wrap(async (req, res) => {
  await requireMode();
  const windowDays = req.query.window_days === undefined ? null : Number(req.query.window_days);
  res.json(serialize(await m2.expiryClaimCandidates(pool, { windowDays })));
}));

router.post('/distribution/claims/expiry-generate', claimsCreate, wrap(async (req, res) => {
  await requireMode();
  const claims = await m2.withTx((conn) => m2.generateExpiryClaims(conn, req.body || {}, req.user));
  res.status(201).json(serialize({ claims }));
}));

router.post('/distribution/claims', claimsCreate, wrap(async (req, res) => {
  await requireMode();
  const claim = await m2.withTx((conn) => m2.createClaim(conn, req.body || {}, req.user));
  res.status(201).json(serialize(claim));
}));

router.get('/distribution/claims/:id', claimsView, wrap(async (req, res) => {
  await requireMode();
  const claim = await m2.claimDetail(pool, Number(req.params.id));
  if (!claim) return res.status(404).json({ message: 'Claim not found' });
  return res.json(serialize(claim));
}));

router.put('/distribution/claims/:id', claimsCreate, wrap(async (req, res) => {
  await requireMode();
  const claim = await m2.withTx((conn) => m2.updateClaim(conn, Number(req.params.id), req.body || {}, req.user));
  res.json(serialize(claim));
}));

for (const action of ['send', 'internal-approve']) {
  router.post(`/distribution/claims/:id/${action}`, claimsCreate, wrap(async (req, res) => {
    await requireMode();
    const claim = await m2.withTx((conn) => m2.transitionClaim(
      conn, Number(req.params.id), action, req.body || {}, req.user,
      can(req.user, 'claims.approve')));
    res.json(serialize(claim));
  }));
}
for (const action of ['approve', 'reject']) {
  router.post(`/distribution/claims/:id/${action}`, claimsApprove, wrap(async (req, res) => {
    await requireMode();
    const claim = await m2.withTx((conn) => m2.transitionClaim(
      conn, Number(req.params.id), action, req.body || {}, req.user, true));
    res.json(serialize(claim));
  }));
}

router.post('/distribution/claims/:id/settle', claimsSettle, wrap(async (req, res) => {
  await requireMode();
  const claim = await m2.withTx((conn) => m2.settleClaim(conn, Number(req.params.id), req.body || {}, req.user));
  res.status(201).json(serialize({ claim, settlement: claim.settlement || null }));
}));

router.post('/distribution/claims/settlements/:settlementId/apply', claimsSettle, wrap(async (req, res) => {
  await requireMode();
  const claim = await m2.withTx((conn) => m2.applyHeldSettlement(
    conn, Number(req.params.settlementId), req.body || {}, req.user));
  res.json(serialize({
    claim,
    settlement: claim.settlements.find((x) => x.id === Number(req.params.settlementId)) || null,
  }));
}));

router.post('/distribution/claims/settlements/:settlementId/cancel', claimsSettle, wrap(async (req, res) => {
  await requireMode();
  const claim = await m2.withTx((conn) => m2.cancelSettlement(
    conn, Number(req.params.settlementId), req.body || {}, req.user));
  res.json(serialize({
    claim,
    settlement: claim.settlements.find((x) => x.id === Number(req.params.settlementId)) || null,
  }));
}));

// ---- Claim documents: direct upload + Phone Upload other-doc linking ----
function claimDocumentsDir() {
  return path.join(storageRoot(), 'claim-documents');
}
router.post('/distribution/claims/:id/documents', claimsCreate, wrap(async (req, res) => {
  await requireMode();
  const claimId = Number(req.params.id);
  const claim = await m2.claimRow(pool, claimId);
  if (!claim) return res.status(404).json({ message: 'Claim not found' });
  const files = Array.isArray(req.files) ? req.files : [];
  const cleanup = () => { for (const f of files) { try { fs.unlinkSync(f.path); } catch (_) {} } };
  try {
    // Phone Upload inbox linking (Other Document / any section).
    const inboxId = req.body?.phone_upload_inbox_id
      ? Number(req.body.phone_upload_inbox_id) : null;
    if (inboxId) {
      const [inbox] = await pool.query(
        'SELECT * FROM phone_upload_inbox WHERE id = ? LIMIT 1', [inboxId]);
      if (!inbox.length) return validationError(res, { phone_upload_inbox_id: ['That Upload Inbox item does not exist.'] });
      const [linked] = await pool.query(
        'SELECT id FROM distribution_claim_documents WHERE claim_id = ? AND phone_upload_inbox_id = ? LIMIT 1',
        [claimId, inboxId]);
      if (linked.length) return validationError(res, { phone_upload_inbox_id: ['That document is already attached to this claim.'] });
      const [inboxFiles] = await pool.query(
        'SELECT * FROM phone_upload_files WHERE inbox_id = ? ORDER BY page_no', [inboxId]);
      const first = inboxFiles[0] || {};
      const [ins] = await pool.query(
        `INSERT INTO distribution_claim_documents
           (claim_id, phone_upload_inbox_id, source, original_name, stored_path,
            mime_type, size_bytes, uploaded_by)
         VALUES (?, ?, 'phone_upload', ?, ?, ?, ?, ?)`,
        [claimId, inboxId,
          String(first.original_name || inbox[0].target_label || `Phone document #${inboxId}`).slice(0, 255),
          first.stored_path || null, first.mime_type || null,
          Number(first.size_bytes || 0), req.user.id]);
      await m2.recordClaimEvent(pool, claimId, 'document_attached', {
        note: `Phone Upload document #${inboxId} attached.`, userId: req.user.id,
      });
      cleanup();
      const detail = await m2.claimDetail(pool, claimId);
      const document = detail.documents.find((d) => d.id === Number(ins.insertId)) || null;
      return res.status(201).json(serialize({ ...document, document, claim: detail }));
    }
    const file = files.find((f) => f.fieldname === 'file') || files[0];
    if (!file) return validationError(res, { file: ['Choose a JPG, PNG or PDF file, or pick a Phone Upload document.'] });
    let buffer = null;
    try { buffer = fs.readFileSync(file.path); } catch (_) { buffer = null; }
    cleanup();
    // Same validation as customer licence documents (type/size/magic).
    const verdict = dist.validateDocumentUpload({
      slot: 'licence', originalName: file.originalname,
      size: buffer ? buffer.length : 0,
      head: buffer ? buffer.subarray(0, 8) : null,
    });
    if (!verdict.ok) return validationError(res, { file: [verdict.message] });
    fs.mkdirSync(claimDocumentsDir(), { recursive: true });
    const storedName = `${claimId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${verdict.ext}`;
    fs.writeFileSync(path.join(claimDocumentsDir(), storedName), buffer);
    const [ins] = await pool.query(
      `INSERT INTO distribution_claim_documents
         (claim_id, source, original_name, stored_path, mime_type, size_bytes, uploaded_by)
       VALUES (?, 'upload', ?, ?, ?, ?, ?)`,
      [claimId, String(file.originalname).slice(0, 255),
        `claim-documents/${storedName}`, verdict.mime, buffer.length, req.user.id]);
    await m2.recordClaimEvent(pool, claimId, 'document_attached', {
      note: `Document attached: ${file.originalname}`, userId: req.user.id,
    });
    const detail = await m2.claimDetail(pool, claimId);
    const document = detail.documents.find((d) => d.id === Number(ins.insertId)) || null;
    return res.status(201).json(serialize({ ...document, document, claim: detail }));
  } catch (e) {
    cleanup();
    throw e;
  }
}));

router.get('/distribution/claims/:id/documents/:docId/download', claimsView, wrap(async (req, res) => {
  await requireMode();
  const [rows] = await pool.query(
    'SELECT * FROM distribution_claim_documents WHERE id = ? AND claim_id = ? LIMIT 1',
    [Number(req.params.docId), Number(req.params.id)]);
  if (!rows.length) return res.status(404).json({ message: 'Document not found' });
  let storedPath = rows[0].stored_path;
  if (!storedPath && rows[0].phone_upload_inbox_id) {
    const [files] = await pool.query(
      'SELECT stored_path FROM phone_upload_files WHERE inbox_id = ? ORDER BY page_no LIMIT 1',
      [rows[0].phone_upload_inbox_id]);
    storedPath = files[0]?.stored_path || null;
  }
  const resolved = storedPath ? resolveStorageFile(storageRoot(), storedPath) : null;
  if (!resolved) return res.status(404).json({ message: 'Document file is missing on this computer.' });
  res.set('Content-Type', rows[0].mime_type || 'application/octet-stream');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Disposition',
    `attachment; filename="${String(rows[0].original_name).replace(/["\r\n]/g, '_')}"`);
  return res.sendFile(resolved.full);
}));

router.delete('/distribution/claims/:id/documents/:docId', claimsCreate, wrap(async (req, res) => {
  await requireMode();
  const [rows] = await pool.query(
    'SELECT * FROM distribution_claim_documents WHERE id = ? AND claim_id = ? LIMIT 1',
    [Number(req.params.docId), Number(req.params.id)]);
  if (!rows.length) return res.status(404).json({ message: 'Document not found' });
  await pool.query('DELETE FROM distribution_claim_documents WHERE id = ?', [rows[0].id]);
  // Only direct uploads own their file; phone-upload files stay in the inbox archive.
  if (rows[0].source === 'upload' && rows[0].stored_path) {
    const resolved = resolveStorageFile(storageRoot(), rows[0].stored_path);
    if (resolved) { try { fs.unlinkSync(resolved.full); } catch (_) {} }
  }
  return res.json({ deleted: true });
}));

// Phone Upload inbox items available to attach to a claim.
router.get('/distribution/claims-documents/inbox', claimsView, wrap(async (req, res) => {
  await requireMode();
  const [rows] = await pool.query(
    `SELECT i.id, i.section, i.status, i.target_label, i.created_at,
            i.file_count, c.name AS customer_name, s.name AS supplier_name
       FROM phone_upload_inbox i
       LEFT JOIN customers c ON c.id = i.customer_id
       LEFT JOIN suppliers s ON s.id = i.supplier_id
      WHERE i.status IN ('waiting', 'approved')
      ORDER BY i.id DESC LIMIT 200`).catch(() => [[]]);
  res.json(serialize(rows));
}));

// ================= RECOVERY =================
router.get('/distribution/recovery', recoveryView, wrap(async (req, res) => {
  await requireMode();
  const sheet = await m2.recoverySheet(pool, {
    asOf: req.query.as_of || todayStr(),
    townId: req.query.town_id ? Number(req.query.town_id) : null,
    zoneId: req.query.zone_id ? Number(req.query.zone_id) : null,
    blockId: req.query.block_id ? Number(req.query.block_id) : null,
    salesmanId: req.query.salesman_id ? Number(req.query.salesman_id) : null,
    search: req.query.q || req.query.search || '',
  });
  res.json(serialize(sheet));
}));

router.get('/distribution/recovery/daywise', recoveryView, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await m2.recoveryDaywise(pool, {
    from: req.query.from, to: req.query.to,
  })));
}));

router.get('/distribution/recovery/customer/:customerId/bills', recoveryView, wrap(async (req, res) => {
  await requireMode();
  const customerId = Number(req.params.customerId);
  const [customers] = await pool.query(
    `SELECT c.*, t.name AS town_name, s.name AS salesman_name FROM customers c
       LEFT JOIN distribution_towns t ON t.id = c.town_id
       LEFT JOIN distribution_salesmen s ON s.id = c.distribution_salesman_id
      WHERE c.id = ? LIMIT 1`, [customerId]);
  if (!customers.length) return res.status(404).json({ message: 'Customer not found' });
  const { bills, unapplied_credit } = await m2.customerOpenBills(pool, customerId);
  const settings = await m2.loadModule2Settings(pool);
  return res.json(serialize({
    customer: {
      id: customerId, name: customers[0].name,
      town_name: customers[0].town_name || 'Not Set',
      salesman_name: customers[0].salesman_name || 'Not Set',
      credit_limit: customers[0].credit_limit,
      credit_days: customers[0].credit_days,
    },
    bills, unapplied_credit,
    allocation_default: settings.collection_allocation_default,
  }));
}));

router.post('/distribution/recovery/collect', recoveryCollect, wrap(async (req, res) => {
  await requireMode();
  const out = await m2.withTx((conn) => m2.collectPayment(conn, req.body || {}, req.user));
  res.status(201).json(serialize(out));
}));

router.get('/distribution/recovery/print', recoveryView, wrap(async (req, res) => {
  await requireMode();
  const settings = await m2.loadModule2Settings(pool);
  const format = req.query.format === 'thermal' || req.query.format === 'a4'
    ? req.query.format : settings.recovery_print_default;
  const urdu = req.query.urdu !== undefined
    ? ['1', 'true', 'yes'].includes(String(req.query.urdu).toLowerCase())
    : settings.recovery_urdu_headings;
  const sheet = await m2.recoverySheet(pool, {
    asOf: req.query.as_of || todayStr(),
    townId: req.query.town_id ? Number(req.query.town_id) : null,
    zoneId: req.query.zone_id ? Number(req.query.zone_id) : null,
    blockId: req.query.block_id ? Number(req.query.block_id) : null,
    salesmanId: req.query.salesman_id ? Number(req.query.salesman_id) : null,
  });
  const [settingsRows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1')
    .catch(() => [[]]);
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(m2.recoveryPrintHtml(sheet, {
    format, urdu,
    shopName: settingsRows[0]?.store_name || 'Karobar',
    date: req.query.as_of || todayStr(),
  }));
}));

// ================= GROUP-BY REPORTS =================
router.get('/distribution/reports/group', reportsView, wrap(async (req, res) => {
  await requireMode();
  const report = await m2.groupReport(pool, {
    reportType: req.query.report_type || req.query.report || 'sales',
    groupBy: req.query.group_by || 'town',
    from: req.query.from, to: req.query.to,
    compare: req.query.compare, search: req.query.q || '',
  });
  res.json(serialize(report));
}));

router.get('/distribution/reports/group/drilldown', reportsView, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await m2.groupReportDrilldown(pool, {
    reportType: req.query.report_type || req.query.report || 'sales',
    groupBy: req.query.group_by || 'town',
    groupKey: req.query.group_key || '',
    from: req.query.from, to: req.query.to,
  })));
}));

router.get('/distribution/reports/group/export', reportsExport, wrap(async (req, res) => {
  await requireMode();
  const report = await m2.groupReport(pool, {
    reportType: req.query.report_type || req.query.report || 'sales',
    groupBy: req.query.group_by || 'town',
    from: req.query.from, to: req.query.to,
    compare: req.query.compare,
  });
  const format = String(req.query.format || 'csv').toLowerCase();
  if (format === 'pdf' || format === 'print') {
    const { buildReportPdfBuffer } = require('../services/pdfGenerator');
    const cols = Object.keys(report.rows[0] || { group_label: '' })
      .filter((k) => !['group_key', 'compare_only', 'partial', 'estimated_items'].includes(k));
    const buf = await buildReportPdfBuffer({
      title: `${report.report_type} by ${report.group_by}`,
      meta: [`From: ${report.from}`, `To: ${report.to}`, report.definition],
      tables: [{
        title: 'Groups',
        headers: cols,
        rows: report.rows.map((r) => cols.map((c) => r[c] ?? '')),
        footer: [cols.map((c) => (c === 'group_label' ? 'TOTAL' : (report.totals[c] ?? '')))],
      }],
    });
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', 'inline; filename="group-report.pdf"');
    return res.send(buf);
  }
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition',
    `attachment; filename="${report.report_type}-by-${report.group_by}.csv"`);
  return res.send(m2.groupReportCsv(report));
}));

router.get('/distribution/reports/saved', reportsView, wrap(async (req, res) => {
  await requireMode();
  const [rows] = await pool.query(
    `SELECT * FROM distribution_saved_reports
      WHERE user_id IS NULL OR user_id = ? ORDER BY name`, [req.user.id]);
  const defaults = m2.DEFAULT_SAVED_REPORTS.map((d, i) => ({
    id: `default-${i + 1}`, is_default: true, compare_mode: 'previous_month',
    report: d.report_type, compare: 'previous_month', ...d,
  }));
  const saved = rows.map((r) => ({
    ...r, id: Number(r.id), is_default: false,
    report: r.report_type, compare: r.compare_mode,
    filters: r.filters ? JSON.parse(r.filters) : null,
  }));
  res.json(serialize({ defaults, saved, reports: [...defaults, ...saved] }));
}));

router.post('/distribution/reports/saved', reportsView, wrap(async (req, res) => {
  await requireMode();
  const body = req.body || {};
  const name = String(body.name || '').trim();
  if (!name) return validationError(res, { name: ['Give the saved report a name.'] });
  body.report_type = body.report_type || body.report;
  if (!m2.REPORT_TYPES.includes(body.report_type)) {
    return validationError(res, { report_type: ['Report must be Sales, Purchase, Stock, Profit or Aging.'] });
  }
  if (!m2.GROUP_BYS.includes(body.group_by)) {
    return validationError(res, { group_by: ['Group by is invalid.'] });
  }
  const compareMode = m2.COMPARE_MODES.includes(body.compare_mode || body.compare)
    ? (body.compare_mode || body.compare) : 'previous_month';
  const [ins] = await pool.query(
    `INSERT INTO distribution_saved_reports
       (user_id, name, report_type, group_by, compare_mode, filters)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [req.user.id, name.slice(0, 255), body.report_type, body.group_by,
      compareMode, body.filters ? JSON.stringify(body.filters) : null]);
  return res.status(201).json(serialize({
    id: Number(ins.insertId), name, report_type: body.report_type,
    group_by: body.group_by, compare_mode: compareMode,
  }));
}));

router.delete('/distribution/reports/saved/:id', reportsView, wrap(async (req, res) => {
  await requireMode();
  const [rows] = await pool.query(
    'SELECT * FROM distribution_saved_reports WHERE id = ? LIMIT 1', [Number(req.params.id)]);
  if (!rows.length) return res.status(404).json({ message: 'Saved report not found' });
  if (rows[0].user_id && Number(rows[0].user_id) !== Number(req.user.id)
    && !can(req.user, 'distribution.manage')) {
    return res.status(403).json({ message: 'This saved report belongs to another user.' });
  }
  await pool.query('DELETE FROM distribution_saved_reports WHERE id = ?', [rows[0].id]);
  return res.json({ deleted: true });
}));

// ================= DAY / CASH BOOK (both modes) =================
router.get('/distribution/books/day', booksView, wrap(async (req, res) => {
  res.json(serialize(await m2.dayBook(pool, {
    date: req.query.date || todayStr(),
    type: req.query.type || null,
  })));
}));

router.get('/distribution/books/cash', booksView, wrap(async (req, res) => {
  res.json(serialize(await m2.cashBook(pool, {
    date: req.query.date || todayStr(),
    accountId: req.query.account_id ? Number(req.query.account_id) : null,
  })));
}));

router.post('/distribution/books/close', booksClose, wrap(async (req, res) => {
  const out = await m2.withTx((conn) => m2.closeDay(conn, req.body || {}, req.user));
  res.status(201).json(serialize(out));
}));

// ================= DEAD STOCK (both modes) =================
router.get('/distribution/dead-stock', deadView, wrap(async (req, res) => {
  res.json(serialize(await m2.deadStock(pool, {
    days: req.query.days === undefined ? null : Number(req.query.days),
    search: req.query.q || '',
  })));
}));

router.post('/distribution/dead-stock/action', deadAction, wrap(async (req, res) => {
  // Creating a claim from dead stock still needs the distribution mode;
  // scheme/return/export drafts work in Retail too.
  if ((req.body || {}).action === 'create_claim') await requireMode();
  const out = await m2.withTx((conn) => m2.deadStockAction(conn, req.body || {}, req.user));
  if (out.csv) {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="dead-stock.csv"');
    return res.send(out.csv);
  }
  return res.status(201).json(serialize(out));
}));

module.exports = router;
