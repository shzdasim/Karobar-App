// Actor context + actor-events audit log (multi-terminal Phase 0.3,
// hardened in Phase 1A).
//
// authMiddleware resolves the acting user and — ONLY from a validated
// terminal credential header, never from a client-supplied terminal_id —
// the acting terminal, and stores both in an AsyncLocalStorage context for
// the request. Money choke points (accounts deposit/withdraw/mirror,
// expense helper, payment service) read the terminal from here, so every
// cash movement is stamped without threading a parameter through dozens of
// call sites. Background jobs and internal calls without a credential get
// terminal_id = null (= server / standalone / legacy), which is exactly the
// pre-multi-terminal behaviour.
//
// actor_events is the audit log for the actions the live billing window
// and per-terminal reporting care about: void/cancel (reversals, deletes),
// discount/credit overrides, drawer open/close/payout/deposit, account
// adjustments, terminal registry changes.
//
// Phase 1A atomicity rule (ChatGPT Phase 0 review condition): CRITICAL
// events — void, cancel, discount_override, credit_override,
// drawer_payout, drawer_deposit, drawer_open, drawer_close (open/close
// align Cash in Hand, so they move money too), account_adjustment —
// commit in the SAME transaction as the money action they describe.
// Every call site already passes its transaction connection; if the
// audit insert fails, emitActorEvent THROWS and the caller's
// transaction rolls the money action back. A drawer payout or invoice
// void without a durable audit record is an accountability hole, not a
// logging inconvenience. Non-critical/telemetry events stay
// best-effort: failures are swallowed and never block the action.
//
// The live shop DB is not migrated at boot, so the table self-creates
// at runtime (same pattern as idempotency_records) — otherwise the
// atomic rule would break every void/payout on an unmigrated DB
// instead of protecting it.
const { AsyncLocalStorage } = require('async_hooks');
const { pool } = require('../db');

const storage = new AsyncLocalStorage();

const CRITICAL_ACTIONS = new Set([
  'void',
  'cancel',
  'discount_override',
  'credit_override',
  'rx_override',
  'clinical_override',
  'drawer_payout',
  'drawer_deposit',
  'drawer_open',
  'drawer_close',
  'account_adjustment',
]);

function isCriticalAction(action) {
  return CRITICAL_ACTIONS.has(String(action || ''));
}

function runWithActor(actor, fn) {
  return storage.run(actor || {}, fn);
}

function currentActor() {
  return storage.getStore() || {};
}

// The validated terminal id for this request, or null. This is the ONLY
// source stamping code may use — req.body.terminal_id and friends are
// client claims and are ignored everywhere (no terminal impersonation).
function currentTerminalId() {
  const t = currentActor().terminalId;
  return t === undefined || t === null ? null : Number(t);
}

