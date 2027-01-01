// Missing-features Modules 4-7 API: Sales Matrix, Bonus & Hidden
// Discount true cost, Period Comparison, Retail vs Wholesale.
// Read-only. Distribution add-on + distribution mode gated exactly
// like Group Reports (prefix /distribution/reports is already in
// the add-on guard list); retail counter is never touched.
// Permissions: reports.matrix / reports.scheme_cost /
// reports.compare / reports.mode_picture. Existing
// distribution.reports.view also opens them (roles already set up
// for Group Reports keep working); export needs the report's own
// permission or distribution.reports.export.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const m2 = require('../services/distributionModule2');
const svc = require('../services/distributionReports47');

const router = express.Router();
router.use('/distribution', authMiddleware);
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await svc.ensureReports47Schema(); } catch (_) { /* migrator backstop */ }
  next();
});

function handleError(e, res, next) {
  if (e && e.status && e.body) return res.status(e.status).json(e.body);
  if (e && e.status === 422) return validationError(res, { error: [e.message] });
  return next(e);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { handleError(e, res, next); }
};

const REPORTS = {
  matrix: {
    perm: 'reports.matrix', file: 'sales-matrix',
    load: (q) => svc.salesMatrix(pool, q),
  },
  'scheme-cost': {
    perm: 'reports.scheme_cost', file: 'bonus-hidden-discount',
    load: (q) => svc.schemeCostReport(pool, q),
  },
  compare: {
    perm: 'reports.compare', file: 'period-comparison',
    load: (q) => svc.periodComparison(pool, q),
  },
  'mode-picture': {
    perm: 'reports.mode_picture', file: 'retail-vs-wholesale',
    load: (q) => svc.modePicture(pool, q),
  },
};
const KIND = { matrix: 'matrix', 'scheme-cost': 'scheme_cost', compare: 'compare', 'mode-picture': 'mode_picture' };

async function shopName() {
  const [rows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1')
    .catch(() => [[]]);
  return rows[0]?.store_name || 'Karobar';
}

for (const [slug, cfg] of Object.entries(REPORTS)) {
  const view = requirePerm(cfg.perm, 'distribution.reports.view');
  const canExport = requirePerm(cfg.perm, 'distribution.reports.export');
  router.get(`/distribution/reports/${slug}`, view, wrap(async (req, res) => {
    await m2.requireDistributionMode();
    res.json(serialize(await cfg.load(req.query)));
  }));
  router.get(`/distribution/reports/${slug}/export`, canExport, wrap(async (req, res) => {
    await m2.requireDistributionMode();
    const data = await cfg.load(req.query);
    const urdu = ['1', 'true', 'yes'].includes(String(req.query.urdu || '').toLowerCase());
    const table = svc.reportTable(KIND[slug], data, { urdu });
    const format = String(req.query.format || 'csv').toLowerCase();
    if (format === 'xlsx' || format === 'excel') {
      res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Disposition', `attachment; filename="${cfg.file}.xlsx"`);
      return res.send(svc.tableXlsx(table, await shopName()));
    }
    if (format === 'print' || format === 'pdf') {
      res.set('Content-Type', 'text/html; charset=utf-8');
      return res.send(svc.tablePrintHtml(table, { shopName: await shopName(), urdu }));
    }
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${cfg.file}.csv"`);
    return res.send(svc.tableCsv(table));
  }));
}

router.get('/distribution/reports/matrix/drill', requirePerm('reports.matrix', 'distribution.reports.view'),
  wrap(async (req, res) => {
    await m2.requireDistributionMode();
    res.json(serialize(await svc.matrixDrill(pool, req.query)));
  }));
router.get('/distribution/reports/compare/drill', requirePerm('reports.compare', 'distribution.reports.view'),
  wrap(async (req, res) => {
    await m2.requireDistributionMode();
    res.json(serialize(await svc.compareDrill(pool, req.query)));
  }));

module.exports = router;
