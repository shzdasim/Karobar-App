// FBR fiscalization routes — Digital Invoicing (DI) API v1.12 plus the
// Tier-1 POS modes (cloud / local IMS) carried over from the .NET app.
//
// DI payload building, arithmetic validation and gateway-response parsing
// live in services/fbrDi.js (pure, unit-tested with a mocked gateway).
// This file owns: config, endpoint resolution/validation, the sync queue,
// per-document FBR columns, idempotency, and the HTTP endpoints.
//
// Idempotency / concurrency:
//   - A document that already has fbr_invoice_number is NEVER posted
//     again; sync returns the stored number (already_synced).
//   - fbr_sync_queue is unique per (document_type, document_id).
//   - A sync claims the queue row (status 'syncing', optimistic update on
//     status+updated_at); a concurrent sync for the same document gets
//     409 in_progress instead of double-posting. A 'syncing' claim older
//     than 5 minutes is treated as crashed and can be re-claimed.
//   - Retry rebuilds the payload from the live document (never replays a
//     stale stored snapshot), so fixing a product HS code / customer NTN
//     and retrying actually changes what is sent.
//
// Returns sync as DI 'Debit Note' with invoiceRefNo = the original
// invoice's FBR number (180-day cap enforced in fbrDi). There is no FBR
// cancel API: POST /fbr/sale-invoices/:id/cancel returns guidance only
// (cancel in IRIS within 72 hours; after that, a debit/credit note).
//
// Mounted by server/src/index.js: app.use('/api', require('./routes/fbr'));
// Permissions: 'fbr.view' (status/test), 'fbr.sync' (sync/validate/retry).
const express = require('express');
const { pool } = require('../db');
const { serialize, validationError } = require('../helpers');
const { authMiddleware, requirePerm } = require('../auth');
const { buildDiPayload, parseFbrResponse } = require('../services/fbrDi');

const router = express.Router();
router.use(authMiddleware);

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';

// Default FBR gateway URLs.
const DEFAULT_DI_SANDBOX_URL = 'https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata_sb';
const DEFAULT_DI_PRODUCTION_URL = 'https://gw.fbr.gov.pk/di_data/v1/di/postinvoicedata';
const DEFAULT_DI_VALIDATE_SANDBOX_URL = 'https://gw.fbr.gov.pk/di_data/v1/di/validateinvoicedata_sb';
const DEFAULT_DI_VALIDATE_PRODUCTION_URL = 'https://gw.fbr.gov.pk/di_data/v1/di/validateinvoicedata';
const DEFAULT_POS_SANDBOX_URL = 'https://esp.fbr.gov.pk:8244/FBR/v1/api/Sandbox/PostData';
const DEFAULT_POS_PRODUCTION_URL = 'https://esp.fbr.gov.pk:8244/FBR/v1/api/Live/PostData';
const DEFAULT_IMS_LOCAL_URL = 'http://127.0.0.1:8524/api/IMSFiscal/GetInvoiceNumberByModel';

const FBR_MODES = ['digital_invoicing', 'tier1_pos_cloud', 'tier1_pos_ims'];
const FBR_ENVIRONMENTS = ['sandbox', 'production'];
const TEST_OVERRIDE_KEYS = [
  'fbr_environment', 'fbr_mode', 'fbr_bearer_token', 'fbr_pos_id',
  'fbr_seller_ntn', 'fbr_seller_strn', 'fbr_seller_province',
  'fbr_sandbox_url', 'fbr_production_url', 'fbr_default_hs_code', 'fbr_scenario_id',
  'fbr_default_sale_type', 'fbr_default_rate', 'fbr_default_uom',
  'fbr_default_buyer_province', 'fbr_default_buyer_registration_type',
];
const SYNCING_STALE_MS = 5 * 60 * 1000;

function str(v, fallback = '') {
  if (v === null || v === undefined) return fallback;
  const s = String(v).trim();
  return s === '' ? fallback : s;
}

function isTruthy(v) {
  return v === true || v === 1 || v === '1' || String(v).toLowerCase() === 'true';
}

function nowDb() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

