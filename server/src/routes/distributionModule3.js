// Distribution Module 3 API (2026-12-27): Supply / Gatepass +
// Schemes & Rates. Mounted at /api (paths /distribution/gatepasses|
// supply|backorders|schemes|price-list|rest-bonus|late-discounts).
// Everything needs the Distribution add-on + a distribution mode;
// Retail mode gets a plain 403 and the sidebar hides both screens.
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError, todayStr } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const m3 = require('../services/distributionModule3');

const router = express.Router();
router.use('/distribution', authMiddleware);
// Module 5: non-buyer API blocked; expired = read-only (collect/export allowed).
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await m3.ensureModule3Schema(); } catch (_) { /* migrator backstop */ }
  next();
});

const gatepassView = requirePerm('gatepass.view', 'gatepass.create', 'gatepass.pack',
  'gatepass.issue', 'gatepass.close', 'distribution.view');
const gatepassCreate = requirePerm('gatepass.create', 'distribution.manage');
const gatepassPack = requirePerm('gatepass.pack', 'gatepass.create');
const gatepassIssue = requirePerm('gatepass.issue', 'gatepass.create');
const gatepassClose = requirePerm('gatepass.close');
const gatepassCollect = requirePerm('gatepass.collect', 'gatepass.close', 'recovery.collect');
const gatepassCancel = requirePerm('gatepass.cancel');
const schemesView = requirePerm('schemes.view', 'schemes.declare', 'rates.declare', 'distribution.view');
const schemesDeclare = requirePerm('schemes.declare', 'rates.declare');
const schemesApprove = requirePerm('schemes.approve');
const lateView = requirePerm('late_discount.view', 'late_discount.create', 'schemes.view');
const lateCreate = requirePerm('late_discount.create');
const lateApprove = requirePerm('late_discount.approve');

function handleError(e, res, next) {
  if (e && e.status && e.body) return res.status(e.status).json(e.body);
  if (e && e.status === 422) return validationError(res, { error: [e.message] });
  return next(e);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { handleError(e, res, next); }
};
async function requireMode() { await m3.requireDistributionMode(); }
async function shopName() {
  const [rows] = await pool.query('SELECT store_name FROM settings WHERE id = 1 LIMIT 1')
    .catch(() => [[]]);
  return rows[0]?.store_name || 'Karobar';
}

// ================= SUPPLY / GATEPASS =================
router.get('/distribution/supply/board', gatepassView, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await m3.supplyBoard(pool, {
    date: req.query.date || todayStr(),
    zoneId: req.query.zone_id ? Number(req.query.zone_id) : null,
    blockId: req.query.block_id ? Number(req.query.block_id) : null,
  })));
}));

router.get('/distribution/supply/load-sheet', gatepassView, wrap(async (req, res) => {
  await requireMode();
  const board = await m3.supplyBoard(pool, { date: req.query.date || todayStr() });
  res.set('Content-Type', 'text/html; charset=utf-8');
  res.send(m3.loadSheetHtml(board, { shopName: await shopName() }));
}));

router.get('/distribution/gatepasses/pending-count', gatepassView, wrap(async (req, res) => {
  await requireMode();
  const [[row]] = await pool.query(
    `SELECT COUNT(*) AS c FROM distribution_gatepasses
      WHERE status IN ('booked', 'packed', 'issued', 'out')`);
  res.json({ pending_count: Number(row?.c || 0) });
}));

router.get('/distribution/gatepasses/candidates', gatepassView, wrap(async (req, res) => {
  await requireMode();
  const customerId = Number(req.query.customer_id);
  if (!customerId) return res.status(422).json({ message: 'Choose the customer first.' });
  res.json(serialize({
    candidates: await m3.gatepassCandidates(pool, customerId),
  }));
}));

router.get('/distribution/gatepasses', gatepassView, wrap(async (req, res) => {
  await requireMode();
  const gatepasses = await m3.listGatepasses(pool, {
    status: req.query.status || null,
    date: req.query.date || null,
    customerId: req.query.customer_id ? Number(req.query.customer_id) : null,
    zoneId: req.query.zone_id ? Number(req.query.zone_id) : null,
    blockId: req.query.block_id ? Number(req.query.block_id) : null,
    search: String(req.query.q || req.query.search || '').trim(),
  });
  const settings = await m3.loadModule3Settings(pool);
  res.json(serialize({
    gatepasses,
    pending_count: gatepasses.filter((g) => ['booked', 'packed', 'issued', 'out'].includes(g.status)).length,
    settings,
  }));
}));

