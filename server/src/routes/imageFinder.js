// AI image finder API (/api/image-finder/*). Candidates are NEVER
// auto-applied: scan -> pending candidates -> human approve/reject/skip.
// Sole exception (Malik, 2026-12-26): two-source single-go fill auto-applies
// EXACT matches only; everything else waits in one review list.
// See services/imageFinder.js for scoring, providers and provenance.
const express = require('express');
const { authMiddleware, requirePerm, can } = require('../auth');
const finder = require('../services/imageFinder');

const router = express.Router();
router.use(authMiddleware);
router.use(async (req, res, next) => {
  try { await finder.ensureImageFinderSchema(); } catch { /* migrator is the backstop */ }
  next();
});

function fail(res, e) {
  return res.status(e.status || 500).json({
    message: e.message || 'Image finder error',
    ...(e.code ? { code: e.code } : {}),
  });
}

function parseEntity(body) {
  const entityType = String(body?.entity_type || '');
  const entityId = parseInt(body?.entity_id, 10);
  if (!finder.ENTITY_TYPES.includes(entityType) || !Number.isInteger(entityId) || entityId < 1) {
    const e = new Error('entity_type must be "product" or "brand" and entity_id a positive integer.');
    e.status = 422; throw e;
  }
  return { entityType, entityId };
}

// Per-entity permission: product images need product.*, brand logos brand.*.
function entityPerm(user, entityType, action) {
  return can(user, `${entityType}.${action}`);
}

// Settings (API key is write-only: responses carry has_api_key, never the key)
router.get('/image-finder/settings', requirePerm('setting.view', 'product.view', 'brand.view'), async (req, res) => {
  try { return res.json(finder.publicSettings(await finder.loadSettings())); }
  catch (e) { return fail(res, e); }
});
router.put('/image-finder/settings', requirePerm('setting.update'), async (req, res) => {
  try {
    const allowed = ['image_finder_enabled', 'image_finder_provider', 'image_finder_api_key',
      'image_finder_google_cx', 'image_finder_max_results', 'image_finder_max_bytes',
      'image_finder_trusted_domains'];
    const patch = {};
    for (const k of allowed) if (req.body?.[k] !== undefined) patch[k] = req.body[k];
    if (patch.image_finder_enabled !== undefined) patch.image_finder_enabled = patch.image_finder_enabled ? 1 : 0;
    return res.json(finder.publicSettings(await finder.saveSettings(patch)));
  } catch (e) { return fail(res, e); }
});

// Test connection for the OPTIONAL Google provider: one Google search (1 of the
// 100/day free quota). Accepts unsaved key/cx so Malik can test before
// saving; blank fields fall back to the saved values. Key never echoed.
router.post('/image-finder/test-connection', requirePerm('setting.update'), async (req, res) => {
  try {
    const result = await finder.testGoogleConnection({
      apiKey: req.body?.image_finder_api_key || null,
      googleCx: req.body?.image_finder_google_cx || null,
    });
    return res.json(result);
  } catch (e) { return fail(res, e); }
});

// Queue of products/brands missing an image.
router.get('/image-finder/queue', requirePerm('product.view', 'brand.view'), async (req, res) => {
  try {
    const type = ['product', 'brand'].includes(req.query.type) ? req.query.type : 'all';
    return res.json(await finder.queue({
      type, search: req.query.search || '',
      page: req.query.page, perPage: req.query.per_page,
    }));
  } catch (e) { return fail(res, e); }
});

// Scan one entity -> pending candidates (never applies anything).
async function scanHandler(req, res) {
  try {
    const { entityType, entityId } = parseEntity(req.body || {});
    if (!entityPerm(req.user, entityType, 'update')) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    const result = await finder.scanEntity(entityType, entityId, {
      query: req.body?.query || null, userId: req.user?.id || null,
    });
    return res.json({
      entity: result.entity, query: result.query, provider: result.provider,
      providers_tried: result.providers_tried || [],
      provider_errors: result.provider_errors || [],
      // Bounded Cube-AI check of the top candidates (verdicts ride on
      // each candidate as ai_* fields); null-safe for older callers.
      ai_verification: result.ai_verification || null,
      candidates: result.candidates,
      message: result.candidates.length
        ? 'Candidates found. Nothing was applied — approve one to use it.'
        : 'No candidates found. Nothing was applied.',
    });
  } catch (e) { return fail(res, e); }
}
router.post('/image-finder/scan', requirePerm('product.update', 'brand.update'), scanHandler);
router.post('/image-finder/search', requirePerm('product.update', 'brand.update'), scanHandler);

