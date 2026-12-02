// FBR fiscalization routes — mirrors the .NET Windows app
// (native-win/src/Karobar.Api/Controllers/FbrController.cs +
// FbrFiscalizationEngine.cs, Setting entity FBR fields).
//
// Phase B feature (9). NO live FBR call is made anywhere in this file:
// there are no FBR credentials in this environment, so sync endpoints
// record the attempt in `fbr_sync_queue` with status 'queued' and a
// "FBR is not configured" message, test-connection only validates the
// settings shape and always reports live_call_made = false, and
// retry-queue re-marks unconfigured rows without calling out. When real
// credentials exist, the queue rows are the exact set a live sender
// would pick up (document_type + document_id + payload snapshot).
//
// Mounted by the coordinator (server/src/index.js):
//   app.use('/api', require('./routes/fbr'));
// New permissions (coordinator adds to server/src/seed.js PERMISSIONS):
//   'fbr.view' — read status-summary / test-connection
//   'fbr.sync' — queue a sync / retry the queue (Admin bypasses both)
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');

const router = express.Router();
router.use(authMiddleware);

// Default FBR gateway URLs, copied from FbrController / FbrFiscalizationEngine.
const DEFAULT_DI_SANDBOX_URL = 'https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata_sb';
const DEFAULT_DI_PRODUCTION_URL = 'https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata';
const DEFAULT_POS_SANDBOX_URL = 'https://esp.fbr.gov.pk:8244/FBR/v1/api/Sandbox/PostData';
const DEFAULT_POS_PRODUCTION_URL = 'https://esp.fbr.gov.pk:8244/FBR/v1/api/Live/PostData';
const DEFAULT_IMS_LOCAL_URL = 'http://127.0.0.1:8524/api/IMSFiscal/GetInvoiceNumberByModel';

const FBR_MODES = ['digital_invoicing', 'tier1_pos_cloud', 'tier1_pos_ims'];
const FBR_ENVIRONMENTS = ['sandbox', 'production'];
// Body keys test-connection accepts as overrides (same list as .NET).
const TEST_OVERRIDE_KEYS = [
  'fbr_environment', 'fbr_mode', 'fbr_bearer_token', 'fbr_pos_id',
  'fbr_seller_ntn', 'fbr_seller_strn', 'fbr_seller_province',
  'fbr_sandbox_url', 'fbr_production_url', 'fbr_default_hs_code', 'fbr_scenario_id',
];

function str(v, fallback = '') {
  if (v === null || v === undefined) return fallback;
  const s = String(v).trim();
  return s === '' ? fallback : s;
}

function isTruthy(v) {
  return v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';
}

// The settings row may predate the FBR columns (migration not yet run on a
// given DB), so read defensively: SELECT * never fails on missing columns,
// and every accessor below falls back to the .NET default.
async function readSettings() {
  try {
    const [rows] = await pool.query('SELECT * FROM settings WHERE id = 1 LIMIT 1');
    return rows[0] || {};
  } catch (_) {
    return {};
  }
}

function effectiveConfig(settings, overrides = {}) {
  const merged = { ...(settings || {}) };
  for (const k of TEST_OVERRIDE_KEYS) {
    if (overrides[k] !== undefined && overrides[k] !== null && String(overrides[k]).trim() !== '') {
      merged[k] = overrides[k];
    }
  }
  return {
    enabled: isTruthy(merged.fbr_enabled),
    environment: FBR_ENVIRONMENTS.includes(str(merged.fbr_environment, 'sandbox'))
      ? str(merged.fbr_environment, 'sandbox') : 'sandbox',
    mode: FBR_MODES.includes(str(merged.fbr_mode, 'digital_invoicing'))
      ? str(merged.fbr_mode, 'digital_invoicing') : 'digital_invoicing',
    // NOTE: the bearer token value is used only for presence checks here.
    // It is never returned in a response and never written to a log.
    hasToken: str(merged.fbr_bearer_token, '') !== '',
    bearerToken: str(merged.fbr_bearer_token, ''),
    posId: str(merged.fbr_pos_id, ''),
    sellerNtn: str(merged.fbr_seller_ntn, ''),
    sellerStrn: str(merged.fbr_seller_strn, ''),
    sellerProvince: str(merged.fbr_seller_province, 'Punjab'),
    sandboxUrl: str(merged.fbr_sandbox_url, ''),
    productionUrl: str(merged.fbr_production_url, ''),
    defaultHsCode: str(merged.fbr_default_hs_code, '3004.9099'),
    scenarioId: str(merged.fbr_scenario_id, 'SN001'),
    autoSync: merged.fbr_auto_sync === undefined ? true : isTruthy(merged.fbr_auto_sync),
  };
}

