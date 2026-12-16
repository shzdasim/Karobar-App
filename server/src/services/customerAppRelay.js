// City Pharmacy customer app relay adapter (Phase 1 Slice B, 2026-12-15).
//
// Relay contract (architecture §2.2): the shop PC publishes a sanitized
// catalogue snapshot to a relay the customer app reads; the app appends
// order docs to a queue the PC pulls; the PC writes order status back.
// Every adapter implements:
//
//   writeSnapshot(manifest, chunks, profile) -> { version, chunk_count }
//   readOrderQueue()                         -> [orderDoc, ...]
//   writeOrderStatus(reference, statusDoc)   -> void
//
// FileRelayAdapter is the real, working local relay: JSON files under a
// configurable directory (default <storage>/customer-app-relay/). It is
// what Phase 1 tests and desk development run against, and it proves the
// contract end to end without any live Firebase project.
//
// FirebaseRelayAdapter is an honest STUB. There is no live customer-app
// Firebase wiring in Phase 1: this environment has no shop service
// account, and faking one would be worse than failing loudly. It throws
// a clear "live relay not configured" error from every method until the
// live wiring below is done on the shop PC.
//
// TODO(live relay wiring, Phase 2, on Malik's shop PC / Firebase project):
//   1. Reuse the booker Firebase project (architecture §2.2) with
//      SEPARATE collections, never the booker ones:
//        customer_catalogue_manifest  (single doc: manifest + profile)
//        customer_catalogue_chunks    (doc per chunk, id = chunk index)
//        customer_orders              (app creates, PC watcher imports)
//        customer_order_status        (PC writes, app reads own only)
//   2. Security rules per architecture §2.3 (catalogue read-only for
//      anonymous-auth clients; orders create-own/read-own; prescription
//      images write-only drop, service-account read).
//   3. Implement writeSnapshot as a batched Firestore write (manifest
//      last, so clients never see a half-published version), reusing the
//      bookerFirebase.js service-account handling (key file on disk 0600,
//      never in DB/browser/logs). Do NOT reuse booker collections or the
//      booker mailbox request/response path for browsing (§2.1 rejected).
//   4. Verify Spark/Blaze + Storage billing for prescription images
//      before enabling (architecture §2.2 cost note).
'use strict';

const fs = require('fs');
const path = require('path');

function defaultRelayDir() {
  if (process.env.CUSTOMER_APP_RELAY_DIR) return process.env.CUSTOMER_APP_RELAY_DIR;
  if (process.env.KAROBAR_STORAGE_DIR) {
    return path.join(process.env.KAROBAR_STORAGE_DIR, 'customer-app-relay');
  }
  return path.join(__dirname, 'storage', 'customer-app-relay');
}

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

// References become filenames in the file relay; keep them to a safe set
// so a hostile reference can never escape the relay directory.
function safeName(reference) {
  const s = String(reference || '').replace(/[^A-Za-z0-9._-]/g, '_');
  if (!s || s === '.' || s === '..') throw new Error('Invalid order reference.');
  return s;
}

class FileRelayAdapter {
  constructor({ dir } = {}) {
    this.kind = 'file';
    this.dir = dir || defaultRelayDir();
  }

  // Chunks and profile first, manifest last: a reader that sees the new
  // manifest can rely on every chunk it names already being on disk.
  // Stale chunk files from a larger previous snapshot are removed.
  async writeSnapshot(manifest, chunks, profile) {
    fs.mkdirSync(this.dir, { recursive: true });
    chunks.forEach((chunk, i) => {
      writeJsonAtomic(
        path.join(this.dir, `chunk-${String(i).padStart(3, '0')}.json`), chunk);
    });
    for (const name of fs.readdirSync(this.dir)) {
      const m = /^chunk-(\d+)\.json$/.exec(name);
      if (m && Number(m[1]) >= chunks.length) {
        fs.unlinkSync(path.join(this.dir, name));
      }
    }
    writeJsonAtomic(path.join(this.dir, 'profile.json'), profile);
    writeJsonAtomic(path.join(this.dir, 'manifest.json'), manifest);
    return { version: manifest.version, chunk_count: chunks.length, dir: this.dir };
  }

  // Order docs dropped by the (future) customer client / import tests as
  // orders/<idempotency_key>.json. Missing dir = empty queue.
  async readOrderQueue() {
    const ordersDir = path.join(this.dir, 'orders');
    if (!fs.existsSync(ordersDir)) return [];
    return fs.readdirSync(ordersDir)
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => JSON.parse(fs.readFileSync(path.join(ordersDir, n), 'utf8')));
  }

  async writeOrderStatus(reference, statusDoc) {
    const statusDir = path.join(this.dir, 'status');
    fs.mkdirSync(statusDir, { recursive: true });
    writeJsonAtomic(path.join(statusDir, `${safeName(reference)}.json`), statusDoc);
  }
}

class FirebaseRelayAdapter {
  constructor({ keyPath } = {}) {
    this.kind = 'firebase';
    this.keyPath = keyPath
      || process.env.CUSTOMER_APP_FIREBASE_KEY_PATH
      || process.env.BOOKER_FIREBASE_KEY_PATH
      || path.join(__dirname, 'storage', 'booker-firebase-service-account.json');
    // Existence check only — the key material is never read here.
    this.configured = fs.existsSync(this.keyPath);
  }

  notConfigured() {
    const err = new Error(this.configured
      ? 'Customer app live Firebase relay is not wired yet (Phase 2): '
        + 'a service account is present but the customer_catalogue_*/'
        + 'customer_orders collections, security rules and batched '
        + 'publisher are not implemented. Use the file relay meanwhile.'
      : 'Customer app live relay not configured: no Firebase service '
        + 'account found for the customer app. Configure it on the shop '
        + 'PC (Phase 2) or use the file relay.');
    err.code = 'CUSTOMER_APP_RELAY_NOT_CONFIGURED';
    err.status = 503;
    return err;
  }

  async writeSnapshot() { throw this.notConfigured(); }
  async readOrderQueue() { throw this.notConfigured(); }
  async writeOrderStatus() { throw this.notConfigured(); }
}

// CUSTOMER_APP_RELAY=firebase selects the (stub) live adapter; anything
// else is the file relay. Default file: Phase 1 must never silently
// publish to a live project.
function getRelayAdapter() {
  return String(process.env.CUSTOMER_APP_RELAY || '').toLowerCase() === 'firebase'
    ? new FirebaseRelayAdapter()
    : new FileRelayAdapter();
}

module.exports = {
  FileRelayAdapter,
  FirebaseRelayAdapter,
  getRelayAdapter,
  defaultRelayDir,
};
