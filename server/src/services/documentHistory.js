// Document history writer + tamper-evident hash chain (gap #4).
// document_histories existed with a reader/UI but NO writer. This service
// is the single writer: every key-document mutation (via the auditTrail
// middleware below, mounted before all routers) appends one row with
// actor, terminal, before/after snapshots, a diff summary and a SHA-256
// hash chained to the previous entry (prev_hash). Editing or deleting a
// historical row breaks every later link — verifyChain() proves it.
// There is deliberately no update/delete API for audit rows.
const crypto = require('crypto');
const { pool } = require('../db');

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
const GENESIS = 'GENESIS';
const SECRET_KEY = /(password|passwd|pin|token|secret|api[_-]?key|credential|hash$)/i;

let ready = null;
function ensureHistoryColumns() {
  if (!ready) {
    ready = (async () => {
      await pool.query(isSqlite
        ? `CREATE TABLE IF NOT EXISTS document_histories (
             id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, user_id INTEGER NULL,
             entity_type VARCHAR(120) NOT NULL, entity_id INTEGER NOT NULL,
             action VARCHAR(30) NOT NULL, reason TEXT NULL, before_payload TEXT NULL,
             after_payload TEXT NULL, diff TEXT NULL,
             created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP)`
        : `CREATE TABLE IF NOT EXISTS document_histories (
             id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT, user_id BIGINT UNSIGNED NULL,
             entity_type VARCHAR(120) NOT NULL, entity_id BIGINT UNSIGNED NOT NULL,
             action VARCHAR(30) NOT NULL, reason TEXT NULL, before_payload JSON NULL,
             after_payload JSON NULL, diff JSON NULL,
             created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
             PRIMARY KEY (id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const cols = isSqlite
        ? (await pool.query('PRAGMA table_info(document_histories)'))[0].map((r) => r.name)
        : (await pool.query(
          `SELECT COLUMN_NAME AS name FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'document_histories'`))[0].map((r) => r.name);
      const add = {
        terminal_id: isSqlite ? 'INTEGER NULL' : 'BIGINT UNSIGNED NULL',
        summary: 'TEXT NULL',
        prev_hash: 'VARCHAR(80) NULL',
        entry_hash: 'VARCHAR(80) NULL',
      };
      for (const [col, def] of Object.entries(add)) {
        if (!cols.includes(col)) await pool.query(`ALTER TABLE document_histories ADD COLUMN ${col} ${def}`);
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

function sanitize(value, depth = 0) {
  if (value === null || value === undefined || depth > 4) return value ?? null;
  if (Array.isArray(value)) return value.slice(0, 100).map((v) => sanitize(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY.test(k)) continue;
      out[k] = sanitize(v, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string') return value.slice(0, 2000);
  return value;
}

function diffOf(before, after) {
  const diff = {};
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const k of keys) {
    if (k === 'updated_at' || SECRET_KEY.test(k)) continue;
    const a = before ? before[k] : undefined;
    const b = after ? after[k] : undefined;
    if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) {
      diff[k] = { from: a ?? null, to: b ?? null };
    }
  }
  return diff;
}

function summarize(entityType, action, diff, reason) {
  const label = entityType.replace(/_/g, ' ');
  const fields = Object.keys(diff || {});
  let s = `${label} ${action}`;
  if (fields.length) s += `: ${fields.slice(0, 8).join(', ')}${fields.length > 8 ? ` +${fields.length - 8} more` : ''}`;
  if (reason) s += ` — ${String(reason).slice(0, 160)}`;
  return s.slice(0, 500);
}

function canonical(row) {
  return JSON.stringify([
    row.prev_hash, row.user_id ?? null, row.terminal_id ?? null,
    row.entity_type, Number(row.entity_id), row.action,
    row.reason ?? null, row.summary ?? null,
    row.before_payload ?? null, row.after_payload ?? null, row.diff ?? null,
    row.created_at,
  ]);
}
function hashRow(row) {
  return crypto.createHash('sha256').update(canonical(row)).digest('hex');
}

// Serialize chain appends in-process so prev_hash always links the true
// previous entry (SQLite is single-writer; MySQL same-process appends
// queue here too).
let queue = Promise.resolve();
function recordHistory(entry) {
  const run = queue.then(() => appendHistory(entry));
  queue = run.catch(() => {});
  return run;
}

async function appendHistory({ userId = null, terminalId = null, entityType, entityId, action, reason = null, before = null, after = null }) {
  await ensureHistoryColumns();
  const cleanBefore = before ? sanitize(before) : null;
  const cleanAfter = after ? sanitize(after) : null;
  const diff = diffOf(cleanBefore, cleanAfter);
  const [[last]] = await pool.query(
    'SELECT entry_hash FROM document_histories WHERE entry_hash IS NOT NULL ORDER BY id DESC LIMIT 1');
  const row = {
    user_id: userId ? Number(userId) : null,
    terminal_id: terminalId ? Number(terminalId) : null,
    entity_type: String(entityType).slice(0, 120),
    entity_id: Number(entityId) || 0,
    action: String(action).slice(0, 30),
    reason: reason ? String(reason).slice(0, 1000) : null,
    summary: summarize(String(entityType), String(action), diff, reason),
    before_payload: cleanBefore ? JSON.stringify(cleanBefore).slice(0, 60000) : null,
    after_payload: cleanAfter ? JSON.stringify(cleanAfter).slice(0, 60000) : null,
    diff: Object.keys(diff).length ? JSON.stringify(diff).slice(0, 20000) : null,
    prev_hash: last?.entry_hash || GENESIS,
    created_at: new Date().toISOString().slice(0, 19).replace('T', ' '),
  };
  row.entry_hash = hashRow(row);
  const [ins] = await pool.query(
    `INSERT INTO document_histories
       (user_id, terminal_id, entity_type, entity_id, action, reason, summary,
        before_payload, after_payload, diff, prev_hash, entry_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.user_id, row.terminal_id, row.entity_type, row.entity_id, row.action,
     row.reason, row.summary, row.before_payload, row.after_payload, row.diff,
     row.prev_hash, row.entry_hash, row.created_at]);
  return { id: ins.insertId, ...row };
}

async function verifyChain() {
  await ensureHistoryColumns();
  const [rows] = await pool.query(
    `SELECT id, user_id, terminal_id, entity_type, entity_id, action, reason, summary,
            before_payload, after_payload, diff, prev_hash, entry_hash,
            ${isSqlite ? 'created_at' : "DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS created_at"}
       FROM document_histories ORDER BY id ASC`);
  let prev = GENESIS;
  let checked = 0;
  let legacy = 0;
  for (const r of rows) {
    if (!r.entry_hash) { legacy += 1; continue; }
    const norm = {
      ...r,
      before_payload: typeof r.before_payload === 'object' && r.before_payload !== null
        ? JSON.stringify(r.before_payload) : r.before_payload,
      after_payload: typeof r.after_payload === 'object' && r.after_payload !== null
        ? JSON.stringify(r.after_payload) : r.after_payload,
      diff: typeof r.diff === 'object' && r.diff !== null ? JSON.stringify(r.diff) : r.diff,
      created_at: String(r.created_at).slice(0, 19),
    };
    if (norm.prev_hash !== prev) {
      return { valid: false, checked, legacy_unhashed: legacy, broken_at_id: r.id, problem: 'prev_hash does not link previous entry (row deleted or reordered)' };
    }
    if (hashRow(norm) !== r.entry_hash) {
      return { valid: false, checked, legacy_unhashed: legacy, broken_at_id: r.id, problem: 'entry_hash mismatch (row content was altered)' };
    }
    prev = r.entry_hash;
    checked += 1;
  }
  return { valid: true, checked, legacy_unhashed: legacy, head_hash: prev === GENESIS ? null : prev };
}

// ---- auditTrail middleware: writer for key documents ----
// Route → entity mapping. Before snapshot is read pre-handler, after
// snapshot post-response; only successful (2xx) mutations are recorded.
const ROUTES = [
  [/^\/api\/sale-invoices\/(\d+)\/prescriptions(?:\/(\d+))?/, 'prescription', 'sale_invoices', 1],
  [/^\/api\/sale-invoices(?:\/(\d+))?/, 'sale_invoice', 'sale_invoices', 1],
  [/^\/api\/purchase-invoices(?:\/(\d+))?/, 'purchase_invoice', 'purchase_invoices', 1],
  [/^\/api\/sale-returns(?:\/(\d+))?/, 'sale_return', 'sale_returns', 1],
  [/^\/api\/purchase-returns(?:\/(\d+))?/, 'purchase_return', 'purchase_returns', 1],
  [/^\/api\/payments(?:\/(\d+))?/, 'payment', 'payments', 1],
  [/^\/api\/stock-adjustments(?:\/(\d+))?/, 'stock_adjustment', 'stock_adjustments', 1],
  [/^\/api\/stocktake(?:\/sessions)?(?:\/(\d+))?/, 'stocktake_session', 'stocktake_sessions', 1],
  [/^\/api\/stock-disposals(?:\/(\d+))?/, 'stock_disposal', 'stock_disposals', 1],
  [/^\/api\/products(?:\/(\d+))?/, 'product', 'products', 1],
  [/^\/api\/settings(?:\/|$)/, 'setting', 'settings', 0],
  [/^\/api\/users(?:\/(\d+))?/, 'user', 'users', 1],
  [/^\/api\/backups(?:\/(\d+))?/, 'backup', 'backup_logs', 1],
  [/^\/api\/fbr\/sale-invoices\/(\d+)\/(sync|validate|cancel)/, 'sale_invoice', 'sale_invoices', 1],
  [/^\/api\/fbr\/sale-returns\/(\d+)\/(sync|validate|cancel)/, 'sale_return', 'sale_returns', 1],
  [/^\/api\/fbr\/retry-queue/, 'fbr_sync', 'settings', 0],
];

function actionFor(req, path) {
  if (/prescriptions/.test(path)) return req.method === 'DELETE' ? 'prescription_delete' : 'prescription_upload';
  if (/\/fbr\//.test(path)) return /validate/.test(path) ? 'fbr_validate' : /cancel/.test(path) ? 'fbr_cancel' : 'fbr_sync';
  if (/reverse|void/.test(path)) return 'reversed';
  if (/restore/.test(path)) return 'restored';
  if (req.body && (req.body.rx_override || req.body.credit_override || req.body.discount_override)) return 'override';
  if (req.method === 'DELETE') return 'deleted';
  if (req.method === 'PUT' || req.method === 'PATCH') return 'updated';
  return 'created';
}

async function snapshot(table, id) {
  if (!id) return null;
  try {
    const [rows] = await pool.query(`SELECT * FROM ${table} WHERE id = ? LIMIT 1`, [id]);
    return rows[0] ? sanitize(rows[0]) : null;
  } catch { return null; }
}

function auditTrail(req, res, next) {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const path = req.path || req.url.split('?')[0];
  if (path.startsWith('/api/document-histories')) return next();
  const match = ROUTES.map(([re, type, table, group]) => {
    const m = path.match(re);
    return m ? { type, table, urlId: group ? Number(m[group]) || null : 1 } : null;
  }).find(Boolean);
  if (!match) return next();
  // Skip test/no-op endpoints that mutate nothing.
  if (/test-|test\/|validate$/.test(path) && !/\/fbr\//.test(path)) return next();

  (async () => {
    const before = match.urlId ? await snapshot(match.table, match.urlId) : null;
    const originalJson = res.json.bind(res);
    let recorded = false;
    res.json = (body) => {
      if (!recorded && res.statusCode >= 200 && res.statusCode < 300) {
        recorded = true;
        const entityId = match.urlId
          || Number(body?.id || body?.invoice_id || body?.backup?.id || body?.data?.id) || 0;
        if (entityId) {
          snapshot(match.table, entityId).then((after) => recordHistory({
            userId: req.user?.id ?? null,
            terminalId: req.terminal?.id ?? null,
            entityType: match.type,
            entityId,
            action: actionFor(req, path),
            reason: req.body?.reason || req.body?.rx_override_reason || req.body?.override_reason || null,
            before,
            after: after || (body && typeof body === 'object' ? sanitize(body) : null),
          })).catch((e) => console.error('[audit] history write failed:', e.message));
        }
      }
      return originalJson(body);
    };
    next();
  })().catch(() => next());
}

module.exports = {
  recordHistory, verifyChain, ensureHistoryColumns, auditTrail,
  diffOf, sanitize, hashRow, GENESIS,
};
