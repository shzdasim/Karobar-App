// Actor context + actor-events audit log (multi-terminal Phase 0.3).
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
// actor_events is a light audit log for the actions the live billing window
// and per-terminal reporting care about: void/cancel (reversals, deletes),
// discount/credit overrides, drawer open/close/payout/deposit, account
// adjustments. Emitting must NEVER block or roll back the money action it
// describes, so failures are swallowed (e.g. an unmigrated database).
const { AsyncLocalStorage } = require('async_hooks');

const storage = new AsyncLocalStorage();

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

// Insert one actor_events row. `conn` may be a transaction connection or
// the pool. userId/terminalId default to the request actor context.
async function emitActorEvent(conn, { userId, terminalId, action, entityType, entityId, detail } = {}) {
  try {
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
  } catch {
    // Audit must never break the money action (see header).
  }
}

module.exports = { runWithActor, currentActor, currentTerminalId, terminalIdOf, emitActorEvent };