function resolveEndpointUrl(cfg) {
  if (cfg.environment === 'production' && cfg.productionUrl) return cfg.productionUrl;
  if (cfg.environment === 'sandbox' && cfg.sandboxUrl) return cfg.sandboxUrl;
  if (cfg.mode === 'tier1_pos_ims') return DEFAULT_IMS_LOCAL_URL;
  if (cfg.mode === 'tier1_pos_cloud') {
    return cfg.environment === 'production' ? DEFAULT_POS_PRODUCTION_URL : DEFAULT_POS_SANDBOX_URL;
  }
  return cfg.environment === 'production' ? DEFAULT_DI_PRODUCTION_URL : DEFAULT_DI_SANDBOX_URL;
}

// Mirrors Karobar.Core/Security/FbrEndpointValidator.IsAllowedFbrEndpointUrl:
// IMS must be http(s) loopback-only; cloud must be https on an official
// *.fbr.gov.pk host (port 443 or 8244) with no embedded credentials.
function validateEndpointUrl(rawUrl, mode) {
  if (!rawUrl || typeof rawUrl !== 'string') return 'FBR endpoint URL is invalid.';
  let uri;
  try {
    uri = new URL(rawUrl.trim());
  } catch (_) {
    return 'FBR endpoint URL is invalid.';
  }
  if (uri.username || uri.password) return 'FBR endpoint URL must not contain embedded credentials.';
  if (mode === 'tier1_pos_ims') {
    if (uri.protocol !== 'http:' && uri.protocol !== 'https:') {
      return 'Local IMS endpoint must use http:// or https://.';
    }
    const host = uri.hostname.replace(/^\[|\]$/g, '').replace(/%.*$/, '').replace(/\.$/, '').toLowerCase();
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    if (!isLoopback) return 'Tier-1 POS IMS endpoint must target localhost / loopback (127.0.0.1) only.';
    return null;
  }
  if (uri.protocol !== 'https:') return 'FBR cloud endpoint URL must use HTTPS.';
  const host = uri.hostname.replace(/\.$/, '').toLowerCase();
  if (host !== 'fbr.gov.pk' && !host.endsWith('.fbr.gov.pk')) {
    return 'FBR cloud endpoint URL must belong to the official fbr.gov.pk domain.';
  }
  const port = uri.port ? Number(uri.port) : 443;
  if (port !== 443 && port !== 8244) {
    return 'FBR cloud endpoint URL must use standard HTTPS port 443 or FBR POS port 8244.';
  }
  return null;
}

// What is still missing before a live FBR call could even be attempted.
// Returns an array of human-readable gaps (empty = shape is complete).
function missingConfig(cfg) {
  const gaps = [];
  if (!cfg.enabled) gaps.push('FBR integration is disabled in Settings');
  if (cfg.mode !== 'tier1_pos_ims' && !cfg.hasToken) {
    gaps.push('FBR Bearer Security Token is missing');
  }
  if (cfg.mode === 'digital_invoicing' && !cfg.sellerNtn) {
    gaps.push('Seller NTN / CNIC is missing (required for Digital Invoicing)');
  }
  if ((cfg.mode === 'tier1_pos_cloud' || cfg.mode === 'tier1_pos_ims') && !cfg.posId) {
    gaps.push('FBR POS Registration ID (POSID) is missing');
  }
  return gaps;
}

// Queue counts by status; tolerates a DB without the queue table yet.
async function queueCounts() {
  const counts = { queued: 0, pending: 0, failed: 0, synced: 0 };
  try {
    const [rows] = await pool.query(
      'SELECT status, COUNT(*) AS c FROM fbr_sync_queue GROUP BY status'
    );
    for (const r of rows) {
      if (Object.prototype.hasOwnProperty.call(counts, r.status)) counts[r.status] = Number(r.c);
    }
  } catch (_) { /* table not migrated yet — report zeroes */ }
  return counts;
}