router.post('/distribution/gatepasses', gatepassCreate, wrap(async (req, res) => {
  await requireMode();
  const gatepass = await m3.withTx((conn) => m3.createGatepass(conn, req.body || {}, req.user));
  res.status(201).json(serialize(gatepass));
}));

router.get('/distribution/gatepasses/:id', gatepassView, wrap(async (req, res) => {
  await requireMode();
  const gatepass = await m3.gatepassDetail(pool, Number(req.params.id));
  if (!gatepass) return res.status(404).json({ message: 'Gatepass not found' });
  return res.json(serialize(gatepass));
}));

router.get('/distribution/gatepasses/:id/print', gatepassView, wrap(async (req, res) => {
  await requireMode();
  const gatepass = await m3.gatepassDetail(pool, Number(req.params.id));
  if (!gatepass) return res.status(404).json({ message: 'Gatepass not found' });
  const format = req.query.format === 'thermal' ? 'thermal' : 'a4';
  res.set('Content-Type', 'text/html; charset=utf-8');
  return res.send(m3.challanHtml(gatepass, { format, shopName: await shopName() }));
}));

router.post('/distribution/gatepasses/:id/freight', gatepassCreate, wrap(async (req, res) => {
  await requireMode();
  const gatepass = await m3.withTx((conn) => m3.updateGatepassFreight(
    conn, Number(req.params.id), req.body || {}, req.user));
  res.json(serialize(gatepass));
}));

router.post('/distribution/gatepasses/:id/pack', gatepassPack, wrap(async (req, res) => {
  await requireMode();
  const gatepass = await m3.withTx((conn) => m3.packGatepass(
    conn, Number(req.params.id), req.body || {}, req.user));
  res.json(serialize(gatepass));
}));

router.post('/distribution/gatepasses/:id/issue', gatepassIssue, wrap(async (req, res) => {
  await requireMode();
  const gatepass = await m3.withTx((conn) => m3.issueGatepass(
    conn, Number(req.params.id), req.body || {}, req.user));
  res.json(serialize(gatepass));
}));

router.post('/distribution/gatepasses/:id/out', gatepassIssue, wrap(async (req, res) => {
  await requireMode();
  const gatepass = await m3.withTx((conn) => m3.outGatepass(
    conn, Number(req.params.id), req.body || {}, req.user));
  res.json(serialize(gatepass));
}));

router.post('/distribution/gatepasses/:id/close', gatepassClose, wrap(async (req, res) => {
  await requireMode();
  const body = req.body || {};
  const collecting = Number(body.collected_amount ?? body.collection?.amount ?? 0) > 0;
  if (collecting) {
    const { can } = require('../auth');
    if (!can(req.user, 'gatepass.collect', 'gatepass.close', 'recovery.collect')) {
      return res.status(403).json({ message: 'You do not have permission to collect money on delivery.' });
    }
  }
  const gatepass = await m3.withTx((conn) => m3.closeGatepass(
    conn, Number(req.params.id), body, req.user));
  return res.json(serialize(gatepass));
}));

router.post('/distribution/gatepasses/:id/cancel', gatepassCancel, wrap(async (req, res) => {
  await requireMode();
  const gatepass = await m3.withTx((conn) => m3.cancelGatepass(
    conn, Number(req.params.id), req.body || {}, req.user));
  res.json(serialize(gatepass));
}));

router.get('/distribution/backorders', gatepassView, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize({
    backorders: await m3.listBackorders(pool, {
      customerId: req.query.customer_id ? Number(req.query.customer_id) : null,
      status: req.query.status === undefined ? 'open' : (req.query.status || null),
    }),
  }));
}));

router.post('/distribution/backorders/:id/cancel', gatepassCancel, wrap(async (req, res) => {
  await requireMode();
  const out = await m3.withTx((conn) => m3.cancelBackorder(
    conn, Number(req.params.id), req.user));
  res.json(serialize(out));
}));

// ================= SCHEMES & RATES =================
router.get('/distribution/schemes', schemesView, wrap(async (req, res) => {
  await requireMode();
  const schemes = await m3.listSchemes(pool, {
    status: req.query.status || null,
    companyId: req.query.company_id ? Number(req.query.company_id) : null,
    search: String(req.query.q || req.query.search || '').trim(),
  });
  const settings = await m3.loadModule3Settings(pool);
  res.json(serialize({ schemes, settings }));
}));

