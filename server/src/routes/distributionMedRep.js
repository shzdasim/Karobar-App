// Med Rep / Doctor / SPO API (Missing-features Module 3). Mounted at
// /api, paths /distribution/med-reps|doctors|visits|spo-orders|
// medrep-reports|medrep-migration/*. Same licence/mode gate as the
// other distribution screens (distribution add-on guard).
// Permissions:
//   distribution.medrep.view     read masters/visits/SPO/reports
//   distribution.medrep.manage   create/edit/delete + migration apply
//   distribution.medrep.convert  SPO -> sale invoice (also needs the
//                                sale-invoice create permission, which
//                                the inner invoice path checks itself)
// (umbrella distribution.medrep and legacy distribution.view/manage
// are accepted too, same pattern as Company Ledger / Routes.)
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const medrep = require('../services/distributionMedRep');

const router = express.Router();
router.use('/distribution', authMiddleware);
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await medrep.ensureMedRepSchema(); } catch (_) { /* migrator backstop */ }
  next();
});

const view = requirePerm(
  'distribution.medrep', 'distribution.medrep.view',
  'distribution.medrep.manage', 'distribution.medrep.convert',
  'distribution.view', 'distribution.manage');
const manage = requirePerm(
  'distribution.medrep', 'distribution.medrep.manage', 'distribution.manage');
const convert = requirePerm(
  'distribution.medrep', 'distribution.medrep.convert',
  'distribution.medrep.manage', 'distribution.manage');

function handleError(e, res, next) {
  if (e && e.status && e.body) return res.status(e.status).json(e.body);
  if (e && e.status === 422) return validationError(res, { error: [e.message] });
  return next(e);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { handleError(e, res, next); }
};
const q = (req, key) => (req.query[key] ? String(req.query[key]).trim() : null);
const qId = (req, key) => (req.query[key] ? Number(req.query[key]) : null);

// ---- Med reps ----
router.get('/distribution/med-reps', view, wrap(async (req, res) => {
  res.json(serialize(await medrep.listReps(pool, {
    search: q(req, 'q') || q(req, 'search') || '',
    companyId: qId(req, 'company_id'),
    activeOnly: q(req, 'active') === '1',
  })));
}));
router.post('/distribution/med-reps', manage, wrap(async (req, res) => {
  res.status(201).json(serialize(await medrep.createRep(pool, req.body || {}, req.user)));
}));
router.get('/distribution/med-reps/:id', view, wrap(async (req, res) => {
  const row = await medrep.repRow(pool, req.params.id);
  if (!row) return res.status(404).json({ message: 'Med rep not found' });
  return res.json(serialize(row));
}));
router.put('/distribution/med-reps/:id', manage, wrap(async (req, res) => {
  res.json(serialize(await medrep.updateRep(pool, req.params.id, req.body || {}, req.user)));
}));
router.delete('/distribution/med-reps/:id', manage, wrap(async (req, res) => {
  await medrep.deleteRep(pool, req.params.id, req.user);
  res.status(204).send();
}));

// ---- Doctors ----
router.get('/distribution/doctors', view, wrap(async (req, res) => {
  res.json(serialize(await medrep.listDoctors(pool, {
    search: q(req, 'q') || q(req, 'search') || '',
    townId: qId(req, 'town_id'),
    activeOnly: q(req, 'active') === '1',
  })));
}));
router.post('/distribution/doctors', manage, wrap(async (req, res) => {
  res.status(201).json(serialize(await medrep.createDoctor(pool, req.body || {}, req.user)));
}));
router.get('/distribution/doctors/:id', view, wrap(async (req, res) => {
  const row = await medrep.doctorRow(pool, req.params.id);
  if (!row) return res.status(404).json({ message: 'Doctor not found' });
  return res.json(serialize(row));
}));
router.put('/distribution/doctors/:id', manage, wrap(async (req, res) => {
  res.json(serialize(await medrep.updateDoctor(pool, req.params.id, req.body || {}, req.user)));
}));
router.delete('/distribution/doctors/:id', manage, wrap(async (req, res) => {
  await medrep.deleteDoctor(pool, req.params.id, req.user);
  res.status(204).send();
}));