// ---------------------------------------------------------------------------
// Runtime schema ensure (backstop for DBs the migrator has not touched;
// canonical DDL is in server/schema*.sql + migrations 2026-12-13-fbr-di).
// ---------------------------------------------------------------------------
const FBR_DOC_COLUMNS = [
  ['fbr_invoice_number', 'VARCHAR(255) NULL'],
  ['fbr_item_numbers', 'TEXT NULL'],
  ['fbr_status', 'VARCHAR(50) NULL'],
  ['fbr_error', 'TEXT NULL'],
  ['fbr_synced_at', isSqlite ? 'TEXT NULL' : 'DATETIME NULL'],
  ['fbr_response', 'TEXT NULL'],
];
const FBR_TABLE_COLUMNS = {
  products: [
    ['hs_code', 'VARCHAR(50) NULL'],
    ['fbr_sale_type', 'VARCHAR(255) NULL'],
    ['fbr_rate', 'VARCHAR(50) NULL'],
    ['fbr_uom', 'VARCHAR(100) NULL'],
  ],
  settings: [
    ['fbr_default_sale_type', "VARCHAR(255) NOT NULL DEFAULT 'Goods at standard rate (default)'"],
    ['fbr_default_rate', "VARCHAR(50) NOT NULL DEFAULT '18%'"],
    ['fbr_default_uom', "VARCHAR(100) NOT NULL DEFAULT 'Numbers, pieces, units'"],
    ['fbr_default_buyer_province', 'VARCHAR(255) NULL'],
    ['fbr_default_buyer_registration_type', 'VARCHAR(50) NULL'],
  ],
  sale_invoices: FBR_DOC_COLUMNS,
  sale_returns: FBR_DOC_COLUMNS,
  fbr_sync_queue: [
    ['fbr_invoice_number', 'VARCHAR(255) NULL'],
    ['response', 'TEXT NULL'],
    ['synced_at', isSqlite ? 'TEXT NULL' : 'DATETIME NULL'],
  ],
};

let ensurePromise = null;
function ensureFbrSchema() {
  if (!ensurePromise) {
    ensurePromise = (async () => {
      // Queue table itself (older DBs may predate the FBR migration).
      await pool.query(isSqlite
        ? `CREATE TABLE IF NOT EXISTS fbr_sync_queue (
             id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
             document_type VARCHAR(255) NOT NULL,
             document_id INTEGER NOT NULL,
             status VARCHAR(255) NOT NULL DEFAULT 'queued',
             attempts INTEGER NOT NULL DEFAULT 0,
             last_error TEXT NULL,
             payload TEXT NULL,
             fbr_invoice_number VARCHAR(255) NULL,
             response TEXT NULL,
             synced_at TEXT NULL,
             created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
           )`
        : `CREATE TABLE IF NOT EXISTS fbr_sync_queue (
             id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
             document_type VARCHAR(255) NOT NULL,
             document_id BIGINT UNSIGNED NOT NULL,
             status VARCHAR(255) NOT NULL DEFAULT 'queued',
             attempts INT NOT NULL DEFAULT 0,
             last_error TEXT NULL,
             payload JSON NULL,
             fbr_invoice_number VARCHAR(255) NULL,
             response TEXT NULL,
             synced_at DATETIME NULL,
             created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
             UNIQUE KEY fbr_sync_queue_document_unique (document_type, document_id),
             KEY fbr_sync_queue_status_index (status)
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
      if (isSqlite) {
        await pool.query(
          'CREATE UNIQUE INDEX IF NOT EXISTS fbr_sync_queue_document_unique ON fbr_sync_queue ("document_type", "document_id")'
        );
      }
      for (const [table, columns] of Object.entries(FBR_TABLE_COLUMNS)) {
        let existing;
        try {
          const [cols] = await pool.query(`SHOW COLUMNS FROM ${table}`);
          existing = new Set(cols.map((c) => c.Field));
        } catch (_) {
          continue; // table absent on this DB — nothing to extend
        }
        for (const [col, def] of columns) {
          if (existing.has(col)) continue;
          try {
            await pool.query(`ALTER TABLE ${table} ADD COLUMN \`${col}\` ${def}`);
            existing.add(col);
          } catch (_) { /* raced another ensure / restricted ALTER */ }
        }
      }
    })().catch((e) => {
      ensurePromise = null; // allow a later call to retry
      throw e;
    });
  }
  return ensurePromise;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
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
    // The bearer token value is used only for the Authorization header.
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
    defaultSaleType: str(merged.fbr_default_sale_type, ''),
    defaultRate: str(merged.fbr_default_rate, ''),
    defaultUom: str(merged.fbr_default_uom, ''),
    defaultBuyerProvince: str(merged.fbr_default_buyer_province, ''),
    defaultBuyerRegistrationType: str(merged.fbr_default_buyer_registration_type, ''),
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

