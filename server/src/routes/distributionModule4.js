// Distribution Module 4 API (2026-12-27): Period Close/Lock +
// Principal Excel Pack + Urdu print data. Mounted at /api.
// Period Close + Urdu Printing are both-modes (Retail benefits);
// Excel Pack is Distribution/Both only. Lock enforcement itself is
// the periodLockGuard middleware (services/periodLock.js).
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const periodLock = require('../services/periodLock');
const m4 = require('../services/distributionModule4');

const router = express.Router();
router.use(authMiddleware);
// Module 5: non-buyer API blocked; expired = read-only (collect/export allowed).
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await periodLock.ensureModule4Schema(); } catch (_) { /* migrator backstop */ }
  next();
});

const periodView = requirePerm('period.view', 'period.close', 'period.unlock',
  'books.view', 'distribution.view');
const periodClose = requirePerm('period.close');
const periodUnlock = requirePerm('period.unlock');
const excelView = requirePerm('excel_pack.view', 'excel_pack.generate',
  'distribution.reports.view', 'distribution.view');
const excelGenerate = requirePerm('excel_pack.generate', 'distribution.reports.export');
const excelShare = requirePerm('excel_pack.share', 'excel_pack.generate');
const urduView = requirePerm('urdu_print.view', 'sale-invoice.view', 'period.view');

function handleError(e, res, next) {
  if (e && e.status && e.body) return res.status(e.status).json(e.body);
  if (e && e.status === 422) return validationError(res, { error: [e.message] });
  return next(e);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { handleError(e, res, next); }
};
const periodParam = (req) => String(req.params.period || req.query.period
  || req.body?.period || todayStr().slice(0, 7));

// ================= PERIOD CLOSE / LOCK (both modes) =================
router.get('/distribution/periods', periodView, wrap(async (req, res) => {
  res.json(serialize(await m4.listPeriods(pool, {
    year: req.query.year ? Number(req.query.year) : null,
  })));
}));

router.get('/distribution/periods/reminders', periodView, wrap(async (req, res) => {
  res.json(serialize(await m4.periodReminders(pool)));
}));

router.get('/distribution/periods/events', periodView, wrap(async (req, res) => {
  res.json(serialize({
    events: await m4.periodEvents(pool, req.query.period || null, {
      limit: req.query.limit,
    }),
  }));
}));

router.get('/distribution/periods/:period/checklist', periodView, wrap(async (req, res) => {
  res.json(serialize(await m4.periodChecklist(pool, periodParam(req))));
}));

router.get('/distribution/periods/:period/opening-balances', periodView, wrap(async (req, res) => {
  res.json(serialize(await m4.openingBalances(pool, periodParam(req))));
}));

router.post('/distribution/periods/:period/close', periodClose, wrap(async (req, res) => {
  const out = await m4.withTx((conn) => m4.closePeriod(
    conn, periodParam(req), req.body || {}, req.user));
  res.json(serialize(out));
}));

router.post('/distribution/periods/:period/unlock', periodUnlock, wrap(async (req, res) => {
  const out = await m4.withTx((conn) => m4.unlockPeriod(
    conn, periodParam(req), req.body || {}, req.user));
  res.json(serialize(out));
}));

router.get('/distribution/periods/:period/events', periodView, wrap(async (req, res) => {
  res.json(serialize({
    events: await m4.periodEvents(pool, periodParam(req), { limit: req.query.limit }),
  }));
}));

router.get('/distribution/years/:year', periodView, wrap(async (req, res) => {
  res.json(serialize(await m4.yearSummary(pool, req.params.year)));
}));

router.post('/distribution/years/:year/close', periodClose, wrap(async (req, res) => {
  const out = await m4.withTx((conn) => m4.closeYear(
    conn, req.params.year, req.body || {}, req.user));
  res.json(serialize(out));
}));

// ================= PRINCIPAL EXCEL PACK (Distribution/Both) =================
router.get('/distribution/excel-pack/reminder', excelView, wrap(async (req, res) => {
  await m4.requireDistributionMode();
  const reminders = await m4.periodReminders(pool);
  res.json(serialize({
    excel_reminder: reminders.excel_reminder,
    close_reminder: reminders.close_reminder,
    settings: reminders.settings,
  }));
}));

router.post('/distribution/excel-pack/preview', excelView, wrap(async (req, res) => {
  await m4.requireDistributionMode();
  const pack = await m4.buildExcelPack(pool, req.body || {});
  res.json(serialize(pack));
}));

router.post('/distribution/excel-pack/download', excelGenerate, wrap(async (req, res) => {
  await m4.requireDistributionMode();
  const { buffer, filename } = await m4.generateExcelPack(
    pool, req.body || {}, req.user, { channel: 'download' });
  res.set('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.set('Content-Length', String(buffer.length));
  res.send(buffer);
}));

router.post('/distribution/excel-pack/share/email', excelShare, wrap(async (req, res) => {
  await m4.requireDistributionMode();
  res.json(serialize(await m4.shareExcelPackEmail(pool, req.body || {}, req.user)));
}));

router.post('/distribution/excel-pack/share/whatsapp', excelShare, wrap(async (req, res) => {
  await m4.requireDistributionMode();
  res.json(serialize(await m4.shareExcelPackWhatsApp(pool, req.body || {}, req.user)));
}));

router.get('/distribution/excel-pack/logs', excelView, wrap(async (req, res) => {
  await m4.requireDistributionMode();
  const [rows] = await pool.query(
    `SELECT * FROM distribution_excel_pack_logs ORDER BY id DESC LIMIT 100`)
    .catch(() => [[]]);
  res.json(serialize({
    logs: rows.map((r) => ({
      ...r,
      id: Number(r.id),
      company_id: r.company_id ? Number(r.company_id) : null,
      period_from: r.period_from ? String(r.period_from).slice(0, 10) : null,
      period_to: r.period_to ? String(r.period_to).slice(0, 10) : null,
      totals: (() => { try { return r.totals ? JSON.parse(r.totals) : null; } catch (_) { return null; } })(),
    })),
  }));
}));

// ================= URDU PRINT DATA (both modes) =================
router.get('/distribution/print/invoice/:id', urduView, wrap(async (req, res) => {
  const language = req.query.language || req.query.lang || null;
  res.json(serialize(await m4.invoicePrintPayload(
    pool, Number(req.params.id), { language })));
}));

router.get('/distribution/print/settings', urduView, wrap(async (req, res) => {
  const settings = await periodLock.loadModule4Settings(pool);
  res.json(serialize({
    print_language: settings.print_language,
    urdu_font_size: settings.urdu_font_size,
    print_previous_balance: settings.print_previous_balance,
    digits: 'english',
    product_names: 'english',
    languages: periodLock.PRINT_LANGUAGES,
  }));
}));

module.exports = router;
