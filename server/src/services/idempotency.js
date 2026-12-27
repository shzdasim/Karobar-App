// Financial-mutation idempotency (multi-terminal Phase 0.5).
//
// Audit of what existed before this module (2026-12-12):
//   - POST /api/sale-invoices: body `idempotency_key` or `Idempotency-Key`
//     header, stored on sale_invoices.idempotency_key (unique index) with a
//     canonical payload hash (SQ4/SQ5-BUG-01). Same key + same payload ->
//     200 already_posted with the original invoice; same key + different
//     payload -> 409. In-flight/completed in-memory maps scoped per user;
//     the DB lookup was by key alone. (Then: a reversed sale released its
//     key — SUPERSEDED by correction 2, see below.)
//   - POST /api/payments: body `idempotency_key` only, stored on
//     payments.idempotency_key (unique) + payload hash (SQ6-BUG-07), same
//     replay/409 semantics (reversed payment then released its key —
//     SUPERSEDED by correction 2). Record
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
// re-picks). Those four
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
//   5. Expires the stored RESPONSE BODY after 72h, but keeps a permanent
//      compact tombstone (Phase 1A): scope + key + payload fingerprint +
//      result entity reference stay forever, so a replay after body
//      expiry returns already_posted with the entity reference and never
//      re-executes; same key + different payload still 409s. Cleanup
//      converts expired rows to tombstones instead of deleting them.
//      Sale/payment entity-column keys are retained permanently on the
//      entity row itself (key + payload hash are already compact; the
//      entity row IS the tombstone). Correction 2 (ChatGPT Phase 1A
//      review): reversal NEVER releases the original key — a delayed
//      retry after reversal returns the original entity with its
//      reversed status visible, never recreates it; same key +
//      different payload 409s forever. The reversal is a separate
//      covered operation with its own key. A hard-deleted sale writes
//      a permanent tombstone row here before the entity row goes
//      (recordEntityTombstone), so its key is never reusable either.
//      They are no longer expired by cleanup.
//   6. Server mode (Phase 1A): when settings.server_mode is on, a covered
//      financial mutation WITHOUT an idempotency key is rejected 422 —
//      the server enforces the protection instead of trusting every
//      caller to participate. Entity-column endpoints keep their own
//      mechanism/scope/reversal rules, but the key must be present
//      (sale/payment: header or body key; PO receive: receipt_key).
//      With server mode off, no-key each-POST-creates is preserved
//      exactly (standalone behaviour unchanged).
//   7. Terminal identity (Phase 1A + correction 1): a credential that
//      matches a blocked/revoked registry row is REFUSED for financial
//      mutations (403 terminal_identity_refused), never silently
//      downgraded to unattributed — a blocked counter must not keep
//      selling as "the server". In SERVER MODE a covered financial
//      mutation additionally REQUIRES an authorized terminal identity:
//      missing credential -> 401 terminal_identity_missing, unknown /
//      malformed / wrong-secret -> 401 terminal_identity_invalid. The
//      server PC is not an exception: it presents its own server-row
//      credential (issued/rotated by an admin, held by the 1C shell in
//      safeStorage). Standalone mode: missing/invalid identity proceeds
//      exactly as before; only known-refused is rejected. Back-office
//      and read endpoints are not in OPERATIONS and are never gated by
//      terminal identity. The internal loopback marker (draft-post
//      inner create) bypasses this middleware entirely because the
//      OUTER draft-post request already passed the identity + key
//      gates and holds the queue; the inner call forwards the same
//      terminal credential so attribution stamps the posting counter.
//      Booker convert-to-invoice is NOT marker-exempt: it forwards the
//      desk caller's terminal credential to the inner sale create, so
//      in server mode conversion requires an authorized terminal at
//      the desk, exactly like ringing the sale there.
//
// Replay contract (tombstone / already_posted responses): the body
// carries already_posted: true, idempotent_replay: true, the result
// entity id (id + result_entity_id) and result_entity_type (the
// operation name). The client must treat this as "the original
// operation already completed" — never as a new transaction — and
// fetch the original entity by id for display: sale invoice
// GET /api/sale-invoices/:id, payment GET /api/payments/:id, purchase
// invoice GET /api/purchase-invoices/:id (other operations: the
// entity's own GET by id). Entity-column replays (sale/payment
// create) return the original entity directly, including its current
// status — a reversed original replays with status 'reversed'.
//
// Requests WITHOUT a key keep today's documented behaviour in standalone
// mode: each one creates (raw API clients must send a key for dedup).
// The frontend now always sends a key for covered operations (see
// resources/js/utils/idempotency.js + axiosSetup interceptor).
//
// Nested internal calls: invoice-draft posting delegates over loopback
// HTTP to sale/purchase-invoice create while already holding the queue +
// outer transaction. It forwards a per-boot internal marker header so the
// inner call does not deadlock on the queue or double-record; the outer
// draft-post record covers the whole operation atomically.
const crypto = require('crypto');
const { pool } = require('../db');
const { findTokenRow, tokenExpired, resolveTerminalCredential, TERMINAL_CREDENTIAL_HEADER } = require('../auth');
const { isServerModeOn } = require('./terminals');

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
  { method: 'POST', pattern: new RegExp(`^/api/sale-invoices/${ID}/convert-home-use$`), name: 'POST /api/sale-invoices/:id/convert-home-use' },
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
  { method: 'POST', pattern: new RegExp(`^/api/expenses/${ID}/cheque-status$`), name: 'POST /api/expenses/:id/cheque-status' },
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
  // Home use HU-: stock + journal writer, serialized like adjustments.
  { method: 'POST', pattern: /^\/api\/home-issues$/, name: 'POST /api/home-issues' },
  { method: 'POST', pattern: new RegExp(`^/api/home-issues/${ID}/reverse$`), name: 'POST /api/home-issues/:id/reverse' },
  { method: 'POST', pattern: /^\/api\/home-issues\/migration\/convert$/, name: 'POST /api/home-issues/migration/convert' },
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
  // HR money: advances, payroll generation/payment. Advance edit/delete
  // reverse + repost the treasury movement (full-page test: they were
  // the only unclassified mutating routes), so they are covered like
  // create/reverse — serialized, key-deduped, identity-gated.
  { method: 'POST', pattern: /^\/api\/hr\/advances$/, name: 'POST /api/hr/advances' },
  { method: 'PUT', pattern: new RegExp(`^/api/hr/advances/${ID}$`), name: 'PUT /api/hr/advances/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/hr/advances/${ID}$`), name: 'DELETE /api/hr/advances/:id' },
  { method: 'POST', pattern: new RegExp(`^/api/hr/advances/${ID}/reverse$`), name: 'POST /api/hr/advances/:id/reverse' },
  { method: 'POST', pattern: new RegExp(`^/api/hr/advances/${ID}/cheque-status$`), name: 'POST /api/hr/advances/:id/cheque-status' },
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
  // Phase 1D writer inventory gaps: batch stock writers (create adds
  // stock, update/delete/move change sellable stock), product delete
  // (stock removal), FBR fiscal submission (external, retry must not
  // double-submit).
  { method: 'POST', pattern: new RegExp(`^/api/products/${ID}/batches$`), name: 'POST /api/products/:id/batches' },
  { method: 'PUT', pattern: new RegExp(`^/api/batches/${ID}$`), name: 'PUT /api/batches/:id' },
  { method: 'DELETE', pattern: new RegExp(`^/api/batches/${ID}$`), name: 'DELETE /api/batches/:id' },
  { method: 'POST', pattern: new RegExp(`^/api/batches/${ID}/move-location$`), name: 'POST /api/batches/:id/move-location' },
  { method: 'DELETE', pattern: new RegExp(`^/api/products/${ID}$`), name: 'DELETE /api/products/:id' },
  { method: 'POST', pattern: /^\/api\/products\/bulk-destroy$/, name: 'POST /api/products/bulk-destroy' },
  { method: 'POST', pattern: new RegExp(`^/api/fbr/sale-invoices/${ID}/sync$`), name: 'POST /api/fbr/sale-invoices/:id/sync' },
  { method: 'POST', pattern: new RegExp(`^/api/fbr/sale-returns/${ID}/sync$`), name: 'POST /api/fbr/sale-returns/:id/sync' },
  { method: 'POST', pattern: /^\/api\/fbr\/retry-queue$/, name: 'POST /api/fbr/retry-queue' },
  // Insurance claim workflow: transition moves the receivable ledger
  // (approve/reject/cancel), cheque-status settles/reverses insurer
  // money. Claim PAYMENTS keep their own idempotency-key column
  // (excluded own-mechanism in writerInventory) and are not recorded
  // here, so a payment retry never double-records.
  { method: 'POST', pattern: new RegExp(`^/api/insurance/claims/${ID}/transition$`), name: 'POST /api/insurance/claims/:id/transition' },
  { method: 'POST', pattern: new RegExp(`^/api/insurance/claims/${ID}/payments/${ID}/cheque-status$`), name: 'POST /api/insurance/claims/:id/payments/:paymentId/cheque-status' },
  // Loyalty adjust: mutex-only (record: false) — the ledger row's own
  // idempotency key (adjust:<customer>:<key>) is the durable record and
  // adjustPoints 409s a same-key/different-points-or-reason reuse, so
  // generic recording would only double-record. Serialization makes
  // concurrent same-key adjusts exactly-once instead of racing the
  // ledger unique index.
  { method: 'POST', pattern: new RegExp(`^/api/loyalty/customers/${ID}/adjust$`), name: 'POST /api/loyalty/customers/:id/adjust', record: false },
  // Distribution money writers (Modules 2-3, 2026-12-27): claim
  // settlement posts credit-note payment / account deposit and its
  // cancel reverses it; recovery collect records a customer payment;
  // day-close can post the counted difference; gatepass create/
  // freight/issue can post the We-Pay freight expense, close collects
  // cash + posts returns, cancel reverses freight; rest-bonus
  // settle-end and late-discount create/approve post customer credit.
  { method: 'POST', pattern: new RegExp(`^/api/distribution/claims/${ID}/settle$`), name: 'POST /api/distribution/claims/:id/settle' },
  { method: 'POST', pattern: new RegExp(`^/api/distribution/claims/settlements/${ID}/apply$`), name: 'POST /api/distribution/claims/settlements/:id/apply' },
  { method: 'POST', pattern: new RegExp(`^/api/distribution/claims/settlements/${ID}/cancel$`), name: 'POST /api/distribution/claims/settlements/:id/cancel' },
  { method: 'POST', pattern: /^\/api\/distribution\/recovery\/collect$/, name: 'POST /api/distribution/recovery/collect' },
  { method: 'POST', pattern: /^\/api\/distribution\/books\/close$/, name: 'POST /api/distribution/books/close' },
  { method: 'POST', pattern: /^\/api\/distribution\/gatepasses$/, name: 'POST /api/distribution/gatepasses' },
  { method: 'POST', pattern: new RegExp(`^/api/distribution/gatepasses/${ID}/freight$`), name: 'POST /api/distribution/gatepasses/:id/freight' },
  { method: 'POST', pattern: new RegExp(`^/api/distribution/gatepasses/${ID}/issue$`), name: 'POST /api/distribution/gatepasses/:id/issue' },
  { method: 'POST', pattern: new RegExp(`^/api/distribution/gatepasses/${ID}/close$`), name: 'POST /api/distribution/gatepasses/:id/close' },
  { method: 'POST', pattern: new RegExp(`^/api/distribution/gatepasses/${ID}/cancel$`), name: 'POST /api/distribution/gatepasses/:id/cancel' },
  { method: 'POST', pattern: new RegExp(`^/api/distribution/rest-bonus/${ID}/settle-end$`), name: 'POST /api/distribution/rest-bonus/:id/settle-end' },
  { method: 'POST', pattern: /^\/api\/distribution\/late-discounts$/, name: 'POST /api/distribution/late-discounts' },
  { method: 'POST', pattern: new RegExp(`^/api/distribution/late-discounts/${ID}/approve$`), name: 'POST /api/distribution/late-discounts/:id/approve' },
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
             result_entity_type VARCHAR(160) NULL,
             result_entity_id INTEGER NULL,
             tombstoned_at BIGINT NULL,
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
             result_entity_type VARCHAR(160) NULL,
             result_entity_id BIGINT UNSIGNED NULL,
             tombstoned_at BIGINT NULL,
             created_at BIGINT NOT NULL,
             expires_at BIGINT NOT NULL,
             PRIMARY KEY (id),
             UNIQUE KEY idempotency_records_scope_unique (user_id, terminal_id, operation, idempotency_key),
             KEY idempotency_records_expires_idx (expires_at)
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
      await pool.query(ddl);
      // Phase 1A tombstone columns on pre-existing tables (live DB is
      // not migrated at boot). Duplicate-column errors are expected on
      // already-upgraded DBs and ignored.
      const extraCols = isSqlite
        ? [['result_entity_type', 'VARCHAR(160) NULL'], ['result_entity_id', 'INTEGER NULL'], ['tombstoned_at', 'BIGINT NULL']]
        : [['result_entity_type', 'VARCHAR(160) NULL'], ['result_entity_id', 'BIGINT UNSIGNED NULL'], ['tombstoned_at', 'BIGINT NULL']];
      for (const [col, def] of extraCols) {
        // NOTE: the SQLite shim can throw synchronously, so .catch on
        // the returned promise is not enough — wrap in try/catch.
        try { await pool.query(`ALTER TABLE idempotency_records ADD COLUMN ${col} ${def}`); } catch { /* already exists */ }
      }
      if (isSqlite) {
        await pool.query('CREATE INDEX IF NOT EXISTS idempotency_records_expires_idx ON idempotency_records (expires_at)')
          .catch(() => {});
      }
    })().catch((e) => { tableReady = null; throw e; });
  }
  return tableReady;
}