router.post('/distribution/schemes', schemesDeclare, wrap(async (req, res) => {
  await requireMode();
  const scheme = await m3.withTx((conn) => m3.createScheme(conn, req.body || {}, req.user));
  res.status(201).json(serialize(scheme));
}));

router.put('/distribution/schemes/:id', schemesDeclare, wrap(async (req, res) => {
  await requireMode();
  const scheme = await m3.withTx((conn) => m3.updateScheme(
    conn, Number(req.params.id), req.body || {}, req.user));
  res.json(serialize(scheme));
}));

for (const action of ['approve', 'reject']) {
  router.post(`/distribution/schemes/:id/${action}`, schemesApprove, wrap(async (req, res) => {
    await requireMode();
    const scheme = await m3.withTx((conn) => m3.transitionScheme(
      conn, Number(req.params.id), action, req.user));
    res.json(serialize(scheme));
  }));
}

router.get('/distribution/price-list', schemesView, wrap(async (req, res) => {
  await requireMode();
  const list = await m3.priceList(pool, {
    customerType: req.query.customer_type || null,
    search: String(req.query.q || req.query.search || '').trim(),
  });
  if (String(req.query.format || '').toLowerCase() === 'csv') {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="price-list-by-customer-type.csv"');
    return res.send(m3.priceListCsv(list));
  }
  return res.json(serialize(list));
}));

router.get('/distribution/rest-bonus', schemesView, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize(await m3.restBonusList(pool, {
    customerId: req.query.customer_id ? Number(req.query.customer_id) : null,
  })));
}));

router.post('/distribution/rest-bonus/:id/settle-end', schemesApprove, wrap(async (req, res) => {
  await requireMode();
  const out = await m3.withTx((conn) => m3.settleRestBonusEnd(
    conn, Number(req.params.id), req.user));
  res.json(serialize(out));
}));

router.get('/distribution/schemes/report', schemesView, wrap(async (req, res) => {
  await requireMode();
  const report = await m3.schemeReport(pool, {
    from: req.query.from || null, to: req.query.to || null,
    groupBy: ['scheme', 'company', 'customer_type'].includes(req.query.group_by)
      ? req.query.group_by : 'scheme',
  });
  if (String(req.query.format || '').toLowerCase() === 'csv') {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', 'attachment; filename="scheme-report.csv"');
    return res.send(m3.schemeReportCsv(report));
  }
  return res.json(serialize(report));
}));

router.post('/distribution/schemes/report/raise-claim', schemesDeclare, wrap(async (req, res) => {
  await requireMode();
  const claim = await m3.withTx((conn) => m3.raiseClaimFromReport(conn, req.body || {}, req.user));
  res.status(201).json(serialize({ claim }));
}));

// ================= LATE DISCOUNT =================
router.get('/distribution/late-discounts', lateView, wrap(async (req, res) => {
  await requireMode();
  res.json(serialize({
    late_discounts: await m3.listLateDiscounts(pool, {
      status: req.query.status || null,
      customerId: req.query.customer_id ? Number(req.query.customer_id) : null,
    }),
    settings: await m3.loadModule3Settings(pool),
  }));
}));

router.post('/distribution/late-discounts', lateCreate, wrap(async (req, res) => {
  await requireMode();
  const doc = await m3.withTx((conn) => m3.createLateDiscount(conn, req.body || {}, req.user));
  res.status(201).json(serialize(doc));
}));

router.get('/distribution/late-discounts/:id', lateView, wrap(async (req, res) => {
  await requireMode();
  const doc = await m3.lateDiscountDetail(pool, Number(req.params.id));
  if (!doc) return res.status(404).json({ message: 'Late discount not found' });
  return res.json(serialize(doc));
}));

router.post('/distribution/late-discounts/:id/approve', lateApprove, wrap(async (req, res) => {
  await requireMode();
  const doc = await m3.withTx((conn) => m3.approveLateDiscount(
    conn, Number(req.params.id), req.user));
  res.json(serialize(doc));
}));

router.post('/distribution/late-discounts/:id/reject', lateApprove, wrap(async (req, res) => {
  await requireMode();
  const doc = await m3.withTx((conn) => m3.rejectLateDiscount(
    conn, Number(req.params.id), req.user));
  res.json(serialize(doc));
}));

router.post('/distribution/late-discounts/:id/raise-claim', lateCreate, wrap(async (req, res) => {
  await requireMode();
  const out = await m3.withTx((conn) => m3.raiseClaimFromLateDiscount(
    conn, Number(req.params.id), req.body || {}, req.user));
  res.status(201).json(serialize(out));
}));

module.exports = router;