// DI validate endpoint: derive from the configured post URL when it has
// the standard shape, else the official default for the environment.
function resolveValidateUrl(cfg) {
  const post = resolveEndpointUrl(cfg);
  if (/postinvoicedata(_sb)?\/?$/i.test(post)) {
    return post.replace(/postinvoicedata(_sb)?(\/?)$/i, 'validateinvoicedata$1$2');
  }
  return cfg.environment === 'production'
    ? DEFAULT_DI_VALIDATE_PRODUCTION_URL : DEFAULT_DI_VALIDATE_SANDBOX_URL;
}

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

// What is still missing before a live FBR call could be attempted.
// posId is the effective POS id (per-terminal when known, else shop-wide).
function missingConfig(cfg, posId) {
  const gaps = [];
  if (!cfg.enabled) gaps.push('FBR integration is disabled in Settings');
  if (cfg.mode !== 'tier1_pos_ims' && !cfg.hasToken) {
    gaps.push('FBR Bearer Security Token is missing');
  }
  if (cfg.mode === 'digital_invoicing' && !cfg.sellerNtn) {
    gaps.push('Seller NTN / CNIC is missing (required for Digital Invoicing)');
  }
  if ((cfg.mode === 'tier1_pos_cloud' || cfg.mode === 'tier1_pos_ims')
    && !str(posId === undefined ? cfg.posId : posId)) {
    gaps.push('FBR POS Registration ID (POSID) is missing');
  }
  return gaps;
}

// Per-terminal POS id: the terminal that issued the document wins over
// the shop-wide setting. Tolerates DBs without the terminals table.
async function resolvePosId(cfg, doc) {
  if (doc && doc.terminal_id) {
    try {
      const [rows] = await pool.query(
        'SELECT fbr_pos_id FROM terminals WHERE id = ? LIMIT 1', [doc.terminal_id]
      );
      if (rows.length && str(rows[0].fbr_pos_id)) return str(rows[0].fbr_pos_id);
    } catch (_) { /* terminals table not migrated yet */ }
  }
  return cfg.posId;
}

// ---------------------------------------------------------------------------
// Document loading + payload
// ---------------------------------------------------------------------------
const DOC_TABLES = { sale_invoice: 'sale_invoices', sale_return: 'sale_returns' };

async function loadDocument(documentType, id) {
  const table = DOC_TABLES[documentType];
  const [rows] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [id]);
  return rows[0] || null;
}

async function loadPayloadInputs(documentType, doc, settings, cfg) {
  const isReturn = documentType === 'sale_return';
  const itemTable = isReturn ? 'sale_return_items' : 'sale_invoice_items';
  const fk = isReturn ? 'sale_return_id' : 'sale_invoice_id';
  const [items] = await pool.query(
    `SELECT i.*, p.name AS product_name, p.hs_code, p.fbr_sale_type, p.fbr_rate, p.fbr_uom
     FROM ${itemTable} i
     LEFT JOIN products p ON p.id = i.product_id
     WHERE i.${fk} = ? ORDER BY i.id ASC`,
    [doc.id]
  );
  let customer = null;
  if (doc.customer_id) {
    const [rows] = await pool.query('SELECT * FROM customers WHERE id = ? LIMIT 1', [doc.customer_id]);
    customer = rows[0] || null;
  }
  let original = null;
  if (isReturn && doc.sale_invoice_id) {
    original = await loadDocument('sale_invoice', doc.sale_invoice_id);
  }
  return { items, customer, original };
}