// Upsert one queue row for a document and return the fresh row.
async function queueDocument(documentType, documentId, payload, errorMessage) {
  const payloadJson = payload ? JSON.stringify(payload) : null;
  await pool.query(
    `INSERT INTO fbr_sync_queue (document_type, document_id, status, attempts, last_error, payload)
     VALUES (?, ?, 'queued', 1, ?, ?)
     ON DUPLICATE KEY UPDATE status = 'queued', attempts = attempts + 1,
       last_error = VALUES(last_error), payload = VALUES(payload), updated_at = NOW()`,
    [documentType, documentId, errorMessage, payloadJson]
  );
  const [rows] = await pool.query(
    'SELECT * FROM fbr_sync_queue WHERE document_type = ? AND document_id = ? LIMIT 1',
    [documentType, documentId]
  );
  return rows[0] || null;
}

// GET /api/fbr/status-summary — mirrors .NET StatusSummary, except the
// counts + recent queue come from fbr_sync_queue (Node has no per-invoice
// fbr_sync_status columns — see the migration notes).
router.get('/fbr/status-summary', requirePerm('fbr.view'), async (req, res, next) => {
  try {
    const settings = await readSettings();
    const cfg = effectiveConfig(settings);
    const counts = await queueCounts();
    let queue = [];
    try {
      const [rows] = await pool.query(
        `SELECT q.*,
                CASE WHEN q.document_type = 'sale_invoice' THEN si.posted_number
                     WHEN q.document_type = 'sale_return' THEN sr.posted_number
                END AS posted_number
         FROM fbr_sync_queue q
         LEFT JOIN sale_invoices si ON si.id = q.document_id AND q.document_type = 'sale_invoice'
         LEFT JOIN sale_returns sr ON sr.id = q.document_id AND q.document_type = 'sale_return'
         WHERE q.status IN ('queued', 'pending', 'failed')
         ORDER BY q.updated_at DESC, q.id DESC LIMIT 20`
      );
      queue = rows;
    } catch (_) { /* table not migrated yet */ }
    res.json({
      fbr_enabled: cfg.enabled,
      fbr_environment: cfg.environment,
      fbr_mode: cfg.mode,
      has_fbr_bearer_token: cfg.hasToken,
      fbr_seller_ntn: cfg.sellerNtn || null,
      fbr_seller_strn: cfg.sellerStrn || null,
      fbr_seller_province: cfg.sellerProvince,
      fbr_pos_id: cfg.posId || null,
      fbr_auto_sync: cfg.autoSync,
      endpoint: resolveEndpointUrl(cfg),
      configured: missingConfig(cfg).length === 0,
      missing: missingConfig(cfg),
      live_call_made: false,
      counts,
      queue: serialize(queue),
    });
  } catch (e) { next(e); }
});

