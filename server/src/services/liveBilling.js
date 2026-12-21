// Live billing window (multi-terminal Phase 1E) — transactional outbox.
//
// Malik's requirement (2026-12-12): "for server or main pc we need a
// window which shows live billing so admin know which terminal has
// issued the bill and how much".
//
// ChatGPT plan-review condition (mandatory): the event must be durable
// BEFORE it is broadcast. A WebSocket message emitted from memory is
// lost if the server commits an invoice and crashes before the send.
// So every billing event is INSERTed into live_billing_events inside
// the SAME database transaction as the money action (sale / return /
// void / cancel). All committed, or none committed: a rolled-back sale
// leaves no event, and a committed sale always leaves one.
//
// A publisher then drains unpublished rows (published_at IS NULL) in
// sequence order to WebSocket subscribers (services/liveBillingWs.js)
// and stamps published_at. Crash between broadcast and stamp =>
// redelivery on restart; clients dedupe by `seq` (the row id). Crash
// between commit and publish => the row is still unpublished and the
// restarted publisher delivers it. Reconnecting windows catch up from
// their last seen seq (WS ?since= replay and/or
// GET /api/live-billing/recent?since=), so no bill is silently missed.
//
// Publisher wake-up discipline: emitBillingEvent runs INSIDE the money
// transaction and must never trigger a broadcast of uncommitted data
// (SQLite is one shared connection — a drain query issued mid-
// transaction would see the uncommitted row). Routes therefore call
// wakeLiveBillingPublisher() only AFTER their transaction commits.
// A slow interval drain is the safety net (crash recovery, a route
// that forgot to wake); it skips while an emit is younger than
// EMIT_QUIET_MS without a wake, i.e. while a money transaction that
// emitted an event is plausibly still open.
//
// The live shop DB may be unmigrated at boot, so the table self-creates
// at runtime (actor_events / idempotency_records precedent). Routes
// await ensureLiveBillingTable() BEFORE opening their transaction so
// the DDL never lands inside a transaction that might roll back.
const { pool } = require('../db');
const { currentActor, currentTerminalId } = require('./actorContext');
const { todayStr } = require('../helpers');

const EVENT_TYPES = new Set([
  'sale_created',
  'sale_return_created',
  'sale_void',
  'sale_cancelled',
  'sale_return_cancelled',
]);