// Opportunistic expiry cleanup, at most once an hour per process.
// Phase 1A tombstones: expired rows are NOT deleted — the response
// body is dropped and the compact tombstone (scope, key, payload
// fingerprint, result entity reference) is kept permanently, so a
// late replay still returns already_posted and a late payload
// mismatch still 409s, forever. Sale/payment entity-column keys are
// likewise retained permanently on the entity row (reversal releases
// them, as before); cleanup no longer expires them.
let lastCleanupAt = 0;
async function cleanupExpired(force = false) {
  const now = Date.now();
  if (!force && now - lastCleanupAt < 60 * 60 * 1000) return;
  lastCleanupAt = now;
  await ensureTable();
  await pool.query(
    `UPDATE idempotency_records
     SET response_body = NULL, tombstoned_at = ?
     WHERE expires_at < ? AND tombstoned_at IS NULL`,
    [now, now]
  );
}

function extractKey(req) {
  const raw = req.headers['idempotency-key'] ?? (req.body && req.body.idempotency_key);
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  return String(raw).trim();
}

// Key presence for the server-mode mandatory check, including the
// entity-column endpoints' own key fields (PO receive: receipt_key).
function hasAnyKey(req, op) {
  if (extractKey(req)) return true;
  if (op && op.name === 'POST /api/purchase-orders/:id/receive') {
    const rk = req.body && req.body.receipt_key;
    return typeof rk === 'string' && rk.trim() !== '';
  }
  return false;
}