router.get('/image-finder/candidates', requirePerm('product.view', 'brand.view'), async (req, res) => {
  try {
    const entityType = finder.ENTITY_TYPES.includes(req.query.entity_type) ? req.query.entity_type : null;
    const entityId = parseInt(req.query.entity_id, 10) || null;
    const status = ['pending', 'approved', 'rejected', 'skipped', 'all'].includes(req.query.status)
      ? req.query.status : 'pending';
    return res.json({
      data: await finder.listCandidates({ entityType, entityId, status }),
    });
  } catch (e) { return fail(res, e); }
});

// Approve = the only write to products.image / brands.image in this feature.
router.post('/image-finder/candidates/:id/approve', requirePerm('product.update', 'brand.update'), async (req, res) => {
  try {
    const existing = await finder.getCandidate(parseInt(req.params.id, 10));
    if (existing && !entityPerm(req.user, existing.entity_type, 'update')) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    const result = await finder.approveCandidate(parseInt(req.params.id, 10), {
      userId: req.user?.id || null,
      confirmLowConfidence: req.body?.confirm_low_confidence === true,
    });
    return res.json({ ...result, message: 'Image approved and applied.' });
  } catch (e) { return fail(res, e); }
});

for (const status of ['rejected', 'skipped']) {
  const verb = status === 'rejected' ? 'reject' : 'skip';
  router.post(`/image-finder/candidates/:id/${verb}`, requirePerm('product.update', 'brand.update'), async (req, res) => {
    try {
      const existing = await finder.getCandidate(parseInt(req.params.id, 10));
      if (existing && !entityPerm(req.user, existing.entity_type, 'update')) {
        return res.status(403).json({ message: 'This action is unauthorized.' });
      }
      const candidate = await finder.reviewCandidate(parseInt(req.params.id, 10), status, {
        userId: req.user?.id || null,
      });
      return res.json({ candidate, message: `Candidate ${status}.` });
    } catch (e) { return fail(res, e); }
  });
}

router.get('/image-finder/provenance', requirePerm('product.view', 'brand.view'), async (req, res) => {
  try {
    const entityType = finder.ENTITY_TYPES.includes(req.query.entity_type) ? req.query.entity_type : null;
    const entityId = parseInt(req.query.entity_id, 10) || null;
    return res.json({ data: await finder.listProvenance({ entityType, entityId }) });
  } catch (e) { return fail(res, e); }
});


// Batch mode: next 20 grid + accept batch (partial OK, low-conf needs confirm)
router.post('/image-finder/batch/next', requirePerm('product.update', 'brand.update'), async (req, res) => {
  try {
    const allowedTypes = finder.ENTITY_TYPES.filter((t) => entityPerm(req.user, t, 'update'));
    const result = await finder.nextBatch({
      type: ['product', 'brand'].includes(req.body?.type) ? req.body.type : 'all',
      search: req.body?.search || '', size: req.body?.size || 20,
      exclude: Array.isArray(req.body?.exclude) ? req.body.exclude : [],
      userId: req.user?.id || null, allowedTypes,
    });
    return res.json({ ...result, message: 'Review the batch. Nothing is applied until you accept.' });
  } catch (e) { return fail(res, e); }
});
router.post('/image-finder/batch/apply', requirePerm('product.update', 'brand.update'), async (req, res) => {
  try {
    const result = await finder.applyBatch({
      approve: Array.isArray(req.body?.approve) ? req.body.approve : [],
      reject: Array.isArray(req.body?.reject) ? req.body.reject : [],
      skip: Array.isArray(req.body?.skip) ? req.body.skip : [],
      placeholders: Array.isArray(req.body?.placeholders) ? req.body.placeholders : [],
      userId: req.user?.id || null,
      canUpdate: (t) => entityPerm(req.user, t, 'update'),
    });
    return res.json({ ...result, message: `Batch applied: ${result.counts.approved} approved, ${result.counts.placeholders || 0} name placeholders, ${result.counts.failed} failed.` });
  } catch (e) { return fail(res, e); }
});

