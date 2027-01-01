// Distribution Module 5 API (2026-12-27): add-on status card data,
// start-empty trial, setup wizard state, start-empty counts,
// Help & Training (EN/Urdu), go-live checklist, export own data.
// Mounted at /api. Trial/wizard writes need setting.update (owner);
// help is readable by any logged-in user. No sample data anywhere:
// counts are the customer's own rows (the necessary Walk-In counter
// default is a system row, not sample data, and is not counted as
// the customer's own customer), empty lists stay empty.
const express = require('express');
const crypto = require('crypto');
const { pool } = require('../db');
const { serialize } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const dist = require('../services/distribution');
const m5 = require('../services/distributionModule5');
const { maskKey } = require('../services/licenseVerifier');

const router = express.Router();
router.use('/distribution', authMiddleware);
router.use(async (req, res, next) => {
  try { await m5.ensureModule5Schema(); } catch (_) { /* migrator backstop */ }
  next();
});

async function countOf(table, where = '') {
  try {
    const [[row]] = await pool.query(`SELECT COUNT(*) AS n FROM ${table} ${where}`);
    return Number(row.n || 0);
  } catch (_) { return 0; }
}

async function ownDataCounts() {
  const [towns, salesmen, companies, customers, products, claims,
    saleInvoices, purchaseInvoices, suppliers, gatepasses, schemes] = await Promise.all([
    countOf('distribution_towns'), countOf('distribution_salesmen'),
    countOf('distribution_companies'),
    countOf('customers', "WHERE NOT (LOWER(TRIM(name)) LIKE '%walk%in%')"),
    countOf('products'), countOf('distribution_claims'),
    countOf('sale_invoices'), countOf('purchase_invoices'),
    countOf('suppliers'), countOf('distribution_gatepasses'),
    countOf('distribution_scheme_declarations'),
  ]);
  return {
    towns, salesmen, companies, customers, products, claims,
    sale_invoices: saleInvoices, purchase_invoices: purchaseInvoices,
    suppliers, gatepasses, schemes,
    // By design, always: Karobar ships no sample/demo rows.
    preloaded_sample_data: 'none',
  };
}

async function setupPayload() {
  const s = await dist.loadSettingsRow().catch(() => ({}));
  const setup = m5.parseSetupState(s.distribution_setup_state);
  const counts = await ownDataCounts();
  const done = {
    business_mode: setup.completed.includes('business_mode')
      || ['distribution', 'both'].includes(s.business_mode),
    towns_salesmen: counts.towns > 0 || counts.salesmen > 0,
    companies: counts.companies > 0,
    customer_types: counts.customers > 0,
    opening_balances: setup.completed.includes('opening_balances'),
    done: setup.completed.includes('done'),
  };
  const steps = m5.WIZARD_STEPS.map((step) => ({
    ...step,
    status: done[step.id] ? 'done'
      : setup.skipped.includes(step.id) ? 'skipped' : 'todo',
  }));
  return {
    setup, steps, counts,
    progress: { done: steps.filter((x) => x.status === 'done').length, of: steps.length },
  };
}

// GET /api/distribution/module5/status — add-on card + trial + counts.
router.get('/distribution/module5/status', async (req, res, next) => {
  try {
    const state = await m5.addonStateFor(pool);
    const ctx = await dist.distributionContext().catch(() => ({}));
    let licenceMasked = null;
    let tier = null;
    try {
      const [rows] = await pool.query('SELECT * FROM licenses ORDER BY id DESC LIMIT 1');
      if (rows[0]) {
        licenceMasked = maskKey(rows[0].license_key);
        const payload = m5.parsePayload(rows[0]);
        tier = payload?.tier || payload?.edition || null;
      }
    } catch (_) { /* no licences table yet */ }
    const { counts, progress } = await setupPayload();
    res.json(serialize({
      ...state,
      business_mode: ctx.business_mode || 'retail',
      licence_masked: licenceMasked,
      tier,
      whatsapp_request_link: m5.whatsappRequestLink(state, { licenceMasked }),
      counts, setup_progress: progress,
    }));
  } catch (e) { next(e); }
});