// ---- Visits (+ sample placeholders, no stock) ----
router.get('/distribution/visits', view, wrap(async (req, res) => {
  res.json(serialize(await medrep.listVisits(pool, {
    from: q(req, 'from'), to: q(req, 'to'),
    medRepId: qId(req, 'med_rep_id'), doctorId: qId(req, 'doctor_id'),
    customerId: qId(req, 'customer_id'),
  })));
}));
router.post('/distribution/visits', manage, wrap(async (req, res) => {
  res.status(201).json(serialize(await medrep.createVisit(pool, req.body || {}, req.user)));
}));
router.get('/distribution/visits/:id', view, wrap(async (req, res) => {
  const row = await medrep.visitRow(pool, req.params.id);
  if (!row) return res.status(404).json({ message: 'Visit not found' });
  return res.json(serialize(row));
}));
router.put('/distribution/visits/:id', manage, wrap(async (req, res) => {
  res.json(serialize(await medrep.updateVisit(pool, req.params.id, req.body || {}, req.user)));
}));
router.delete('/distribution/visits/:id', manage, wrap(async (req, res) => {
  await medrep.deleteVisit(pool, req.params.id, req.user);
  res.status(204).send();
}));

// ---- SPO orders ----
router.get('/distribution/spo-orders', view, wrap(async (req, res) => {
  res.json(serialize(await medrep.listSpos(pool, {
    status: q(req, 'status'), from: q(req, 'from'), to: q(req, 'to'),
    medRepId: qId(req, 'med_rep_id'), doctorId: qId(req, 'doctor_id'),
    companyId: qId(req, 'company_id'), customerId: qId(req, 'customer_id'),
    search: q(req, 'q') || q(req, 'search') || '',
  })));
}));
router.post('/distribution/spo-orders', manage, wrap(async (req, res) => {
  res.status(201).json(serialize(await medrep.createSpo(pool, req.body || {}, req.user)));
}));
router.get('/distribution/spo-orders/:id', view, wrap(async (req, res) => {
  const row = await medrep.spoRow(pool, req.params.id);
  if (!row) return res.status(404).json({ message: 'SPO order not found' });
  return res.json(serialize(row));
}));
router.put('/distribution/spo-orders/:id', manage, wrap(async (req, res) => {
  res.json(serialize(await medrep.updateSpo(pool, req.params.id, req.body || {}, req.user)));
}));
router.delete('/distribution/spo-orders/:id', manage, wrap(async (req, res) => {
  await medrep.deleteSpo(pool, req.params.id, req.user);
  res.status(204).send();
}));
router.post('/distribution/spo-orders/:id/cancel', manage, wrap(async (req, res) => {
  res.json(serialize(await medrep.cancelSpo(pool, req.params.id, req.user)));
}));
// Convert exactly once via the existing sale-invoice path; the
// caller's auth + terminal credential forward to the inner create.
router.post('/distribution/spo-orders/:id/convert', convert, wrap(async (req, res) => {
  const row = await medrep.convertSpo(pool, req.params.id, {
    user: req.user,
    authHeader: req.headers.authorization,
    terminalCredential: req.headers['x-terminal-credential'],
  });
  res.status(row.already_converted ? 200 : 201).json(serialize(row));
}));

// ---- Reports + Excel/CSV export ----
router.get('/distribution/medrep-reports', view, wrap(async (req, res) => {
  res.json(serialize(await medrep.medrepReport(pool, {
    from: q(req, 'from'), to: q(req, 'to'),
  })));
}));
router.get('/distribution/medrep-reports/export', view, wrap(async (req, res) => {
  const format = (q(req, 'format') || 'xlsx').toLowerCase();
  if (format === 'csv') {
    const report = await medrep.medrepReport(pool, { from: q(req, 'from'), to: q(req, 'to') });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition',
      `attachment; filename="med-rep-doctor-spo-${q(req, 'from') || 'all'}-to-${q(req, 'to') || 'today'}.csv"`);
    return res.send(medrep.reportToCsv(report));
  }
  const { buffer, filename } = await medrep.exportReportXlsx(pool, {
    from: q(req, 'from'), to: q(req, 'to'),
  });
  res.setHeader('Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(buffer);
}));

// ---- Migration preview/apply (supplied doctor/rep rows) ----
router.post('/distribution/medrep-migration/preview', view, wrap(async (req, res) => {
  res.json(serialize(await medrep.migrationPreview(pool, req.body || {})));
}));
router.post('/distribution/medrep-migration/apply', manage, wrap(async (req, res) => {
  res.json(serialize(await medrep.migrationApply(pool, req.body || {}, req.user)));
}));

module.exports = router;