// Manual Google assist: hand the user a Google Images URL to open
// themselves (no automated Google scraping), then accept an image URL
// they paste back as a pending candidate. Approval still applies it.
router.get('/image-finder/google-assist', requirePerm('product.update', 'brand.update'), async (req, res) => {
  try {
    const { entityType, entityId } = parseEntity({
      entity_type: req.query.entity_type, entity_id: req.query.entity_id,
    });
    if (!entityPerm(req.user, entityType, 'update')) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    return res.json(await finder.googleAssist(entityType, entityId));
  } catch (e) { return fail(res, e); }
});
router.post('/image-finder/manual-candidate', requirePerm('product.update', 'brand.update'), async (req, res) => {
  try {
    const { entityType, entityId } = parseEntity(req.body || {});
    if (!entityPerm(req.user, entityType, 'update')) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    const result = await finder.addManualCandidate(entityType, entityId, {
      imageUrl: req.body?.image_url || null,
      sourceUrl: req.body?.source_url || null,
      title: req.body?.title || null,
      userId: req.user?.id || null,
    });
    return res.json({
      ...result,
      message: result.existing
        ? 'That image is already a pending candidate for this item.'
        : 'Manual candidate added. Nothing was applied — approve it to use it.',
    });
  } catch (e) { return fail(res, e); }
});

// Name placeholder (black bg, white name) for an item search found nothing for.
router.post('/image-finder/placeholder', requirePerm('product.update', 'brand.update'), async (req, res) => {
  try {
    const { entityType, entityId } = parseEntity(req.body || {});
    if (!entityPerm(req.user, entityType, 'update')) {
      return res.status(403).json({ message: 'This action is unauthorized.' });
    }
    const result = await finder.applyPlaceholder(entityType, entityId, { userId: req.user?.id || null });
    return res.json({ ...result, message: 'Name placeholder applied.' });
  } catch (e) { return fail(res, e); }
});

// Two-source single-go fill (Malik, 2026-12-26): DVago + Dawaai,
// start/status/cancel/review (route names kept from the DVago-only
// first version). Products only; only proven-exact matches auto-fill,
// everything else waits in one review list — never claimed 100%.
router.post('/image-finder/dvago-fill/start', requirePerm('product.update'), async (req, res) => {
  try {
    const result = await finder.startDvagoFill({ userId: req.user?.id || null });
    return res.json({
      ...result,
      message: result.already_running
        ? 'Image fill is already running — showing its progress.'
        : result.resumed
          ? 'Image fill resumed where it stopped.'
          : 'Image fill started. DVago and Dawaai will be checked for every missing image; only exact matches fill automatically, anything unsure waits in one review list.',
    });
  } catch (e) { return fail(res, e); }
});
router.get('/image-finder/dvago-fill/status', requirePerm('product.view'), async (req, res) => {
  try { return res.json(await finder.dvagoFillStatus()); }
  catch (e) { return fail(res, e); }
});
router.post('/image-finder/dvago-fill/cancel', requirePerm('product.update'), async (req, res) => {
  try {
    const result = await finder.cancelDvagoFill();
    return res.json({ ...result, message: 'Image fill will stop after the product it is on. Filled images stay filled.' });
  } catch (e) { return fail(res, e); }
});
router.post('/image-finder/dvago-fill/review/apply', requirePerm('product.update'), async (req, res) => {
  try {
    const result = await finder.applyDvagoReview({
      approve: Array.isArray(req.body?.approve) ? req.body.approve : [],
      skip: Array.isArray(req.body?.skip) ? req.body.skip : [],
      userId: req.user?.id || null,
    });
    return res.json({
      ...result,
      message: `Review applied: ${result.counts.applied} image(s) applied, ${result.counts.skipped} skipped, ${result.counts.failed} failed.`,
    });
  } catch (e) { return fail(res, e); }
});

module.exports = router;
