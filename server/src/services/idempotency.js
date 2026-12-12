// Financial-mutation idempotency (multi-terminal Phase 0.5).
//
// Audit of what existed before this module (2026-12-12):
//   - POST /api/sale-invoices: body `idempotency_key` or `Idempotency-Key`
//     header, stored on sale_invoices.idempotency_key (unique index) with a
//     canonical payload hash (SQ4/SQ5-BUG-01). Same key + same payload ->
//     200 already_posted with the original invoice; same key + different
//     payload -> 409. In-flight/completed in-memory maps scoped per user;
//     the DB lookup was by key alone. A reversed sale releases its key.
//   - POST /api/payments: body `idempotency_key` only, stored on
//     payments.idempotency_key (unique) + payload hash (SQ6-BUG-07), same
//     replay/409 semantics, reversed payment releases its key. Record
//     Payment modal generates a fresh key per payment.
//   - Booker order-requests: required phone UUID + payload hash, scoped
//     per booker user; convert-to-invoice reuses the order key as the sale
//     key, so converting twice returns the same invoice.
//   - Purchase-order receive: client `receipt_key` stored on the created
//     purchase invoice; same key + same items -> replay, different -> 409.
//   - Returns mint internal payment keys (sale_return:<id> /
//     purchase_return:<id>) so return-credit payments never double-post.
//   - Everything else financial (purchase invoices, returns, drawer,
//     expenses, journal, account transfer/adjust, stock adjustment,
//     voids/reversals, payroll, ledgers, ...) had NO dedup: a lost
//     response + cashier retry double-posted money.
//
// This module EXTENDS that mechanism; it does not replace the entity-column
// paths above (their canonical hashes deliberately ignore remarks/batch
// re-picks, and reversal releasing the key is load-bearing). Those four
// endpoints are "mutex-only" here: serialized with every other financial
// mutation (see below) but recorded by their own mechanism.
//
// For every other money-moving mutation, when the client sends a key
// (Idempotency-Key header, or body idempotency_key — the existing
// convention), this middleware:
//   1. Scopes the key to (user, terminal, operation). One cashier's key
//      can never replay another's operation; the same key on a different
//      endpoint is a different operation.
//   2. Fingerprints the request (method + path + query + canonical body).
//      Same key + same fingerprint -> the original response is replayed
//      (original status/body + already_posted/idempotent_replay flags),
//      no second mutation. Same key + different fingerprint -> 409,
//      no mutation.
//   3. Persists the record ATOMICALLY with the mutation: the middleware
//      opens an outer transaction before the handler runs and inserts the
//      idempotency record + commits only after the handler produced a 2xx
//      response (the response is held until commit). On SQLite — the
//      shipped driver, one shared connection — handler transactions nest
//      as SAVEPOINTs inside the outer transaction, so mutation + record
//      commit or roll back together: a crash anywhere before commit
//      leaves neither, a crash after commit leaves both, and a retry
//      after a lost response replays instead of double-posting. (On the
//      legacy MySQL driver the handler uses its own pooled connection, so
//      the record commits in a separate transaction right after; a crash
//      in that narrow window can still allow a duplicate on retry.
//      SQLite is the production path; this is documented, not hidden.)
//   4. Serializes ALL covered financial mutations (keyed or not) through
//      one in-process queue. SQLite is single-writer anyway and every
//      connection shares one DatabaseSync, so concurrent handlers would
//      otherwise interleave inside each other's transactions (a rollback
//      could undo a neighbour's already-answered work). Serialization
//      also makes concurrent same-key submissions exactly-once: the
//      second waits, then replays the first's record. GETs and reports
//      are not serialized.
//   5. Expires keys after 72h with opportunistic cleanup (throttled),
//      including releasing sale/payment entity-column keys older than
//      72h (internal return-credit keys are never expired).
//
// Requests WITHOUT a key keep today's documented behaviour: each one
// creates (raw API clients must send a key for dedup). The frontend now
// always sends a key for covered operations (see
// resources/js/utils/idempotency.js + axiosSetup interceptor).
//
// Nested internal calls: invoice-draft posting delegates over loopback
// HTTP to sale/purchase-invoice create while already holding the queue +
// outer transaction. It forwards a per-boot internal marker header so the
// inner call does not deadlock on the queue or double-record; the outer
// draft-post record covers the whole operation atomically.
const crypto = require('crypto');
const { pool } = require('../db');
const { findTokenRow, tokenExpired, resolveRequestTerminal } = require('../auth');