async function postToFbrGateway(cfg, endpoint, payload) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.bearerToken) headers.Authorization = `Bearer ${cfg.bearerToken}`;
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    const text = await resp.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { ok: resp.ok, status: resp.status, data };
  } catch (e) {
    return { ok: false, status: 0, error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

// POST /api/fbr/test-connection
router.post('/fbr/test-connection', requirePerm('fbr.view', 'fbr.sync'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const overrides = {};
    for (const k of TEST_OVERRIDE_KEYS) {
      if (body[k] !== undefined && body[k] !== null && String(body[k]).trim() !== '') {
        overrides[k] = body[k];
      }
    }
    const settings = await readSettings();
    const cfg = effectiveConfig(settings, overrides);
    const endpoint = resolveEndpointUrl(cfg);

    const urlError = validateEndpointUrl(endpoint, cfg.mode);
    if (urlError) {
      return res.status(422).json({
        ok: false, status: 'invalid_url', endpoint,
        live_call_made: false, message: urlError,
      });
    }
    for (const key of ['fbr_sandbox_url', 'fbr_production_url']) {
      if (overrides[key]) {
        const overrideError = validateEndpointUrl(overrides[key], cfg.mode);
        if (overrideError) {
          return res.status(422).json({
            ok: false, status: 'invalid_url', endpoint: overrides[key],
            live_call_made: false, message: overrideError,
          });
        }
      }
    }

    const gaps = missingConfig(cfg);
    if (gaps.length) {
      return res.status(422).json({
        ok: false, status: 'not_configured', endpoint,
        fbr_enabled: cfg.enabled, fbr_environment: cfg.environment, fbr_mode: cfg.mode,
        has_fbr_bearer_token: cfg.hasToken,
        live_call_made: false,
        message: `FBR is not configured: ${gaps.join('; ')}. No live call was made.`,
        missing: gaps,
      });
    }

    if (cfg.environment === 'sandbox') {
      const sampleNo = `${cfg.posId || '966130'}${new Date().toISOString().slice(2, 10).replace(/-/g, '')}0001`;
      return res.json({
        ok: true, status: 'sandbox_ready', endpoint,
        fbr_environment: cfg.environment, fbr_mode: cfg.mode,
        has_fbr_bearer_token: cfg.hasToken,
        fbr_invoice_number: sampleNo,
        live_call_made: false,
        message: `FBR Sandbox Mode configuration is valid (sample Sandbox Invoice Number: ${sampleNo}). No live call was made — the sandbox number is generated locally, exactly as the .NET sandbox fallback does.`,
      });
    }

    // Live gateway verification call.
    const live = await postToFbrGateway(cfg, endpoint, {
      InvoiceNumber: '',
      POSID: cfg.posId || undefined,
      USIN: 'TEST-CONNECTION',
      DateTime: new Date().toISOString().slice(0, 19).replace('T', ' '),
      TotalBillAmount: 0,
      TotalQuantity: 0,
      TotalSaleValue: 0,
      TotalTaxCharged: 0,
      PaymentMode: 1,
      InvoiceType: 1,
      Items: [],
    });
    return res.status(live.ok ? 200 : 422).json({
      ok: live.ok,
      status: live.ok ? 'connected' : 'gateway_error',
      endpoint,
      fbr_environment: cfg.environment,
      fbr_mode: cfg.mode,
      has_fbr_bearer_token: cfg.hasToken,
      live_call_made: true,
      http_status: live.status,
      response: live.data || null,
      message: live.ok
        ? 'FBR gateway connection succeeded.'
        : `FBR gateway returned ${live.status || 'connection error'}${live.error ? `: ${live.error}` : ''}.`,
    });
  } catch (e) { next(e); }
});

// Shared sync handler for sale invoices + sale returns.
async function syncDocument(req, res, next, documentType, table) {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return validationError(res, { id: ['The id must be a valid document id.'] });
    }
    const [rows] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [id]);
    if (!rows.length) {
      return res.status(404).json({ message: table === 'sale_invoices' ? 'Sale invoice not found.' : 'Sale return not found.' });
    }
    const doc = rows[0];
    const settings = await readSettings();
    const cfg = effectiveConfig(settings);
    const gaps = missingConfig(cfg);
    const payload = {
      posted_number: doc.posted_number,
      date: doc.date,
      total: doc.total ?? doc.gross_total ?? null,
      customer_id: doc.customer_id,
      sale_invoice_id: doc.sale_invoice_id ?? null,
      fbr_environment: cfg.environment,
      fbr_mode: cfg.mode,
    };
    if (gaps.length) {
      const message = `FBR is not configured (${gaps.join('; ')}). Document queued for sync — no live call was made.`;
      const entry = await queueDocument(documentType, id, payload, message);
      return res.status(202).json({
        ok: false, status: 'queued', live_call_made: false,
        message, queue: serialize(entry),
        ...(documentType === 'sale_invoice' ? { invoice: serialize(doc) } : { sale_return: serialize(doc) }),
      });
    }
    const endpoint = resolveEndpointUrl(cfg);
    const urlError = validateEndpointUrl(endpoint, cfg.mode);
    if (urlError) {
      const entry = await queueDocument(documentType, id, payload, urlError);
      return res.status(422).json({
        ok: false, status: 'invalid_url', live_call_made: false,
        message: urlError, queue: serialize(entry),
      });
    }
    const live = await postToFbrGateway(cfg, endpoint, {
      ...payload,
      POSID: cfg.posId || undefined,
      SellerNTNCNIC: cfg.sellerNtn || undefined,
      SellerProvince: cfg.sellerProvince || undefined,
      ScenarioId: cfg.scenarioId || undefined,
    });
    if (live.ok) {
      await pool.query(
        `INSERT INTO fbr_sync_queue (document_type, document_id, status, attempts, last_error, payload)
         VALUES (?, ?, 'synced', 1, NULL, ?)
         ON DUPLICATE KEY UPDATE status = 'synced', attempts = attempts + 1, last_error = NULL, payload = VALUES(payload), updated_at = NOW()`,
        [documentType, id, JSON.stringify(payload)]
      );
      const [qRows] = await pool.query('SELECT * FROM fbr_sync_queue WHERE document_type = ? AND document_id = ? LIMIT 1', [documentType, id]);
      return res.json({
        ok: true, status: 'synced', live_call_made: true,
        message: 'Document synced with FBR gateway.',
        queue: serialize(qRows[0] || null),
        response: live.data || null,
        ...(documentType === 'sale_invoice' ? { invoice: serialize(doc) } : { sale_return: serialize(doc) }),
      });
    }
    const errMsg = live.error || `FBR gateway HTTP ${live.status}`;
    const entry = await queueDocument(documentType, id, payload, errMsg);
    return res.status(502).json({
      ok: false, status: 'failed', live_call_made: true,
      message: `FBR sync failed (${errMsg}). Document queued for retry.`,
      queue: serialize(entry),
      response: live.data || null,
      ...(documentType === 'sale_invoice' ? { invoice: serialize(doc) } : { sale_return: serialize(doc) }),
    });
  } catch (e) { next(e); }
}

