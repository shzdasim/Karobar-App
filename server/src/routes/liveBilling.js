// Live billing API (multi-terminal Phase 1E).
//
// GET /api/live-billing/recent?since=<seq>&limit=<n>
//   Outbox events ascending by seq. With `since`: everything after it
//   (reconnect backfill). Without: the most recent `limit`.
// GET /api/live-billing/totals
//   Per-terminal + shop day totals from today's invoice/return rows.
//
// Both require live-billing.view (Admin bypasses via can()). Events
// carry amounts — oversight data cashiers don't get by default.
// The realtime stream is /ws/live-billing (services/liveBillingWs.js),
// same permission. Works identically in standalone mode (owner sales
// ticker, terminal NULL = "This PC") and server mode.
const express = require('express');
const { authMiddleware, requirePerm } = require('../auth');
const { recentEvents, dayTotals } = require('../services/liveBilling');

const router = express.Router();
router.use(authMiddleware);

router.get('/live-billing/recent', requirePerm('live-billing.view'), async (req, res, next) => {
  try {
    const sinceRaw = req.query.since;
    const since = sinceRaw === undefined || sinceRaw === '' ? null : Number(sinceRaw);
    if (since !== null && (!Number.isFinite(since) || since < 0)) {
      return res.status(422).json({ message: 'since must be a non-negative event sequence.' });
    }
    const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    res.json(await recentEvents({ since, limit }));
  } catch (e) { next(e); }
});

router.get('/live-billing/totals', requirePerm('live-billing.view'), async (req, res, next) => {
  try {
    res.json(await dayTotals());
  } catch (e) { next(e); }
});

module.exports = router;
