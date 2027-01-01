// Block & Zone Routes API (Missing-features Module 2). Mounted at
// /api, paths /distribution/zones|blocks|routes/*. Same licence/mode
// gate as towns (distribution add-on guard in the router chain).
// Permissions:
//   distribution.routes.view    read zones/blocks/tree/audit/preview
//   distribution.routes.manage  create/edit/delete + PD2010 apply
// (umbrella distribution.routes and legacy distribution.view/manage
// are accepted too, same pattern as Company Ledger.)
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const routes = require('../services/distributionRoutes');

const router = express.Router();
router.use('/distribution', authMiddleware);
router.use(require('../services/distributionModule5').distributionAddonGuard);
router.use(async (req, res, next) => {
  try { await routes.ensureRouteSchema(); } catch (_) { /* migrator backstop */ }
  next();
});

const view = requirePerm(
  'distribution.routes', 'distribution.routes.view',
  'distribution.routes.manage', 'distribution.view', 'distribution.manage');
const manage = requirePerm(
  'distribution.routes', 'distribution.routes.manage', 'distribution.manage');

function handleError(e, res, next) {
  if (e && e.status && e.body) return res.status(e.status).json(e.body);
  if (e && e.status === 422) return validationError(res, { error: [e.message] });
  return next(e);
}
const wrap = (fn) => async (req, res, next) => {
  try { await fn(req, res, next); } catch (e) { handleError(e, res, next); }
};

for (const [kind, plural] of [['zone', 'zones'], ['block', 'blocks']]) {
  router.get(`/distribution/${plural}`, view, wrap(async (req, res) => {
    res.json(serialize(await routes.listMasters(pool, kind, {
      search: String(req.query.q || req.query.search || '').trim(),
      zoneId: req.query.zone_id ? Number(req.query.zone_id) : null,
    })));
  }));
  router.post(`/distribution/${plural}`, manage, wrap(async (req, res) => {
    res.status(201).json(serialize(
      await routes.createMaster(pool, kind, req.body || {}, req.user)));
  }));
  router.get(`/distribution/${plural}/:id`, view, wrap(async (req, res) => {
    const row = kind === 'zone'
      ? await routes.zoneRow(pool, req.params.id)
      : await routes.blockRow(pool, req.params.id);
    if (!row) return res.status(404).json({ message: `${kind === 'zone' ? 'Zone' : 'Block'} not found` });
    return res.json(serialize(row));
  }));
  router.put(`/distribution/${plural}/:id`, manage, wrap(async (req, res) => {
    res.json(serialize(
      await routes.updateMaster(pool, kind, req.params.id, req.body || {}, req.user)));
  }));
  router.delete(`/distribution/${plural}/:id`, manage, wrap(async (req, res) => {
    await routes.deleteMaster(pool, kind, req.params.id, req.user);
    res.status(204).send();
  }));
}

router.get('/distribution/routes/tree', view, wrap(async (req, res) => {
  res.json(serialize(await routes.routeTree(pool)));
}));

router.get('/distribution/routes/audit', view, wrap(async (req, res) => {
  const where = [];
  const params = [];
  if (req.query.entity_type) { where.push('a.entity_type = ?'); params.push(String(req.query.entity_type)); }
  if (req.query.entity_id) { where.push('a.entity_id = ?'); params.push(Number(req.query.entity_id)); }
  const [rows] = await pool.query(
    `SELECT a.*, u.name AS user_name FROM distribution_route_audit a
      LEFT JOIN users u ON u.id = a.user_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY a.id DESC LIMIT 500`, params);
  res.json(serialize({
    audit: rows.map((r) => ({
      ...r, id: Number(r.id),
      entity_id: r.entity_id ? Number(r.entity_id) : null,
      before: r.before_json ? JSON.parse(r.before_json) : null,
      after: r.after_json ? JSON.parse(r.after_json) : null,
      before_json: undefined, after_json: undefined,
    })),
  }));
}));

// PD2010 AREA -> TOWN -> BLOCK (+ ZONE): preview writes nothing;
// apply needs confirm:true (checked in the service) + manage perm.
router.post('/distribution/routes/pd2010-preview', view, wrap(async (req, res) => {
  res.json(serialize(await routes.pd2010Preview(pool, req.body || {})));
}));
router.post('/distribution/routes/pd2010-apply', manage, wrap(async (req, res) => {
  res.json(serialize(await routes.pd2010Apply(pool, req.body || {}, req.user)));
}));

module.exports = router;