function terminalIdOf(req) {
  return req && req.terminal && req.terminal.id ? Number(req.terminal.id) : null;
}

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
let tableReady = null;
function ensureActorEventsTable() {
  if (!tableReady) {
    tableReady = (async () => {
      const ddl = isSqlite
        ? `CREATE TABLE IF NOT EXISTS actor_events (
             id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
             user_id INTEGER NULL,
             terminal_id INTEGER NULL,
             action VARCHAR(60) NOT NULL,
             entity_type VARCHAR(120) NULL,
             entity_id INTEGER NULL,
             detail TEXT NULL,
             created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at TEXT NULL DEFAULT CURRENT_TIMESTAMP,
             CONSTRAINT actor_events_user_id_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
           )`
        : `CREATE TABLE IF NOT EXISTS actor_events (
             id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
             user_id BIGINT UNSIGNED NULL,
             terminal_id BIGINT UNSIGNED NULL,
             action VARCHAR(60) NOT NULL,
             entity_type VARCHAR(120) NULL,
             entity_id BIGINT UNSIGNED NULL,
             detail JSON NULL,
             created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
             updated_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
             PRIMARY KEY (id),
             KEY idx_actor_events_user_id (user_id),
             KEY idx_actor_events_terminal_id (terminal_id),
             KEY idx_actor_events_entity (entity_type, entity_id),
             KEY idx_actor_events_action (action),
             KEY idx_actor_events_created_at (created_at),
             CONSTRAINT fk_actor_events_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
      await pool.query(ddl);
    })().catch((e) => { tableReady = null; throw e; });
  }
  return tableReady;
}

// Insert one actor_events row. `conn` may be a transaction connection or
// the pool. userId/terminalId default to the request actor context.
// Critical actions throw on failure (rolling back the caller's money
// transaction); telemetry actions never throw.
async function emitActorEvent(conn, { userId, terminalId, action, entityType, entityId, detail } = {}) {
  const critical = isCriticalAction(action);
  try {
    await ensureActorEventsTable();
    const actor = currentActor();
    await conn.query(
      `INSERT INTO actor_events (user_id, terminal_id, action, entity_type, entity_id, detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        userId !== undefined ? userId : (actor.userId ?? null),
        terminalId !== undefined ? terminalId : currentTerminalId(),
        String(action || '').slice(0, 60),
        entityType ? String(entityType).slice(0, 120) : null,
        entityId !== undefined && entityId !== null ? Number(entityId) : null,
        detail === undefined || detail === null
          ? null
          : JSON.stringify(detail).slice(0, 2000),
      ]
    );
  } catch (e) {
    if (critical) {
      // If the table self-create landed inside a transaction that is
      // about to roll back, forget the cached ensure so the next
      // attempt re-creates it instead of failing forever.
      tableReady = null;
      throw e;
    }
    // Telemetry audit must never break the action it describes.
  }
}

// Malik: a PO -> Purchase Invoice (or Scan/OCR matched to a PO)
// converted draft may be saved under a DIFFERENT supplier than the
// PO's — everything in the draft is changeable. The PO keeps its own
// supplier and the receipt still drives PO status; this audit row is
// where the original PO supplier stays on record for that invoice.
// No-op when the suppliers match. Non-critical: never blocks a save.
async function emitSupplierChangedFromPo(conn, {
  invoiceId, postedNumber, purchaseOrderId, poSupplierId,
  invoiceSupplierId, previousInvoiceSupplierId = null, source = null,
} = {}) {
  if (!purchaseOrderId || !poSupplierId || !invoiceSupplierId) return false;
  if (Number(poSupplierId) === Number(invoiceSupplierId)) return false;
  await emitActorEvent(conn, {
    action: 'supplier_changed_from_po',
    entityType: 'purchase_invoice',
    entityId: invoiceId,
    detail: {
      posted_number: postedNumber || null,
      purchase_order_id: Number(purchaseOrderId),
      po_supplier_id: Number(poSupplierId),
      invoice_supplier_id: Number(invoiceSupplierId),
      previous_invoice_supplier_id: previousInvoiceSupplierId
        ? Number(previousInvoiceSupplierId) : null,
      source: source || null,
    },
  });
  return true;
}

// Malik: sale/wholesale prices typed on a purchase (manual, PO
// receipt, Scan/OCR) update the product automatically on save —
// no popup, no tick needed. This audit row is the record of what
// changed: old -> new per product, on the purchase invoice.
// items: purchase rows carrying the typed prices; oldById: Map of
// product rows BEFORE the save applied them. Non-critical.
const PRICE_FIELDS = ['pack_sale_price', 'unit_sale_price',
  'whole_sale_pack_price', 'whole_sale_unit_price'];
async function emitProductPriceUpdates(conn, {
  invoiceId, postedNumber, source = null, items = [], oldById = new Map(),
} = {}) {
  const changes = [];
  const seen = new Set();
  for (const it of items || []) {
    const pid = Number(it?.product_id || 0);
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    const old = oldById.get(pid);
    if (!old) continue;
    const diff = {};
    for (const f of PRICE_FIELDS) {
      const next = it[f] === undefined || it[f] === null ? null : Number(it[f]);
      const prev = old[f] === undefined || old[f] === null ? null : Number(old[f]);
      if (next !== null && next > 0 && Math.abs(next - (prev || 0)) > 0.004) {
        diff[f] = { old: prev, new: next };
      }
    }
    if (Object.keys(diff).length) {
      changes.push({ product_id: pid, name: old.name || it.product_name || null, ...diff });
    }
  }
  if (!changes.length) return false;
  await emitActorEvent(conn, {
    action: 'product_price_update',
    entityType: 'purchase_invoice',
    entityId: invoiceId,
    detail: { posted_number: postedNumber || null, source, changes },
  });
  return true;
}

module.exports = {
  runWithActor,
  currentActor,
  currentTerminalId,
  terminalIdOf,
  emitActorEvent,
  emitSupplierChangedFromPo,
  emitProductPriceUpdates,
  ensureActorEventsTable,
  isCriticalAction,
  CRITICAL_ACTIONS,
};
