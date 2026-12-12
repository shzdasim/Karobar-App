'use strict';
// Pending-operation recovery (Phase 1C, 1B contract). Before a covered
// financial mutation is sent, {operation, key, payload} is persisted
// shell-side (userData file — NOT a local business DB, no local books).
// Transport failure / restart with a pending record = uncertain: replay
// the SAME key + SAME payload; server answers original/tombstone/409.
// While uncertain, cashier is locked out of new money operations.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function createPendingOps({ filePath }) {
  function readAll() {
    try { const d = JSON.parse(fs.readFileSync(filePath, 'utf8')); return Array.isArray(d) ? d : []; }
    catch { return []; }
  }
  function writeAll(rows) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rows, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }
  return {
    // Persist BEFORE send. Returns the record (key minted per action).
    begin({ operation, method, urlPath, payload, key }) {
      const rows = readAll();
      const existing = rows.find((r) => r.state === 'pending' || r.state === 'uncertain');
      if (existing) {
        const err = new Error('A previous bill is still being checked with the server. Please wait for the answer before starting another money operation.');
        err.code = 'pending_operation_unresolved';
        err.record = existing;
        throw err;
      }
      const record = {
        id: crypto.randomUUID(),
        operation, method, urlPath,
        idempotency_key: key || crypto.randomUUID(),
        payload: payload ?? null,
        payload_hash: crypto.createHash('sha256').update(JSON.stringify(payload ?? null)).digest('hex'),
        state: 'pending',
        created_at: new Date().toISOString(),
      };
      rows.push(record);
      writeAll(rows);
      return record;
    },
    // Definitive server answer (2xx or non-transport 4xx): complete+prune.
    complete(id, resultRef) {
      writeAll(readAll().filter((r) => r.id !== id));
      return { completed: true, resultRef: resultRef ?? null };
    },
    // Transport failure / lost response: uncertain, must replay same key.
    markUncertain(id) {
      const rows = readAll();
      const r = rows.find((x) => x.id === id);
      if (r) { r.state = 'uncertain'; r.uncertain_at = new Date().toISOString(); writeAll(rows); }
      return r || null;
    },
    unresolved() {
      return readAll().find((r) => r.state === 'pending' || r.state === 'uncertain') || null;
    },
    // On restart any 'pending' record is by definition uncertain.
    recoverOnStartup() {
      const rows = readAll();
      let changed = false;
      for (const r of rows) if (r.state === 'pending') { r.state = 'uncertain'; changed = true; }
      if (changed) writeAll(rows);
      return rows.find((r) => r.state === 'uncertain') || null;
    },
    // Replay plan for the uncertain record: same key, same payload.
    replayPlan() {
      const r = this.unresolved();
      if (!r) return null;
      return { id: r.id, method: r.method, urlPath: r.urlPath,
        headers: { 'Idempotency-Key': r.idempotency_key }, payload: r.payload };
    },
    // Interpret a replay answer per 1A contract. Never a new transaction.
    interpretReplay(status, body) {
      if (status >= 200 && status < 300) {
        return { outcome: body && (body.already_posted || body.idempotent_replay) ? 'already_posted' : 'posted', body };
      }
      if (status === 409) return { outcome: 'payload_conflict', body }; // bug: surface, never auto-edit
      if (status >= 400 && status < 500) return { outcome: 'refused', body };
      return { outcome: 'still_uncertain', body };
    },
  };
}
module.exports = { createPendingOps };