// DI payload via fbrDi; POS modes keep the legacy snapshot shape (the
// Tier-1 POS itemised schema is a separate conformance pass) but now
// carry the per-terminal POSID.
function buildPayload(documentType, doc, inputs, settings, cfg, posId) {
  if (cfg.mode === 'digital_invoicing') {
    return buildDiPayload({
      documentType,
      document: doc,
      items: inputs.items,
      customer: inputs.customer,
      settings,
      environment: cfg.environment,
      original: inputs.original,
    });
  }
  return {
    payload: {
      posted_number: doc.posted_number,
      date: doc.date,
      total: doc.total ?? doc.gross_total ?? null,
      customer_id: doc.customer_id,
      sale_invoice_id: doc.sale_invoice_id ?? null,
      fbr_environment: cfg.environment,
      fbr_mode: cfg.mode,
      POSID: posId || undefined,
      SellerNTNCNIC: cfg.sellerNtn || undefined,
      SellerProvince: cfg.sellerProvince || undefined,
      ScenarioId: cfg.environment === 'sandbox' ? (cfg.scenarioId || undefined) : undefined,
    },
    errors: [],
  };
}

// ---------------------------------------------------------------------------
// Queue + document state
// ---------------------------------------------------------------------------
async function getQueueRow(documentType, documentId) {
  const [rows] = await pool.query(
    'SELECT * FROM fbr_sync_queue WHERE document_type = ? AND document_id = ? LIMIT 1',
    [documentType, documentId]
  );
  return rows[0] || null;
}

// Insert the unique queue row if absent (status 'queued'), return it.
async function ensureQueueRow(documentType, documentId) {
  await pool.query(
    `INSERT INTO fbr_sync_queue (document_type, document_id, status, attempts)
     VALUES (?, ?, 'queued', 0)
     ON DUPLICATE KEY UPDATE document_type = VALUES(document_type)`,
    [documentType, documentId]
  );
  return getQueueRow(documentType, documentId);
}

function queueAgeMs(row) {
  const t = row && row.updated_at ? Date.parse(String(row.updated_at).replace(' ', 'T')) : NaN;
  return Number.isFinite(t) ? Date.now() - t : Infinity;
}

// Claim the queue row for one sync attempt. Returns { claimed, row }.
// A fresh 'syncing' row means another attempt is in flight.
async function claimQueueRow(documentType, documentId) {
  const row = await ensureQueueRow(documentType, documentId);
  if (!row) return { claimed: false, row: null };
  if (row.status === 'syncing' && queueAgeMs(row) < SYNCING_STALE_MS) {
    return { claimed: false, row };
  }
  const [res] = await pool.query(
    `UPDATE fbr_sync_queue
     SET status = 'syncing', attempts = attempts + 1, updated_at = NOW()
     WHERE id = ? AND status = ? AND updated_at = ?`,
    [row.id, row.status, row.updated_at]
  );
  if (!res || Number(res.affectedRows) !== 1) {
    return { claimed: false, row: await getQueueRow(documentType, documentId) };
  }
  return { claimed: true, row: await getQueueRow(documentType, documentId) };
}

async function setQueueState(queueId, fields) {
  const sets = [];
  const vals = [];
  for (const [col, val] of Object.entries(fields)) {
    sets.push(`${col} = ?`);
    vals.push(val);
  }
  sets.push('updated_at = NOW()');
  await pool.query(`UPDATE fbr_sync_queue SET ${sets.join(', ')} WHERE id = ?`, [...vals, queueId]);
  const [rows] = await pool.query('SELECT * FROM fbr_sync_queue WHERE id = ? LIMIT 1', [queueId]);
  return rows[0] || null;
}