const isSqlite = (process.env.DB_DRIVER || 'sqlite').toLowerCase() !== 'mysql';
let tableReady = null;
function ensureLiveBillingTable() {
  if (!tableReady) {
    tableReady = (async () => {
      // Terminals table must exist for the name/kind joins below even
      // on a DB that predates the 1A registry.
      try { await require('./terminals').ensureTerminalsTable(); } catch { /* joins degrade below */ }
      const ddl = isSqlite
        ? `CREATE TABLE IF NOT EXISTS live_billing_events (
             id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
             event_type VARCHAR(40) NOT NULL,
             entity_type VARCHAR(40) NOT NULL,
             entity_id INTEGER NULL,
             posted_number VARCHAR(255) NULL,
             user_id INTEGER NULL,
             terminal_id INTEGER NULL,
             amount NUMERIC(15,2) NOT NULL DEFAULT 0,
             payment_method VARCHAR(60) NULL,
             item_count INTEGER NULL,
             discount_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
             discount_percentage NUMERIC(15,2) NOT NULL DEFAULT 0,
             detail TEXT NULL,
             published_at TEXT NULL,
             created_at TEXT NULL DEFAULT CURRENT_TIMESTAMP
           )`
        : `CREATE TABLE IF NOT EXISTS live_billing_events (
             id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
             event_type VARCHAR(40) NOT NULL,
             entity_type VARCHAR(40) NOT NULL,
             entity_id BIGINT UNSIGNED NULL,
             posted_number VARCHAR(255) NULL,
             user_id BIGINT UNSIGNED NULL,
             terminal_id BIGINT UNSIGNED NULL,
             amount NUMERIC(15,2) NOT NULL DEFAULT 0,
             payment_method VARCHAR(60) NULL,
             item_count INT NULL,
             discount_amount NUMERIC(15,2) NOT NULL DEFAULT 0,
             discount_percentage NUMERIC(15,2) NOT NULL DEFAULT 0,
             detail JSON NULL,
             published_at DATETIME NULL,
             created_at DATETIME NULL DEFAULT CURRENT_TIMESTAMP,
             PRIMARY KEY (id),
             KEY idx_live_billing_unpublished (published_at, id),
             KEY idx_live_billing_created_at (created_at),
             KEY idx_live_billing_terminal (terminal_id)
           ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
      await pool.query(ddl);
      if (isSqlite) {
        await pool.query('CREATE INDEX IF NOT EXISTS idx_live_billing_unpublished ON live_billing_events (published_at, id)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_live_billing_created_at ON live_billing_events (created_at)');
        await pool.query('CREATE INDEX IF NOT EXISTS idx_live_billing_terminal ON live_billing_events (terminal_id)');
      }
    })().catch((e) => { tableReady = null; throw e; });
  }
  return tableReady;
}

// sale_invoices.order_request_id exists only after the Booker stage-2
// migration; the fresh-install schema does not carry it. Probe once
// (information_schema is shimmed for SQLite) so the Booker label join
// never breaks a fresh DB.
let orderColReady = null;
function hasOrderRequestColumn() {
  if (!orderColReady) {
    orderColReady = (async () => {
      try {
        const [rows] = await pool.query(
          `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sale_invoices'
             AND COLUMN_NAME IN ('order_request_id')`
        );
        return rows.length > 0;
      } catch {
        return false;
      }
    })();
  }
  return orderColReady;
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// Insert one outbox row. MUST be called with the money transaction's
// connection. Throws on failure — the caller's transaction rolls the
// money action back rather than posting a bill the admin window can
// never see (same atomicity rule as critical actor_events, 1A).
let lastEmitAt = 0;
let emitAwaitingWake = false;
async function emitBillingEvent(conn, {
  type, entityType, entityId, postedNumber,
  userId, terminalId, amount, paymentMethod, itemCount,
  discountAmount, discountPercentage, detail,
} = {}) {
  if (!EVENT_TYPES.has(type)) throw new Error(`Unknown live billing event type: ${type}`);
  await ensureLiveBillingTable();
  const actor = currentActor();
  const [ins] = await conn.query(
    `INSERT INTO live_billing_events
       (event_type, entity_type, entity_id, posted_number, user_id, terminal_id,
        amount, payment_method, item_count, discount_amount, discount_percentage, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      type,
      String(entityType || '').slice(0, 40),
      entityId !== undefined && entityId !== null ? Number(entityId) : null,
      postedNumber ? String(postedNumber).slice(0, 255) : null,
      userId !== undefined ? userId : (actor.userId ?? null),
      terminalId !== undefined ? terminalId : currentTerminalId(),
      r2(amount),
      paymentMethod ? String(paymentMethod).slice(0, 60) : null,
      itemCount !== undefined && itemCount !== null ? Number(itemCount) : null,
      r2(discountAmount),
      r2(discountPercentage),
      detail === undefined || detail === null ? null : JSON.stringify(detail).slice(0, 2000),
    ]
  );
  lastEmitAt = Date.now();
  emitAwaitingWake = true;
  return ins.insertId;
}

// ---- Read model -----------------------------------------------------

async function eventSelectSql() {
  const booker = await hasOrderRequestColumn();
  return `SELECT e.*, u.name AS cashier_name,
            t.name AS terminal_name, t.kind AS terminal_kind
            ${booker ? ', si.order_request_id AS order_request_id' : ', NULL AS order_request_id'}
          FROM live_billing_events e
          LEFT JOIN users u ON u.id = e.user_id
          LEFT JOIN terminals t ON t.id = e.terminal_id
          ${booker ? "LEFT JOIN sale_invoices si ON e.entity_type = 'sale_invoice' AND si.id = e.entity_id" : ''}`;
}

function serializeEvent(row, serverMode) {
  let detail = null;
  if (row.detail) {
    try { detail = typeof row.detail === 'string' ? JSON.parse(row.detail) : row.detail; } catch { detail = null; }
  }
  const terminalId = row.terminal_id === null || row.terminal_id === undefined ? null : Number(row.terminal_id);
  let source;
  if (row.order_request_id) source = 'booker';
  else if (terminalId === null) source = serverMode ? 'server' : 'standalone';
  else if (row.terminal_kind === 'server') source = 'server';
  else source = 'counter';
  const discountAmount = r2(row.discount_amount);
  const discountPercentage = r2(row.discount_percentage);
  return {
    seq: Number(row.id),
    type: row.event_type,
    entity_type: row.entity_type,
    entity_id: row.entity_id === null || row.entity_id === undefined ? null : Number(row.entity_id),
    posted_number: row.posted_number || null,
    amount: r2(row.amount),
    payment_method: row.payment_method || null,
    item_count: row.item_count === null || row.item_count === undefined ? null : Number(row.item_count),
    discount_amount: discountAmount,
    discount_percentage: discountPercentage,
    discount_flag: discountAmount > 0 || discountPercentage > 0,
    user_id: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
    cashier_name: row.cashier_name || null,
    terminal_id: terminalId,
    terminal_name: row.terminal_name
      || (source === 'booker' ? 'Order Booker'
        : source === 'server' ? 'Server PC'
        : source === 'standalone' ? 'This PC' : null),
    terminal_kind: row.terminal_kind || null,
    source,
    detail,
    created_at: row.created_at || null,
  };
}

async function isServerMode() {
  try { return await require('./terminals').isServerModeOn(); } catch { return false; }
}

// Events after `since` (ascending), or the most recent `limit` when
// since is null. Always ascending by seq — the window renders
// newest-first itself.
async function recentEvents({ since = null, limit = 100 } = {}) {
  await ensureLiveBillingTable();
  const serverMode = await isServerMode();
  const capped = Math.max(1, Math.min(Number(limit) || 100, 500));
  const select = await eventSelectSql();
  let rows;
  if (since !== null && since !== undefined && Number.isFinite(Number(since))) {
    [rows] = await pool.query(
      `${select} WHERE e.id > ? ORDER BY e.id ASC LIMIT ?`,
      [Number(since), capped]
    );
  } else {
    [rows] = await pool.query(
      `${select} ORDER BY e.id DESC LIMIT ?`,
      [capped]
    );
    rows = rows.reverse();
  }
  const [[maxRow]] = await pool.query('SELECT MAX(id) AS m FROM live_billing_events');
  return {
    events: rows.map((r) => serializeEvent(r, serverMode)),
    latest_seq: maxRow && maxRow.m !== null ? Number(maxRow.m) : 0,
    server_mode: serverMode,
  };
}

// Per-terminal day totals computed from the invoice/return rows
// themselves (never summed from events — a window opened at 4pm shows
// true day totals, and pre-1E bills today still count). Reversed
// invoices are excluded from gross/bills; returns net against their
// terminal. Collected = total_receive on today's posted sales.
async function dayTotals(date = todayStr()) {
  await ensureLiveBillingTable();
  const serverMode = await isServerMode();
  const [saleRows] = await pool.query(
    `SELECT si.terminal_id AS terminal_id, t.name AS terminal_name, t.kind AS terminal_kind,
            COUNT(*) AS bills, COALESCE(SUM(si.total), 0) AS gross,
            COALESCE(SUM(si.total_receive), 0) AS collected
     FROM sale_invoices si
     LEFT JOIN terminals t ON t.id = si.terminal_id
     WHERE si.date = ? AND COALESCE(si.status, 'posted') <> 'reversed'
     GROUP BY si.terminal_id, t.name, t.kind`,
    [date]
  );
  const [returnRows] = await pool.query(
    `SELECT sr.terminal_id AS terminal_id, t.name AS terminal_name, t.kind AS terminal_kind,
            COUNT(*) AS return_count, COALESCE(SUM(sr.total), 0) AS returns
     FROM sale_returns sr
     LEFT JOIN terminals t ON t.id = sr.terminal_id
     WHERE sr.date = ?
     GROUP BY sr.terminal_id, t.name, t.kind`,
    [date]
  );
  const byTerminal = new Map();
  const bucket = (row) => {
    const key = row.terminal_id === null || row.terminal_id === undefined ? 'null' : String(Number(row.terminal_id));
    if (!byTerminal.has(key)) {
      byTerminal.set(key, {
        terminal_id: key === 'null' ? null : Number(key),
        terminal_name: row.terminal_name || (key === 'null' ? (serverMode ? 'Server PC' : 'This PC') : null),
        kind: row.terminal_kind || null,
        bills: 0, gross: 0, returns: 0, return_count: 0, collected: 0,
      });
    }
    return byTerminal.get(key);
  };
  for (const row of saleRows) {
    const b = bucket(row);
    b.bills += Number(row.bills) || 0;
    b.gross = r2(b.gross + Number(row.gross || 0));
    b.collected = r2(b.collected + Number(row.collected || 0));
  }
  for (const row of returnRows) {
    const b = bucket(row);
    b.return_count += Number(row.return_count) || 0;
    b.returns = r2(b.returns + Number(row.returns || 0));
  }
  const terminals = [...byTerminal.values()]
    .map((b) => ({ ...b, net: r2(b.gross - b.returns) }))
    .sort((a, b) => (a.terminal_id === null ? -1 : b.terminal_id === null ? 1 : a.terminal_id - b.terminal_id));
  const shop = terminals.reduce((acc, b) => ({
    bills: acc.bills + b.bills,
    gross: r2(acc.gross + b.gross),
    returns: r2(acc.returns + b.returns),
    return_count: acc.return_count + b.return_count,
    collected: r2(acc.collected + b.collected),
    net: r2(acc.net + b.net),
  }), { bills: 0, gross: 0, returns: 0, return_count: 0, collected: 0, net: 0 });
  return { date, server_mode: serverMode, terminals, shop };
}

// ---- Publisher ------------------------------------------------------
// Subscribers are send functions registered by liveBillingWs.js:
// send(eventObject) => bool accepted. A subscriber that throws or
// refuses (backpressure) is dropped by the WS layer; the event is
// still stamped published — that client catches up by seq on
// reconnect, so marking is safe and keeps the outbox draining.
const subscribers = new Set();
function subscribeLiveBilling(sendFn) {
  subscribers.add(sendFn);
  // Perf Batch 2: the publisher no longer drains on a timer while
  // nobody is listening, so a (re)connecting window kicks one drain
  // to stamp the backlog published. The WS layer subscribes BEFORE
  // replay and dedupes by seq, so overlap with replay is harmless.
  setImmediate(() => { drainOutbox().catch(() => {}); });
  return () => subscribers.delete(sendFn);
}
function liveBillingSubscriberCount() {
  return subscribers.size;
}

const PUBLISH_BATCH = 200;
const EMIT_QUIET_MS = 5000;
let draining = null;
async function drainOutbox() {
  if (draining) return draining;
  draining = (async () => {
    await ensureLiveBillingTable();
    const serverMode = await isServerMode();
    const select = await eventSelectSql();
    let published = 0;
    for (;;) {
      const [rows] = await pool.query(
        `${select} WHERE e.published_at IS NULL ORDER BY e.id ASC LIMIT ?`,
        [PUBLISH_BATCH]
      );
      if (!rows.length) break;
      for (const row of rows) {
        const event = serializeEvent(row, serverMode);
        for (const send of [...subscribers]) {
          try { send(event); } catch { subscribers.delete(send); }
        }
      }
      const ids = rows.map((r) => Number(r.id));
      await pool.query(
        `UPDATE live_billing_events SET published_at = CURRENT_TIMESTAMP WHERE id IN (${ids.map(() => '?').join(',')})`,
        ids
      );
      published += rows.length;
      if (rows.length < PUBLISH_BATCH) break;
    }
    return published;
  })().catch((e) => {
    console.error('[live-billing] publisher drain failed:', e.message);
    return 0;
  }).finally(() => { draining = null; });
  return draining;
}

// Called by routes AFTER the money transaction commits. Fire-and-
// forget: publishing must never stall the counter that just sold.
let publisherStopped = false;
function wakeLiveBillingPublisher() {
  emitAwaitingWake = false;
  if (publisherStopped) return; // shutdown / crash-simulation: rows stay unpublished
  // Perf Batch 2: zero subscribers = zero queries. The event row is
  // durable in the outbox; a window that opens later catches up by
  // seq replay (recentEvents ignores published_at) and its subscribe
  // kicks the drain that stamps the backlog.
  if (subscribers.size === 0) return;
  setImmediate(() => { drainOutbox().catch(() => {}); });
}

let publisherTimer = null;
function startLiveBillingPublisher(intervalMs = 500) {
  publisherStopped = false;
  if (publisherTimer) return publisherTimer;
  publisherTimer = setInterval(() => {
    // Perf Batch 2: safety net only matters while a window is
    // listening. Standalone/no-window shops previously paid ~2
    // queries every 500ms forever (~345k/day) on the shared SQLite
    // connection. With subscribers present the cadence is unchanged.
    if (subscribers.size === 0) return;
    // Safety-net drain. Skip while an emit is fresh and unwoken: that
    // money transaction may still be open, and on the single shared
    // SQLite connection a drain now could broadcast an uncommitted
    // bill that then rolls back. The post-commit wake drains at once;
    // this interval only covers crash recovery / missed wakes, where
    // waiting out the quiet window costs nothing.
    if (emitAwaitingWake && Date.now() - lastEmitAt < EMIT_QUIET_MS) return;
    emitAwaitingWake = false;
    drainOutbox().catch(() => {});
  }, intervalMs);
  publisherTimer.unref();
  // Crash recovery: deliver whatever a previous process committed but
  // never published — only if a window is already listening (none can
  // be at boot; the first subscribe kicks its own drain).
  if (subscribers.size > 0) {
    setImmediate(() => { drainOutbox().catch(() => {}); });
  }
  return publisherTimer;
}
function stopLiveBillingPublisher() {
  publisherStopped = true;
  if (publisherTimer) {
    clearInterval(publisherTimer);
    publisherTimer = null;
  }
}

module.exports = {
  EVENT_TYPES,
  ensureLiveBillingTable,
  emitBillingEvent,
  recentEvents,
  dayTotals,
  serializeEvent,
  subscribeLiveBilling,
  liveBillingSubscriberCount,
  drainOutbox,
  wakeLiveBillingPublisher,
  startLiveBillingPublisher,
  stopLiveBillingPublisher,
};