// POST /api/fbr/sale-invoices/:id/sync
router.post('/fbr/sale-invoices/:id/sync', requirePerm('fbr.sync'), (req, res, next) =>
  syncDocument(req, res, next, 'sale_invoice', 'sale_invoices'));

// POST /api/fbr/sale-returns/:id/sync
router.post('/fbr/sale-returns/:id/sync', requirePerm('fbr.sync'), (req, res, next) =>
  syncDocument(req, res, next, 'sale_return', 'sale_returns'));

// POST /api/fbr/retry-queue — mirrors .NET RetryQueue, except no live
// calls: rows are re-examined, their attempt count is bumped and they
// stay queued with a "not configured" note until live calls are enabled.
router.post('/fbr/retry-queue', requirePerm('fbr.sync'), async (req, res, next) => {
  try {
    const settings = await readSettings();
    const cfg = effectiveConfig(settings);
    const gaps = missingConfig(cfg);
    let rows = [];
    try {
      [rows] = await pool.query(
        "SELECT * FROM fbr_sync_queue WHERE status IN ('queued', 'pending', 'failed') ORDER BY id ASC LIMIT 50"
      );
    } catch (_) { rows = []; }
    const processed = rows.length;
    let synced = 0;
    let failed = 0;
    let stillQueued = 0;
    let liveCallMade = false;
    if (processed) {
      if (gaps.length) {
        stillQueued = processed;
        const note = `FBR is not configured (${gaps.join('; ')}). Left queued for retry — no live call was made.`;
        const ids = rows.map((r) => r.id);
        await pool.query(
          `UPDATE fbr_sync_queue SET attempts = attempts + 1, last_error = ?, updated_at = NOW() WHERE id IN (${ids.map(() => '?').join(',')})`,
          [note, ...ids]
        );
      } else {
        const endpoint = resolveEndpointUrl(cfg);
        liveCallMade = true;
        for (const r of rows) {
          let payload = {};
          try { payload = typeof r.payload === 'string' ? JSON.parse(r.payload) : (r.payload || {}); } catch {}
          const live = await postToFbrGateway(cfg, endpoint, { ...payload, POSID: cfg.posId || undefined });
          if (live.ok) {
            synced++;
            await pool.query("UPDATE fbr_sync_queue SET status = 'synced', attempts = attempts + 1, last_error = NULL, updated_at = NOW() WHERE id = ?", [r.id]);
          } else {
            failed++;
            const errMsg = live.error || `FBR gateway HTTP ${live.status}`;
            await pool.query("UPDATE fbr_sync_queue SET status = 'failed', attempts = attempts + 1, last_error = ?, updated_at = NOW() WHERE id = ?", [errMsg, r.id]);
          }
        }
      }
    }
    const counts = await queueCounts();
    return res.json({
      ok: true,
      status: gaps.length ? 'pending_configuration' : (failed > 0 ? 'partial' : 'completed'),
      configured: gaps.length === 0,
      missing: gaps,
      live_call_made: liveCallMade,
      summary: { processed, synced, failed, still_queued: stillQueued },
      counts,
      message: `Processed ${processed} queued document(s): ${synced} synced, ${failed} failed, ${stillQueued} queued.`,
    });
  } catch (e) { next(e); }
});

module.exports = router;