async function setDocState(documentType, id, fields) {
  const table = DOC_TABLES[documentType];
  const sets = [];
  const vals = [];
  for (const [col, val] of Object.entries(fields)) {
    sets.push(`${col} = ?`);
    vals.push(val);
  }
  try {
    await pool.query(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`, [...vals, id]);
  } catch (_) { /* FBR columns not migrated on this DB yet */ }
  return loadDocument(documentType, id);
}

async function queueCounts() {
  const counts = { queued: 0, pending: 0, syncing: 0, failed: 0, synced: 0 };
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

// ---------------------------------------------------------------------------
// Gateway call (fetch injectable for tests; no live call in tests)
// ---------------------------------------------------------------------------
async function postToFbrGateway(cfg, endpoint, payload, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.bearerToken) headers.Authorization = `Bearer ${cfg.bearerToken}`;
    const resp = await doFetch(endpoint, {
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
    return { ok: false, status: 0, error: e.message, data: null };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Sync core (shared by manual sync, retry-queue and auto-sync)
// Returns { httpStatus, body }.
// ---------------------------------------------------------------------------
async function syncDocumentCore(documentType, id, opts = {}) {
  await ensureFbrSchema();
  let doc = await loadDocument(documentType, id);
  if (!doc) {
    return {
      httpStatus: 404,
      body: { message: documentType === 'sale_invoice' ? 'Sale invoice not found.' : 'Sale return not found.' },
    };
  }
  const docKey = documentType === 'sale_invoice' ? 'invoice' : 'sale_return';

  // Idempotency: already fiscalised — never post again.
  if (str(doc.fbr_invoice_number)) {
    const queue = await getQueueRow(documentType, id);
    return {
      httpStatus: 200,
      body: {
        ok: true, status: 'already_synced', live_call_made: false,
        message: 'Document already has an FBR invoice number; not posted again.',
        fbr_invoice_number: doc.fbr_invoice_number,
        queue: serialize(queue),
        [docKey]: serialize(doc),
      },
    };
  }

  const claim = await claimQueueRow(documentType, id);
  if (!claim.claimed) {
    return {
      httpStatus: 409,
      body: {
        ok: false, status: 'in_progress', live_call_made: false,
        message: 'An FBR sync for this document is already in progress.',
        queue: serialize(claim.row),
        [docKey]: serialize(doc),
      },
    };
  }
  const queueId = claim.row.id;
  doc = await setDocState(documentType, id, { fbr_status: 'syncing' }) || doc;

  try {
    const settings = await readSettings();
    const cfg = effectiveConfig(settings);
    const posId = await resolvePosId(cfg, doc);
    const inputs = await loadPayloadInputs(documentType, doc, settings, cfg);
    const { payload, errors } = buildPayload(documentType, doc, inputs, settings, cfg, posId);
    const payloadJson = JSON.stringify(payload);

    const finishQueued = async (httpStatus, status, message, extra = {}) => {
      const queue = await setQueueState(queueId, {
        status: 'queued', last_error: message, payload: payloadJson,
      });
      const fresh = await setDocState(documentType, id, {
        fbr_status: 'queued', fbr_error: message,
      });
      return {
        httpStatus,
        body: {
          ok: false, status, live_call_made: false, message,
          queue: serialize(queue), [docKey]: serialize(fresh || doc), ...extra,
        },
      };
    };

    const gaps = missingConfig(cfg, posId);
    if (gaps.length) {
      return finishQueued(
        202, 'queued',
        `FBR is not configured (${gaps.join('; ')}). Document queued for sync — no live call was made.`,
        { missing: gaps }
      );
    }

    const endpoint = resolveEndpointUrl(cfg);
    const urlError = validateEndpointUrl(endpoint, cfg.mode);
    if (urlError) return finishQueued(422, 'invalid_url', urlError);

    if (errors.length) {
      const message = `FBR payload is not valid yet: ${errors.join(' ')}`;
      const queue = await setQueueState(queueId, {
        status: 'failed', last_error: message, payload: payloadJson,
      });
      const fresh = await setDocState(documentType, id, {
        fbr_status: 'failed', fbr_error: message,
      });
      return {
        httpStatus: 422,
        body: {
          ok: false, status: 'validation_failed', live_call_made: false,
          message, errors, payload,
          queue: serialize(queue), [docKey]: serialize(fresh || doc),
        },
      };
    }

    const live = await postToFbrGateway(cfg, endpoint, payload, opts.fetchImpl);
    const parsed = parseFbrResponse(live.status, live.data);
    const responseJson = live.data ? JSON.stringify(live.data) : null;

    if (parsed.ok) {
      const syncedAt = nowDb();
      const queue = await setQueueState(queueId, {
        status: 'synced', last_error: null, payload: payloadJson,
        fbr_invoice_number: parsed.invoiceNumber, response: responseJson,
        synced_at: syncedAt,
      });
      const fresh = await setDocState(documentType, id, {
        fbr_invoice_number: parsed.invoiceNumber,
        fbr_item_numbers: JSON.stringify(parsed.itemNumbers),
        fbr_status: 'synced', fbr_error: null,
        fbr_synced_at: syncedAt, fbr_response: responseJson,
      });
      return {
        httpStatus: 200,
        body: {
          ok: true, status: 'synced', live_call_made: true,
          message: 'Document synced with FBR gateway.',
          fbr_invoice_number: parsed.invoiceNumber,
          fbr_item_numbers: parsed.itemNumbers,
          queue: serialize(queue), response: live.data || null,
          [docKey]: serialize(fresh || doc),
        },
      };
    }

    const errMsg = live.error
      ? `FBR gateway connection error: ${live.error}`
      : (parsed.error || `FBR gateway HTTP ${live.status}`);
    const queue = await setQueueState(queueId, {
      status: 'failed', last_error: errMsg, payload: payloadJson,
      response: responseJson,
    });
    const fresh = await setDocState(documentType, id, {
      fbr_status: 'failed', fbr_error: errMsg, fbr_response: responseJson,
    });
    return {
      httpStatus: 502,
      body: {
        ok: false, status: 'failed', live_call_made: true,
        message: `FBR sync failed (${errMsg}). Document queued for retry.`,
        error_code: parsed.errorCode,
        queue: serialize(queue), response: live.data || null,
        [docKey]: serialize(fresh || doc),
      },
    };
  } catch (e) {
    // Never leave the claim stuck in 'syncing' on an unexpected throw.
    try {
      await setQueueState(queueId, { status: 'failed', last_error: e.message });
      await setDocState(documentType, id, { fbr_status: 'failed', fbr_error: e.message });
    } catch (_) { /* best effort */ }
    throw e;
  }
}

// Auto-sync trigger for sale-invoice creation. Fire-and-forget safe: it
// never throws into the sale path, and the gateway call runs after the
// create response (the queue row is the durable record either way).
// Returns { triggered, reason? } for logging/tests.
async function maybeTriggerFbrAutoSync(invoiceId, opts = {}) {
  try {
    const settings = await readSettings();
    const cfg = effectiveConfig(settings);
    if (!cfg.enabled) return { triggered: false, reason: 'disabled' };
    if (!cfg.autoSync) return { triggered: false, reason: 'auto_sync_off' };
    const run = () => syncDocumentCore('sale_invoice', invoiceId, opts)
      .catch(() => { /* state is recorded on the queue/document */ });
    if (opts.awaitSync) {
      const result = await run();
      return { triggered: true, result };
    }
    setImmediate(run);
    return { triggered: true };
  } catch (_) {
    return { triggered: false, reason: 'error' };
  }
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

// GET /api/fbr/status-summary
router.get('/fbr/status-summary', requirePerm('fbr.view'), async (req, res, next) => {
  try {
    await ensureFbrSchema().catch(() => {});
    const settings = await readSettings();
    const cfg = effectiveConfig(settings);
    const counts = await queueCounts();
    let queue = [];
    try {
      const [rows] = await pool.query(
        `SELECT q.*,
                CASE WHEN q.document_type = 'sale_invoice' THEN si.posted_number
                     WHEN q.document_type = 'sale_return' THEN sr.posted_number
                END AS posted_number,
                CASE WHEN q.document_type = 'sale_invoice' THEN si.fbr_invoice_number
                     WHEN q.document_type = 'sale_return' THEN sr.fbr_invoice_number
                END AS document_fbr_invoice_number
         FROM fbr_sync_queue q
         LEFT JOIN sale_invoices si ON si.id = q.document_id AND q.document_type = 'sale_invoice'
         LEFT JOIN sale_returns sr ON sr.id = q.document_id AND q.document_type = 'sale_return'
         WHERE q.status IN ('queued', 'pending', 'syncing', 'failed')
         ORDER BY q.updated_at DESC, q.id DESC LIMIT 20`
      );
      queue = rows;
    } catch (_) { /* table/columns not migrated yet */ }
    let terminals = [];
    try {
      const [rows] = await pool.query(
        'SELECT id, name, kind, status, fbr_pos_id FROM terminals ORDER BY id ASC'
      );
      terminals = rows;
    } catch (_) { /* terminals table not migrated yet */ }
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
      fbr_default_hs_code: cfg.defaultHsCode,
      fbr_scenario_id: cfg.scenarioId,
      fbr_default_sale_type: cfg.defaultSaleType || null,
      fbr_default_rate: cfg.defaultRate || null,
      fbr_default_uom: cfg.defaultUom || null,
      fbr_default_buyer_province: cfg.defaultBuyerProvince || null,
      fbr_default_buyer_registration_type: cfg.defaultBuyerRegistrationType || null,
      terminals: serialize(terminals),
      endpoint: resolveEndpointUrl(cfg),
      validate_endpoint: cfg.mode === 'digital_invoicing' ? resolveValidateUrl(cfg) : null,
      configured: missingConfig(cfg).length === 0,
      missing: missingConfig(cfg),
      live_call_made: false,
      counts,
      queue: serialize(queue),
    });
  } catch (e) { next(e); }
});

// POST /api/fbr/test-connection — validates config shape + endpoint URL.
// It deliberately does NOT post a dummy invoice to the gateway (a zero
// POS payload in DI mode only proved the old payload was wrong); use
// POST /fbr/sale-invoices/:id/validate for a real gateway check.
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
        validate_endpoint: cfg.mode === 'digital_invoicing' ? resolveValidateUrl(cfg) : null,
        fbr_environment: cfg.environment, fbr_mode: cfg.mode,
        has_fbr_bearer_token: cfg.hasToken,
        fbr_invoice_number: sampleNo,
        live_call_made: false,
        message: `FBR Sandbox Mode configuration is valid (sample Sandbox Invoice Number: ${sampleNo}). No live call was made — the sandbox number is generated locally. Validate a real invoice to check the gateway.`,
      });
    }

    return res.json({
      ok: true, status: 'configured', endpoint,
      validate_endpoint: cfg.mode === 'digital_invoicing' ? resolveValidateUrl(cfg) : null,
      fbr_environment: cfg.environment, fbr_mode: cfg.mode,
      has_fbr_bearer_token: cfg.hasToken,
      live_call_made: false,
      message: 'FBR configuration is complete and the endpoint URL is valid. No dummy invoice was posted; validate a real invoice to check the gateway.',
    });
  } catch (e) { next(e); }
});

function syncHandler(documentType) {
  return async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return validationError(res, { id: ['The id must be a valid document id.'] });
      }
      const { httpStatus, body } = await syncDocumentCore(documentType, id);
      return res.status(httpStatus).json(body);
    } catch (e) { return next(e); }
  };
}

// POST /api/fbr/sale-invoices/:id/sync
router.post('/fbr/sale-invoices/:id/sync', requirePerm('fbr.sync'), syncHandler('sale_invoice'));
// POST /api/fbr/sale-returns/:id/sync (DI Debit Note)
router.post('/fbr/sale-returns/:id/sync', requirePerm('fbr.sync'), syncHandler('sale_return'));

// POST /api/fbr/sale-invoices/:id/validate — build the DI payload, check
// it locally, then ask FBR's validateinvoicedata[_sb] (no invoice is
// created). Same for sale returns (Debit Note payload).
function validateHandler(documentType) {
  return async (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        return validationError(res, { id: ['The id must be a valid document id.'] });
      }
      await ensureFbrSchema();
      const doc = await loadDocument(documentType, id);
      if (!doc) {
        return res.status(404).json({
          message: documentType === 'sale_invoice' ? 'Sale invoice not found.' : 'Sale return not found.',
        });
      }
      const settings = await readSettings();
      const cfg = effectiveConfig(settings);
      if (cfg.mode !== 'digital_invoicing') {
        return res.status(422).json({
          ok: false, status: 'unsupported_mode', live_call_made: false,
          message: 'Invoice validation is a Digital Invoicing endpoint; current FBR mode is '
            + `${cfg.mode}.`,
        });
      }
      const posId = await resolvePosId(cfg, doc);
      const inputs = await loadPayloadInputs(documentType, doc, settings, cfg);
      const { payload, errors } = buildPayload(documentType, doc, inputs, settings, cfg, posId);
      if (errors.length) {
        return res.status(422).json({
          ok: false, status: 'validation_failed', live_call_made: false,
          message: `FBR payload is not valid yet: ${errors.join(' ')}`,
          errors, payload,
        });
      }
      const gaps = missingConfig(cfg, posId);
      if (gaps.length) {
        return res.status(422).json({
          ok: false, status: 'not_configured', live_call_made: false,
          message: `FBR is not configured: ${gaps.join('; ')}. No live call was made.`,
          missing: gaps, payload,
        });
      }
      const endpoint = resolveValidateUrl(cfg);
      const urlError = validateEndpointUrl(endpoint, cfg.mode);
      if (urlError) {
        return res.status(422).json({
          ok: false, status: 'invalid_url', live_call_made: false,
          message: urlError, payload,
        });
      }
      const live = await postToFbrGateway(cfg, endpoint, payload);
      const parsed = parseFbrResponse(live.status, live.data, { requireInvoiceNumber: false });
      return res.status(parsed.ok ? 200 : 422).json({
        ok: parsed.ok,
        status: parsed.ok ? 'valid' : 'invalid',
        live_call_made: true,
        endpoint,
        http_status: live.status,
        error_code: parsed.errorCode,
        message: parsed.ok
          ? 'FBR validation succeeded; no invoice was created.'
          : `FBR validation failed (${live.error || parsed.error}).`,
        response: live.data || null,
        payload,
      });
    } catch (e) { return next(e); }
  };
}
router.post('/fbr/sale-invoices/:id/validate', requirePerm('fbr.sync'), validateHandler('sale_invoice'));
router.post('/fbr/sale-returns/:id/validate', requirePerm('fbr.sync'), validateHandler('sale_return'));

// POST /api/fbr/sale-invoices/:id/cancel — FBR DI has no cancel API.
// Guidance only; nothing is written and no live call is made.
router.post('/fbr/sale-invoices/:id/cancel', requirePerm('fbr.sync'), async (req, res, next) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return validationError(res, { id: ['The id must be a valid document id.'] });
    }
    await ensureFbrSchema().catch(() => {});
    const doc = await loadDocument('sale_invoice', id);
    if (!doc) return res.status(404).json({ message: 'Sale invoice not found.' });
    const syncedAt = doc.fbr_synced_at ? Date.parse(String(doc.fbr_synced_at).replace(' ', 'T')) : NaN;
    const within72h = Number.isFinite(syncedAt)
      ? (Date.now() - syncedAt) <= 72 * 60 * 60 * 1000 : null;
    return res.status(422).json({
      ok: false,
      status: 'no_cancel_api',
      live_call_made: false,
      fbr_invoice_number: doc.fbr_invoice_number || null,
      within_72_hours: within72h,
      message: 'FBR Digital Invoicing has no cancel API. '
        + 'Cancel the invoice in IRIS within 72 hours of issuance; '
        + 'after 72 hours, issue a Debit Note (sale return) against it instead (within 180 days).',
      invoice: serialize(doc),
    });
  } catch (e) { return next(e); }
});

// POST /api/fbr/retry-queue — re-post up to 50 queued/failed documents.
// Payloads are rebuilt from the live documents, not replayed snapshots.
router.post('/fbr/retry-queue', requirePerm('fbr.sync'), async (req, res, next) => {
  try {
    await ensureFbrSchema();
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

    if (processed && gaps.length) {
      stillQueued = processed;
      const note = `FBR is not configured (${gaps.join('; ')}). Left queued for retry — no live call was made.`;
      const ids = rows.map((r) => r.id);
      await pool.query(
        `UPDATE fbr_sync_queue SET attempts = attempts + 1, last_error = ?, updated_at = NOW() WHERE id IN (${ids.map(() => '?').join(',')})`,
        [note, ...ids]
      );
    } else {
      for (const r of rows) {
        const { body } = await syncDocumentCore(r.document_type, r.document_id);
        if (body.live_call_made) liveCallMade = true;
        if (body.status === 'synced' || body.status === 'already_synced') synced += 1;
        else if (body.status === 'queued' || body.status === 'invalid_url'
          || body.status === 'in_progress') stillQueued += 1;
        else failed += 1;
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
  } catch (e) { return next(e); }
});

module.exports = router;
module.exports.maybeTriggerFbrAutoSync = maybeTriggerFbrAutoSync;
module.exports.ensureFbrSchema = ensureFbrSchema;
module.exports._internals = {
  syncDocumentCore,
  postToFbrGateway,
  effectiveConfig,
  missingConfig,
  resolveEndpointUrl,
  resolveValidateUrl,
  validateEndpointUrl,
  resolvePosId,
  claimQueueRow,
};
