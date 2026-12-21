// Perf Batch 2 (City): customer-received queue bounded by window +
// drained stamp (was: every historical received order re-read from
// Firestore every supervisor tick, forever), keep-alive change-only
// helpers. Mock Firestore + file relay; no live Firebase touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  FirebaseRelayAdapter, FileRelayAdapter, RECEIVED_WINDOW_MS,
} = require('../src/services/customerAppRelay.js');
const {
  keepAliveFileStamp, shouldReapplyLoginItem,
} = require('../../electron/keepAlive.cjs');

const DAY = 24 * 60 * 60 * 1000;
const ts = (msAgo) => ({
  seconds: Math.floor((Date.now() - msAgo) / 1000), nanoseconds: 0,
});

// Minimal Firestore mock with >= window support; records where()
// calls so the test can prove the query itself is bounded.
class MockFirestore {
  constructor() { this.store = new Map(); this.wheres = []; }
  col(name) {
    if (!this.store.has(name)) this.store.set(name, new Map());
    return this.store.get(name);
  }
  seed(collection, id, data) { this.col(collection).set(id, structuredClone(data)); }
  collection(name) {
    const self = this;
    const ms = (v) => (v instanceof Date ? v.getTime()
      : v && typeof v === 'object' && v.seconds !== undefined
        ? v.seconds * 1000 : Date.parse(String(v)));
    return {
      doc(id) {
        return {
          id,
          async set(data, opts = {}) {
            const prev = opts.merge ? (self.col(name).get(id) || {}) : {};
            self.col(name).set(id, { ...prev, ...structuredClone(data) });
          },
        };
      },
      where(field, op, value) {
        self.wheres.push({ field, op, value });
        const matching = () => [...self.col(name).entries()].filter(([, d]) => (
          op === '>=' ? d[field] !== undefined && ms(d[field]) >= ms(value)
            : d[field] === value));
        return {
          async get() {
            const entries = matching();
            return {
              forEach: (fn) => entries.forEach(([id, data]) => fn({
                id, data: () => structuredClone(data),
              })),
            };
          },
          onSnapshot(onNext) {
            const changes = matching().map(([id, data]) => ({
              type: 'added',
              doc: { id, data: () => structuredClone(data) },
            }));
            queueMicrotask(() => onNext({ docChanges: () => changes }));
            return () => {};
          },
        };
      },
    };
  }
}

test('received queue: window-bounded, drained excluded, mark drains', async () => {
  const mock = new MockFirestore();
  mock.seed('customer_order_status', 'fresh', {
    idempotency_key: 'fresh', customer_received_at: ts(DAY),
  });
  mock.seed('customer_order_status', 'old-history', {
    idempotency_key: 'old-history',
    customer_received_at: ts(RECEIVED_WINDOW_MS + 30 * DAY),
  });
  mock.seed('customer_order_status', 'already-drained', {
    idempotency_key: 'already-drained',
    customer_received_at: ts(DAY),
    customer_received_drained_at: new Date().toISOString(),
  });
  mock.seed('customer_order_status', 'not-received', {
    idempotency_key: 'not-received', status: 'dispatched',
  });
  const relay = new FirebaseRelayAdapter({ db: mock });

  const queue = await relay.readCustomerReceivedQueue();
  assert.deepEqual(queue.map((d) => d.doc_id), ['fresh'],
    'only fresh undrained stamps are read');
  const w = mock.wheres.at(-1);
  assert.equal(w.field, 'customer_received_at');
  assert.equal(w.op, '>=', 'query is a bounded window, not != null forever');
  assert.ok(Math.abs(Date.now() - RECEIVED_WINDOW_MS - w.value.getTime()) < 60000);

  await relay.markCustomerReceivedDrained('fresh');
  assert.deepEqual(await relay.readCustomerReceivedQueue(), [],
    'drained doc leaves the queue');
  assert.ok(mock.col('customer_order_status').get('fresh')
    .customer_received_drained_at, 'drained stamp persisted');
  assert.ok(mock.col('customer_order_status').get('fresh')
    .customer_received_at, 'customer stamp itself untouched');
});

test('received listener: initial snapshot skips drained + old', async () => {
  const mock = new MockFirestore();
  mock.seed('customer_order_status', 'fresh', {
    customer_received_at: ts(DAY),
  });
  mock.seed('customer_order_status', 'drained', {
    customer_received_at: ts(DAY),
    customer_received_drained_at: new Date().toISOString(),
  });
  mock.seed('customer_order_status', 'old', {
    customer_received_at: ts(RECEIVED_WINDOW_MS + DAY),
  });
  const relay = new FirebaseRelayAdapter({ db: mock });
  const seen = [];
  await relay.watchCustomerReceived((doc) => seen.push(doc.id), () => {});
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(seen, ['fresh']);
});

test('file relay twin: same window + drained behaviour', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf2-relay-'));
  try {
    const relay = new FileRelayAdapter({ dir });
    await relay.writeOrderStatus('CP-1', {
      idempotency_key: 'k-fresh',
      customer_received_at: new Date(Date.now() - DAY).toISOString(),
    });
    await relay.writeOrderStatus('CP-2', {
      idempotency_key: 'k-old',
      customer_received_at: new Date(
        Date.now() - RECEIVED_WINDOW_MS - DAY).toISOString(),
    });
    assert.deepEqual(
      (await relay.readCustomerReceivedQueue()).map((d) => d.doc_id),
      ['CP-1']);
    await relay.markCustomerReceivedDrained('CP-1');
    assert.deepEqual(await relay.readCustomerReceivedQueue(), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keep-alive change-only helpers', () => {
  assert.equal(shouldReapplyLoginItem(null, true), true, 'first apply writes');
  assert.equal(shouldReapplyLoginItem(true, true), false, 'unchanged: no write');
  assert.equal(shouldReapplyLoginItem(true, false), true, 'flip writes');
  const a = keepAliveFileStamp([{ mtimeMs: 1, size: 10 }, null]);
  const b = keepAliveFileStamp([{ mtimeMs: 1, size: 10 }, null]);
  const c = keepAliveFileStamp([{ mtimeMs: 2, size: 10 }, null]);
  assert.equal(a, b);
  assert.notEqual(a, c, 'DB write changes the stamp');
});