// POST /api/distribution/module5/trial/start — 30 days, no sample data,
// own data. One trial per install; never resets or seeds anything.
router.post('/distribution/module5/trial/start',
  requirePerm('setting.update'), async (req, res, next) => {
    try {
      const state = await m5.addonStateFor(pool);
      if (state.status === 'active' || state.status === 'grandfathered') {
        return res.status(422).json({
          message: 'Distribution is already active on your licence. No trial is needed.',
          code: 'addon_already_active',
        });
      }
      if (state.status === 'trial') {
        return res.json(serialize({ ok: true, already_running: true, ...state }));
      }
      const s = await dist.loadSettingsRow().catch(() => ({}));
      if (Number(s.distribution_trial_used || 0) === 1 || s.distribution_trial_ends_at) {
        return res.status(422).json({
          message: 'The free trial has already been used on this shop. Your data is safe — enter a licence key to continue with the same data.',
          code: 'trial_already_used',
        });
      }
      const mode = ['distribution', 'both'].includes(req.body?.business_mode)
        ? req.body.business_mode : 'both';
      const now = new Date();
      const ends = new Date(now.getTime() + m5.TRIAL_DAYS * 86400000);
      await pool.query(
        `UPDATE settings SET distribution_trial_started_at = ?,
           distribution_trial_ends_at = ?, distribution_trial_used = 1,
           business_mode = ?, sale_system = ? WHERE id = 1`,
        [now.toISOString(), ends.toISOString(), mode,
          dist.saleSystemFromBusinessMode(mode)]);
      const after = await m5.addonStateFor(pool);
      const counts = await ownDataCounts();
      return res.status(201).json(serialize({
        ok: true, ...after, business_mode: mode, counts,
        message: 'Trial started — no sample data, only the Walk-In counter default. Enter or import your own data. Buying keeps this same data.',
      }));
    } catch (e) { return next(e); }
  });

// GET/POST setup wizard state: skip / save-later / resume.
router.get('/distribution/module5/setup', async (req, res, next) => {
  try { res.json(serialize(await setupPayload())); } catch (e) { next(e); }
});
router.post('/distribution/module5/setup',
  requirePerm('setting.update'), async (req, res, next) => {
    try {
      const s = await dist.loadSettingsRow().catch(() => ({}));
      const current = m5.parseSetupState(s.distribution_setup_state);
      const nextState = m5.parseSetupState({
        step: req.body?.step ?? current.step,
        completed: req.body?.completed ?? current.completed,
        skipped: req.body?.skipped ?? current.skipped,
        updated_at: new Date().toISOString(),
      });
      await pool.query('UPDATE settings SET distribution_setup_state = ? WHERE id = 1',
        [JSON.stringify(nextState)]);
      res.json(serialize(await setupPayload()));
    } catch (e) { next(e); }
  });

// GET help topics (EN/Urdu search) + one article.
router.get('/distribution/module5/help', async (req, res, next) => {
  try {
    const state = await m5.addonStateFor(pool);
    res.json(serialize({
      support_first_question: 'Is the Distribution add-on on your licence?',
      support_first_question_ur: 'کیا ڈسٹری بیوشن ایڈ آن آپ کے لائسنس پر ہے؟',
      addon_status: state.status,
      help_language: state.help_language,
      topics: m5.searchHelp(req.query.q || ''),
    }));
  } catch (e) { next(e); }
});
router.get('/distribution/module5/help/:id', async (req, res, next) => {
  try {
    const topic = m5.HELP_TOPICS.find((t) => t.id === req.params.id);
    if (!topic) return res.status(404).json({ message: 'Help topic not found.' });
    return res.json(serialize(topic));
  } catch (e) { return next(e); }
});

// GET go-live checklist with live done/todo from own data.
router.get('/distribution/module5/go-live', async (req, res, next) => {
  try {
    const state = await m5.addonStateFor(pool);
    const { setup, counts } = await setupPayload();
    const s = await dist.loadSettingsRow().catch(() => ({}));
    const auto = {
      addon_active: state.can_write,
      business_mode: ['distribution', 'both'].includes(s.business_mode),
      masters: counts.towns > 0 && counts.companies > 0,
      customers: counts.customers > 0,
      products: counts.products > 0,
      opening_balances: setup.completed.includes('opening_balances'),
      schemes: counts.schemes > 0,
    };
    const items = m5.GO_LIVE_ITEMS.map((item) => ({
      ...item,
      status: auto[item.id] === true ? 'done'
        : auto[item.id] === false ? 'todo' : 'check',
    }));
    res.json(serialize({
      items,
      done: items.filter((i) => i.status === 'done').length,
      of: items.length, counts, addon_status: state.status,
    }));
  } catch (e) { next(e); }
});

// GET export own data — always allowed (trial expiry / read-only
// included). JSON download of the customer's own rows + a hash so
// trial→buy identity can be proven.
router.get('/distribution/module5/export', async (req, res, next) => {
  try {
    const tables = [
      'distribution_towns', 'distribution_areas', 'distribution_salesmen',
      'distribution_companies', 'customers', 'suppliers', 'products',
      'sale_invoices', 'purchase_invoices', 'distribution_claims',
      'distribution_gatepasses', 'distribution_scheme_declarations',
    ];
    const data = {};
    for (const table of tables) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const [rows] = await pool.query(`SELECT * FROM ${table} ORDER BY id`);
        data[table] = rows;
      } catch (_) { data[table] = []; }
    }
    const counts = Object.fromEntries(
      Object.entries(data).map(([k, v]) => [k, v.length]));
    const hash = crypto.createHash('sha256')
      .update(JSON.stringify(data)).digest('hex');
    res.set('Content-Disposition',
      'attachment; filename="karobar-my-distribution-data.json"');
    res.json({ exported_at: new Date().toISOString(), counts, sha256: hash, data });
  } catch (e) { next(e); }
});

module.exports = router;