const KEY_TTL_MS = 72 * 60 * 60 * 1000; // 72h — beyond any realistic retry window
const MAX_KEY_LENGTH = 191;
const MAX_STORED_BODY_BYTES = 512 * 1024;
const INTERNAL_HEADER = 'x-karobar-internal-call';
const INTERNAL_MARKER = crypto.randomBytes(24).toString('hex');

// Covered operations: every money/stock-moving POST/PUT/DELETE found in the
// route audit. `record: false` = mutex-only (own idempotency mechanism,
// see header). Patterns match the full /api path after method-spoof
// rewriting in index.js.
const ID = '\\d+';
const OPERATIONS = [
  // Own mechanism (entity-column key + canonical hash) — serialize only.
  { method: 'POST', pattern: /^\/api\/sale-invoices$/, name: 'POST /api/sale-invoices', record: false },
  { method: 'POST', pattern: /^\/api\/payments$/, name: 'POST /api/payments', record: false },
  { method: 'POST', pattern: new RegExp(`^/api/purchase-orders/${ID}/receive$`), name: 'POST /api/purchase-orders/:id/receive', record: false },
  // Sale invoice edit / void / cheque / delete (create is above).
  { method: 'PUT', pattern: new RegExp(`^/api/sale-invoices/${ID}$`), name: 'PUT /api/sale-invoices/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/sale-invoices/${ID}$`), name: 'DELETE /api/sale-invoices/:id' },
  { method: 'POST', pattern: new RegExp(`^/api/sale-invoices/${ID}/reverse$`), name: 'POST /api/sale-invoices/:id/reverse' },
  { method: 'POST', pattern: new RegExp(`^/api/sale-invoices/${ID}/cheque-status$`), name: 'POST /api/sale-invoices/:id/cheque-status' },
  // Purchase invoices.
  { method: 'POST', pattern: /^\/api\/purchase-invoices$/, name: 'POST /api/purchase-invoices' },
  { method: 'PUT', pattern: new RegExp(`^/api/purchase-invoices/${ID}$`), name: 'PUT /api/purchase-invoices/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/purchase-invoices/${ID}$`), name: 'DELETE /api/purchase-invoices/:id' },
  { method: 'POST', pattern: new RegExp(`^/api/purchase-invoices/${ID}/reverse$`), name: 'POST /api/purchase-invoices/:id/reverse' },
  { method: 'POST', pattern: new RegExp(`^/api/purchase-invoices/${ID}/cheque-status$`), name: 'POST /api/purchase-invoices/:id/cheque-status' },
  // Payments beyond create (create is above; supplier pay-all is a single
  // payment with many allocations through create).
  { method: 'POST', pattern: /^\/api\/payments\/apply-credits$/, name: 'POST /api/payments/apply-credits' },
  { method: 'POST', pattern: new RegExp(`^/api/payments/${ID}/reverse$`), name: 'POST /api/payments/:id/reverse' },
  { method: 'POST', pattern: new RegExp(`^/api/payments/${ID}/allocate$`), name: 'POST /api/payments/:id/allocate' },
  { method: 'POST', pattern: new RegExp(`^/api/payments/${ID}/cheque-status$`), name: 'POST /api/payments/:id/cheque-status' },
  // Returns.
  { method: 'POST', pattern: /^\/api\/sale-returns$/, name: 'POST /api/sale-returns' },
  { method: 'PUT', pattern: new RegExp(`^/api/sale-returns/${ID}$`), name: 'PUT /api/sale-returns/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/sale-returns/${ID}$`), name: 'DELETE /api/sale-returns/:id' },
  { method: 'POST', pattern: /^\/api\/purchase-returns$/, name: 'POST /api/purchase-returns' },
  { method: 'PUT', pattern: new RegExp(`^/api/purchase-returns/${ID}$`), name: 'PUT /api/purchase-returns/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/purchase-returns/${ID}$`), name: 'DELETE /api/purchase-returns/:id' },
  // Cash drawer (open/close align Cash in Hand; transaction = deposit /
  // withdrawal / payout; reconcile posts variance adjustments).
  { method: 'POST', pattern: /^\/api\/cash-drawer\/open$/, name: 'POST /api/cash-drawer/open' },
  { method: 'POST', pattern: /^\/api\/cash-drawer\/transaction$/, name: 'POST /api/cash-drawer/transaction' },
  { method: 'POST', pattern: /^\/api\/cash-drawer\/close$/, name: 'POST /api/cash-drawer/close' },
  { method: 'POST', pattern: /^\/api\/cash-drawer\/reconcile$/, name: 'POST /api/cash-drawer/reconcile' },
  // Expenses.
  { method: 'POST', pattern: /^\/api\/expenses$/, name: 'POST /api/expenses' },
  { method: 'POST', pattern: /^\/api\/expenses\/process-recurring$/, name: 'POST /api/expenses/process-recurring' },
  { method: 'PUT', pattern: new RegExp(`^/api/expenses/${ID}$`), name: 'PUT /api/expenses/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/expenses/${ID}$`), name: 'DELETE /api/expenses/:id' },
  // Financial accounts.
  { method: 'POST', pattern: /^\/api\/accounts\/transfer$/, name: 'POST /api/accounts/transfer' },
  { method: 'POST', pattern: /^\/api\/accounts\/seed-defaults$/, name: 'POST /api/accounts/seed-defaults' },
  { method: 'POST', pattern: /^\/api\/accounts$/, name: 'POST /api/accounts' },
  { method: 'PUT', pattern: new RegExp(`^/api/accounts/${ID}$`), name: 'PUT /api/accounts/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/accounts/${ID}$`), name: 'DELETE /api/accounts/:id' },
  { method: 'POST', pattern: new RegExp(`^/api/accounts/${ID}/adjust$`), name: 'POST /api/accounts/:id/adjust' },
  // Journal entries.
  { method: 'POST', pattern: /^\/api\/accounting\/journal-entries$/, name: 'POST /api/accounting/journal-entries' },
  { method: 'POST', pattern: new RegExp(`^/api/accounting/journal-entries/${ID}/reverse$`), name: 'POST /api/accounting/journal-entries/:id/reverse' },
  // Stock movements.
  { method: 'POST', pattern: /^\/api\/stock-adjustments$/, name: 'POST /api/stock-adjustments' },
  { method: 'PUT', pattern: new RegExp(`^/api/stock-adjustments/${ID}$`), name: 'PUT /api/stock-adjustments/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/stock-adjustments/${ID}$`), name: 'DELETE /api/stock-adjustments/:id' },
  { method: 'POST', pattern: /^\/api\/stock-disposals$/, name: 'POST /api/stock-disposals' },
  { method: 'POST', pattern: new RegExp(`^/api/stock-disposals/${ID}/dispose$`), name: 'POST /api/stock-disposals/:id/dispose' },
  { method: 'POST', pattern: new RegExp(`^/api/stock-disposals/${ID}/restore$`), name: 'POST /api/stock-disposals/:id/restore' },
  { method: 'POST', pattern: new RegExp(`^/api/stocktake-sessions/${ID}/finalize$`), name: 'POST /api/stocktake-sessions/:id/finalize' },
  // Party ledgers: manual entries + settle-invoice (records a payment).
  // /rebuild is excluded — it recomputes derived rows and is idempotent
  // by construction.
  { method: 'POST', pattern: /^\/api\/customer-ledger$/, name: 'POST /api/customer-ledger' },
  { method: 'PUT', pattern: /^\/api\/customer-ledger\/bulk$/, name: 'PUT /api/customer-ledger/bulk' },
  { method: 'DELETE', pattern: new RegExp(`^/api/customer-ledger/${ID}$`), name: 'DELETE /api/customer-ledger/:id' },
  { method: 'POST', pattern: /^\/api\/customer-ledger\/settle-invoice$/, name: 'POST /api/customer-ledger/settle-invoice' },
  { method: 'POST', pattern: /^\/api\/supplier-ledger$/, name: 'POST /api/supplier-ledger' },
  { method: 'PUT', pattern: /^\/api\/supplier-ledger\/bulk$/, name: 'PUT /api/supplier-ledger/bulk' },
  { method: 'DELETE', pattern: new RegExp(`^/api/supplier-ledger/${ID}$`), name: 'DELETE /api/supplier-ledger/:id' },
  { method: 'POST', pattern: /^\/api\/supplier-ledger\/settle-invoice$/, name: 'POST /api/supplier-ledger/settle-invoice' },
  // HR money: advances, payroll generation/payment.
  { method: 'POST', pattern: /^\/api\/hr\/advances$/, name: 'POST /api/hr/advances' },
  { method: 'POST', pattern: /^\/api\/hr\/payroll-runs\/generate$/, name: 'POST /api/hr/payroll-runs/generate' },
  { method: 'PUT', pattern: new RegExp(`^/api/hr/payroll-items/${ID}$`), name: 'PUT /api/hr/payroll-items/:id' },
  { method: 'POST', pattern: new RegExp(`^/api/hr/payroll-items/${ID}/pay$`), name: 'POST /api/hr/payroll-items/:id/pay' },
  { method: 'POST', pattern: new RegExp(`^/api/hr/payroll-runs/${ID}/pay-all$`), name: 'POST /api/hr/payroll-runs/:id/pay-all' },
  // Draft posting creates a real invoice (delegates over loopback; the
  // inner call carries the internal marker, this record covers it).
  { method: 'POST', pattern: new RegExp(`^/api/invoice-drafts/${ID}/post$`), name: 'POST /api/invoice-drafts/:id/post' },
  // Product create can carry an opening quantity (stock from nothing);
  // update sets absolute values (replay-safe) and stays uncovered.
  { method: 'POST', pattern: /^\/api\/products$/, name: 'POST /api/products' },
  // Bulk imports carrying opening balances / stock.
  { method: 'POST', pattern: /^\/api\/(customers|suppliers|products)\/import\/commit$/, name: 'POST /api/:resource/import/commit' },
];

function matchOperation(method, path) {
  for (const op of OPERATIONS) {
    if (op.method === method && op.pattern.test(path)) return op;
  }
  return null;
}

// Canonical form for fingerprinting: sorted keys, numeric strings coerced
// (multipart forms send every field as a string; a JSON retry of the same
// action must hash equal), the key itself and method-spoof field removed,
// uploaded-file paths normalised (multer mints a random filename per
// upload, so the same action retried with the same image must not 409).
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (k === 'idempotency_key' || k === '_method') continue;
      if (value[k] === undefined) continue;
      out[k] = canonicalize(value[k]);
    }
    return out;
  }
  if (typeof value === 'string') {
    const v = value.trim();
    if (/^uploads\/\d+-[a-z0-9]+-/i.test(v)) return 'uploads/<file>';
    if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(v)) return Number(v);
    return value;
  }
  return value === undefined ? null : value;
}

function fingerprint(req) {
  const query = { ...(req.query || {}) };
  delete query._method;
  const canonical = {
    method: req.method,
    path: req.path,
    query: canonicalize(query),
    body: canonicalize(req.body || {}),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

// One queue for every covered financial mutation (see header, point 4).
let warnedMysqlIdempotency = false;
let queueChain = Promise.resolve();
function acquireQueue() {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const prev = queueChain;
  queueChain = prev.then(() => held);
  return prev.then(() => release);
}

const isSqlite = Boolean(pool.__sqlite);
let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = (async () => {
      // The live shop DB is not migrated at boot, so the table must
      // self-create (same pattern as other ensure-helpers); fresh
      // installs also get it from schema + migrations.
      const ddl = isSqlite
        ? `CREATE TABLE IF NOT EXISTS idempotency_records (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             user_id INTEGER NOT NULL,
             terminal_id INTEGER NOT NULL DEFAULT 0,
             operation VARCHAR(160) NOT NULL,
             idempotency_key VARCHAR(191) NOT NULL,
             payload_hash VARCHAR(64) NOT NULL,
             response_status INTEGER NOT NULL,
             response_body TEXT NULL,
             created_at BIGINT NOT NULL,
             expires_at BIGINT NOT NULL,
             UNIQUE (user_id, terminal_id, operation, idempotency_key)
           )`
        : `CREATE TABLE IF NOT EXISTS idempotency_records (
             id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
             user_id BIGINT UNSIGNED NOT NULL,
             terminal_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
             operation VARCHAR(160) NOT NULL,
             idempotency_key VARCHAR(191) NOT NULL,
             payload_hash VARCHAR(64) NOT NULL,
             response_status INT NOT NULL,
             response_body MEDIUMTEXT NULL,
             created_at BIGINT NOT NULL,
             expires_at BIGINT NOT NULL,
             PRIMARY KEY (id),
             UNIQUE KEY idempotency_records_scope_unique (user_id, terminal_id, operation, idempotency_key),
             KEY idempotency_records_expires_idx (expires_at)
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
      await pool.query(ddl);
      if (isSqlite) {
        await pool.query('CREATE INDEX IF NOT EXISTS idempotency_records_expires_idx ON idempotency_records (expires_at)')
          .catch(() => {});
      }
    })().catch((e) => { tableReady = null; throw e; });
  }
  return tableReady;
}

// Opportunistic expiry cleanup, at most once an hour per process. Also
// releases sale/payment entity-column keys past the TTL so those
// mechanisms expire on the same window; internal return-credit keys
// (sale_return:<id> / purchase_return:<id>) are permanent by design.
let lastCleanupAt = 0;
async function cleanupExpired(force = false) {
  const now = Date.now();
  if (!force && now - lastCleanupAt < 60 * 60 * 1000) return;
  lastCleanupAt = now;
  await ensureTable();
  await pool.query('DELETE FROM idempotency_records WHERE expires_at < ?', [now]);
  const cutoffExpr = isSqlite ? "datetime('now', '-72 hours')" : 'NOW() - INTERVAL 72 HOUR';
  await pool.query(
    `UPDATE sale_invoices SET idempotency_key = NULL, idempotency_payload_hash = NULL
     WHERE idempotency_key IS NOT NULL AND created_at < ${cutoffExpr}`
  ).catch(() => {});
  await pool.query(
    `UPDATE payments SET idempotency_key = NULL, idempotency_payload_hash = NULL
     WHERE idempotency_key IS NOT NULL AND created_at < ${cutoffExpr}
       AND idempotency_key NOT LIKE 'sale_return:%'
       AND idempotency_key NOT LIKE 'purchase_return:%'`
  ).catch(() => {});
}

function extractKey(req) {
  const raw = req.headers['idempotency-key'] ?? (req.body && req.body.idempotency_key);
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  return String(raw).trim();
}

function storedBody(body) {
  let text;
  try { text = JSON.stringify(body === undefined ? null : body); } catch { text = null; }
  if (text && Buffer.byteLength(text) > MAX_STORED_BODY_BYTES) {
    const minimal = { message: 'Operation already completed', already_posted: true };
    if (body && typeof body === 'object') {
      for (const k of ['id', 'posted_number', 'payment_number', 'message']) {
        if (body[k] !== undefined) minimal[k] = body[k];
      }
    }
    text = JSON.stringify(minimal);
  }
  return text;
}

async function financialIdempotency(req, res, next) {
  try {
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
    const op = matchOperation(req.method, req.path);
    if (!op) return next();
    // Nested loopback delegation (draft post): the outer request already
    // holds the queue + transaction and records the operation.
    if (req.headers[INTERNAL_HEADER] === INTERNAL_MARKER) return next();

    // Resolve the actor for scoping. An invalid/absent token passes
    // through untouched — the router's authMiddleware answers 401 and
    // nothing is recorded or serialized on an unauthenticated call.
    const header = req.headers.authorization || '';
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!bearer) return next();
    const tokenRow = await findTokenRow(bearer).catch(() => null);
    if (!tokenRow || tokenExpired(tokenRow) || tokenRow.name === 'booker_device') return next();
    const userId = Number(tokenRow.tokenable_id);
    const terminal = await resolveRequestTerminal(req).catch(() => null);
    const terminalId = terminal ? Number(terminal.id) : 0;

    const key = op.record === false ? null : extractKey(req);
    if (key && key.length > MAX_KEY_LENGTH) {
      return res.status(422).json({
        message: 'The given data was invalid.',
        errors: { idempotency_key: [`The idempotency key must not be greater than ${MAX_KEY_LENGTH} characters.`] },
      });
    }

    const release = await acquireQueue();
    let released = false;
    const releaseOnce = () => { if (!released) { released = true; release(); } };

    if (!key) {
      // No key (or own-mechanism endpoint): serialize only, preserve the
      // documented each-POST-creates behaviour.
      res.once('finish', releaseOnce);
      res.once('close', releaseOnce);
      return next();
    }

    const hash = fingerprint(req);
    await ensureTable();
    await cleanupExpired().catch(() => {});
    const [rows] = await pool.query(
      `SELECT * FROM idempotency_records
       WHERE user_id = ? AND terminal_id = ? AND operation = ? AND idempotency_key = ? LIMIT 1`,
      [userId, terminalId, op.name, key]
    );
    if (rows.length) {
      const row = rows[0];
      if (Number(row.expires_at) > Date.now()) {
        releaseOnce();
        if (row.payload_hash !== hash) {
          let original = {};
          try { original = JSON.parse(row.response_body || '{}') || {}; } catch { /* ignore */ }
          return res.status(409).json({
            message: 'Idempotency key already used with a different payload. The original operation already completed — start a new operation instead of retrying this one with different details.',
            ...(original.id !== undefined ? { id: original.id } : {}),
            ...(original.posted_number !== undefined ? { posted_number: original.posted_number } : {}),
            already_posted: true,
            payload_mismatch: true,
          });
        }
        let body = null;
        try { body = JSON.parse(row.response_body || 'null'); } catch { /* ignore */ }
        res.set('Idempotency-Replayed', 'true');
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          return res.status(Number(row.response_status)).json({ ...body, already_posted: true, idempotent_replay: true });
        }
        return res.status(Number(row.response_status)).json(body);
      }
      // Expired: the key is free again.
      await pool.query('DELETE FROM idempotency_records WHERE id = ?', [row.id]);
    }

    // Outer transaction: handler transactions nest as savepoints on
    // SQLite, so the record inserted below commits atomically with the
    // mutation. The handler's response is captured and only sent after
    // commit (2xx) / rollback (anything else — a failed operation is
    // never recorded, so the same key may retry it).
    // On MySQL the handler runs on its own pooled connection, so an
    // outer transaction here would cover nothing but an idle connection:
    // skip it, insert the record after handler success (autocommit),
    // and warn once. Multi-terminal requires SQLite (see header).
    const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
    if (!isSqlite && !warnedMysqlIdempotency) {
      warnedMysqlIdempotency = true;
      console.warn('[idempotency] MySQL driver: idempotency records are not atomic with the mutation. Multi-terminal operation requires SQLite.');
    }
    const conn = await pool.getConnection();
    if (isSqlite) await conn.beginTransaction();
    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    const origEnd = res.end.bind(res);
    let captured = null;
    let finalized = false;
    const finalize = async () => {
      if (finalized || !captured) return;
      finalized = true;
      res.json = origJson;
      res.send = origSend;
      res.end = origEnd;
      const { status, body } = captured;
      try {
        if (status >= 200 && status < 300) {
          const now = Date.now();
          await conn.query(
            `INSERT INTO idempotency_records
               (user_id, terminal_id, operation, idempotency_key, payload_hash,
                response_status, response_body, created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, terminalId, op.name, key, hash, status, storedBody(body), now, now + KEY_TTL_MS]
          );
          if (isSqlite) await conn.commit();
        } else if (isSqlite) {
          await conn.rollback();
        }
      } catch (e) {
        // Commit/record failure: the mutation must not be reported as
        // done. Roll back whatever is still open and answer 500 — the
        // client retries with the same key and either replays (if the
        // commit actually landed) or executes exactly once.
        if (isSqlite) await conn.rollback().catch(() => {});
        releaseOnce();
        conn.release();
        if (!res.headersSent && !res.writableEnded) {
          return origJson.call(res.status(500), { message: 'Server error' });
        }
        return;
      }
      conn.release();
      releaseOnce();
      if (res.writableEnded) return;
      res.status(status);
      if (body !== null && typeof body === 'object') return origJson(body);
      return origSend(body === undefined ? '' : body);
    };
    const capture = (body) => {
      if (captured) return res;
      captured = { status: res.statusCode || 200, body };
      // Finalize on the next tick so a handler that returns
      // res.json(...) and then does synchronous follow-up work is not
      // cut off mid-flight; the queue stays held until commit.
      setImmediate(() => { finalize().catch(() => {}); });
      return res;
    };
    res.json = (body) => capture(body);
    res.send = (body) => capture(body);
    res.end = (chunk) => capture(typeof chunk === 'string' || Buffer.isBuffer(chunk) ? chunk : undefined);
    // If the client disconnects mid-handler, do NOT roll back under the
    // still-running handler (its later writes would autocommit partial
    // work). finalize() runs when the handler responds; sending to a
    // dead socket is skipped there. The queue is held until then, which
    // is exactly the exactly-once guarantee.
    return next();
  } catch (e) {
    return next(e);
  }
}

module.exports = {
  financialIdempotency,
  matchOperation,
  OPERATIONS,
  fingerprint,
  canonicalize,
  cleanupExpired,
  ensureTable,
  KEY_TTL_MS,
  INTERNAL_HEADER,
  INTERNAL_MARKER,
};