// Compact result reference kept on the tombstone after the response
// body expires: which entity the original operation produced.
function resultEntityRef(op, body) {
  let id = null;
  if (body && typeof body === 'object') {
    if (body.id !== undefined && body.id !== null) id = Number(body.id);
    else if (body.payment && body.payment.id !== undefined) id = Number(body.payment.id);
    else if (body.expense && body.expense.id !== undefined) id = Number(body.expense.id);
    else if (body.invoice && body.invoice.id !== undefined) id = Number(body.invoice.id);
  }
  return {
    type: op ? op.name : null,
    id: Number.isInteger(id) && id > 0 ? id : null,
  };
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
    const terminal = await resolveTerminalCredential(req.headers[TERMINAL_CREDENTIAL_HEADER])
      .catch(() => ({ invalid: true, reason: 'invalid' }));
    // Phase 1A: a credential matching a blocked/revoked terminal is
    // refused for money movement — never silently downgraded to
    // unattributed (a blocked counter must not keep selling as "the
    // server"). Reads are unaffected (authMiddleware). Pending rows
    // hold no credential (correction 3), so they resolve invalid, not
    // refused; the pending arm remains for any pre-fix row whose hash
    // somehow survived.
    if (terminal && terminal.refused) {
      const statusText = {
        pending: 'has not been authorized yet',
        blocked: 'is blocked by the shop admin',
        revoked: 'was revoked and must pair again',
      }[terminal.status] || `is ${terminal.status}`;
      return res.status(403).json({
        message: `This terminal ${statusText}. Financial operations are refused until an admin authorizes it on the shop server.`,
        code: 'terminal_identity_refused',
        terminal_status: terminal.status,
      });
    }
    const authorizedTerminal = terminal && terminal.status === 'authorized' && !terminal.invalid
      ? terminal : null;
    // Correction 1: server-mode identity enforcement. A covered
    // financial mutation in server mode requires an AUTHORIZED
    // terminal identity — missing/invalid is rejected, never
    // downgraded to unattributed (terminal_id NULL). No server-PC
    // exception: the server presents its own credential. Standalone
    // mode is byte-for-byte unchanged (missing/invalid proceeds).
    let serverMode = null;
    const serverModeOn = async () => {
      if (serverMode === null) serverMode = await isServerModeOn();
      return serverMode;
    };
    if (!authorizedTerminal && await serverModeOn()) {
      const missing = !terminal || terminal.reason === 'missing';
      return res.status(401).json({
        message: missing
          ? 'Server mode is on: financial operations require an authorized terminal identity. '
            + 'This request presented no terminal credential, so it cannot move money. '
            + 'Use a paired counter (or the shop server shell) and try again.'
          : 'Server mode is on: the terminal credential presented is not a recognized authorized terminal, '
            + 'so this financial operation is refused. Re-pair this counter on the shop server if it was revoked or rotated.',
        code: missing ? 'terminal_identity_missing' : 'terminal_identity_invalid',
      });
    }
    const terminalId = authorizedTerminal ? Number(authorizedTerminal.id) : 0;

    const key = op.record === false ? null : extractKey(req);
    if (key && key.length > MAX_KEY_LENGTH) {
      return res.status(422).json({
        message: 'The given data was invalid.',
        errors: { idempotency_key: [`The idempotency key must not be greater than ${MAX_KEY_LENGTH} characters.`] },
      });
    }

    // Phase 1A mandatory idempotency in server mode: every covered
    // financial mutation must carry a key, entity-column endpoints
    // included (their own mechanism still records/replays; presence is
    // what is enforced here). Standalone mode: unchanged.
    if (!hasAnyKey(req, op) && await serverModeOn()) {
      return res.status(422).json({
        message: 'Server mode is on: financial operations must carry an idempotency key '
          + '(Idempotency-Key header) so a lost response can never double-post money. '
          + 'Retry this operation with a unique key for this action.',
        errors: { idempotency_key: ['An idempotency key is required in server mode.'] },
      });
    }

    const release = await acquireQueue();
    let released = false;
    const releaseOnce = () => { if (!released) { released = true; release(); } };
    req.__idempotencyRelease = releaseOnce;

    if (!key) {
      // No key (or own-mechanism endpoint): serialize only, preserve the
      // documented each-POST-creates behaviour.
      res.once('finish', releaseOnce);
      res.once('close', releaseOnce);
      return next();
    }

    const hash = fingerprint(req);
    await ensureTable();
    try { await cleanupExpired(); } catch { /* cleanup is opportunistic */ }
    const [rows] = await pool.query(
      `SELECT * FROM idempotency_records
       WHERE user_id = ? AND terminal_id = ? AND operation = ? AND idempotency_key = ? LIMIT 1`,
      [userId, terminalId, op.name, key]
    );
    if (rows.length) {
      const row = rows[0];
      releaseOnce();
      // Payload mismatch 409s forever — tombstone or not, this key
      // already completed a different operation.
      if (row.payload_hash !== hash) {
        let original = {};
        try { original = JSON.parse(row.response_body || '{}') || {}; } catch { /* ignore */ }
        const refId = row.result_entity_id !== null && row.result_entity_id !== undefined
          ? Number(row.result_entity_id) : original.id;
        return res.status(409).json({
          message: 'Idempotency key already used with a different payload. The original operation already completed — start a new operation instead of retrying this one with different details.',
          ...(refId !== undefined && refId !== null ? { id: refId } : {}),
          ...(original.posted_number !== undefined ? { posted_number: original.posted_number } : {}),
          already_posted: true,
          payload_mismatch: true,
        });
      }
      const bodyExpired = Number(row.expires_at) <= Date.now() || row.tombstoned_at !== null && row.tombstoned_at !== undefined;
      if (!bodyExpired && row.response_body) {
        let body = null;
        try { body = JSON.parse(row.response_body || 'null'); } catch { /* ignore */ }
        res.set('Idempotency-Replayed', 'true');
        if (body && typeof body === 'object' && !Array.isArray(body)) {
          return res.status(Number(row.response_status)).json({ ...body, already_posted: true, idempotent_replay: true });
        }
        return res.status(Number(row.response_status)).json(body);
      }
      // Tombstone replay (Phase 1A): the response body has expired but
      // the operation is permanently recorded. Return already_posted
      // with the result entity reference — NEVER re-execute.
      if (!row.tombstoned_at) {
        try {
          await pool.query(
            'UPDATE idempotency_records SET response_body = NULL, tombstoned_at = ? WHERE id = ?',
            [Date.now(), row.id]
          );
        } catch { /* tombstone conversion retried by cleanup */ }
      }
      res.set('Idempotency-Replayed', 'true');
      return res.status(200).json({
        message: 'Operation already completed',
        already_posted: true,
        idempotent_replay: true,
        tombstone: true,
        ...(row.result_entity_id !== null && row.result_entity_id !== undefined
          ? { id: Number(row.result_entity_id) } : {}),
        result_entity_type: row.result_entity_type || op.name,
        result_entity_id: row.result_entity_id !== null && row.result_entity_id !== undefined
          ? Number(row.result_entity_id) : null,
      });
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
          const ref = resultEntityRef(op, body);
          await conn.query(
            `INSERT INTO idempotency_records
               (user_id, terminal_id, operation, idempotency_key, payload_hash,
                response_status, response_body, result_entity_type, result_entity_id,
                created_at, expires_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [userId, terminalId, op.name, key, hash, status, storedBody(body),
             ref.type, ref.id, now, now + KEY_TTL_MS]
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
    // Never leave the financial queue held by a failed setup path —
    // every later money mutation would hang behind it.
    if (req.__idempotencyRelease) req.__idempotencyRelease();
    return next(e);
  }
}

// Permanent tombstone for an entity-column operation whose entity row
// is about to be hard-deleted (sale-invoice delete, correction 2): the
// original key + entity payload fingerprint + entity reference are
// preserved in idempotency_records under the ORIGINAL scope
// (user/terminal from the entity row), so a delayed retry of the
// original create is answered from the tombstone and can never
// recreate the deleted entity. Written inside the delete transaction
// on `conn` — tombstone and delete commit or roll back together.
// INSERT IGNORE: a tombstone for this scope+key already existing is
// the same history, keep it.
async function recordEntityTombstone(conn, {
  userId, terminalId, operation, key, payloadHash, entityType, entityId, postedNumber,
}) {
  if (!key) return;
  await ensureTable();
  const now = Date.now();
  const body = JSON.stringify({
    message: 'Operation already completed',
    id: entityId !== undefined && entityId !== null ? Number(entityId) : null,
    ...(postedNumber ? { posted_number: postedNumber } : {}),
    status: 'deleted',
    already_posted: true,
  });
  await conn.query(
    `INSERT IGNORE INTO idempotency_records
       (user_id, terminal_id, operation, idempotency_key, payload_hash,
        response_status, response_body, result_entity_type, result_entity_id,
        tombstoned_at, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, 200, ?, ?, ?, ?, ?, ?)`,
    [Number(userId || 0), Number(terminalId || 0), operation, String(key),
     payloadHash || '', body, entityType || operation,
     entityId !== undefined && entityId !== null ? Number(entityId) : null,
     now, now, now]
  );
}

// Look up an entity-operation tombstone by key (any scope: entity keys
// are globally unique on the entity table, so a tombstone under a
// different scope is a cross-scope collision, exactly like a live
// entity row). Returns the row or null. Caller compares scope +
// payload fingerprint and answers replay/409 — never re-executes.
async function findEntityTombstone(conn, operation, key) {
  if (!key) return null;
  await ensureTable();
  const [rows] = await conn.query(
    `SELECT * FROM idempotency_records
     WHERE operation = ? AND idempotency_key = ? AND tombstoned_at IS NOT NULL
     ORDER BY id ASC LIMIT 1`,
    [operation, String(key)]
  );
  return rows[0] || null;
}

module.exports = {
  recordEntityTombstone,
  findEntityTombstone,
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
