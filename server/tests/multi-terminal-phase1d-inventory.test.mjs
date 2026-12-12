// Phase 1D writer-coordination inventory pin (ChatGPT gate).
// Every mutating /api route must be classified exactly once: covered
// by idempotency OPERATIONS (serialized + key + server-mode identity
// gate) or explicitly excluded with category+reason in
// writerInventory.js. A new route without classification fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const w = require('../src/services/writerInventory.js');
const { OPERATIONS } = require('../src/services/idempotency.js');

test('every mutating route is classified exactly once', () => {
  const routes = w.enumerateRoutes();
  assert.ok(routes.length > 250, `expected full route table, got ${routes.length}`);
  const bad = [];
  for (const r of routes) {
    const c = w.classifyRoute(r.method, w.concretePath(r.path));
    if (c.kind === 'unclassified' || c.kind === 'double') bad.push(`${c.kind}: ${r.method} ${r.path} (${r.file})`);
  }
  assert.deepEqual(bad, []);
});

test('summary counts are coherent', () => {
  const s = w.writerInventorySummary();
  assert.equal(s.unclassified, 0);
  assert.equal(s.double, 0);
  assert.equal(s.covered + s.excluded, s.total);
  assert.equal(s.operations, OPERATIONS.length);
});

test('1D gap writers are covered', () => {
  for (const [method, path] of [
    ['POST', '/api/products/123/batches'],
    ['PUT', '/api/batches/123'],
    ['DELETE', '/api/batches/123'],
    ['POST', '/api/batches/123/move-location'],
    ['DELETE', '/api/products/123'],
    ['POST', '/api/products/bulk-destroy'],
    ['POST', '/api/fbr/sale-invoices/123/sync'],
    ['POST', '/api/fbr/sale-returns/123/sync'],
    ['POST', '/api/fbr/retry-queue'],
  ]) {
    assert.equal(w.classifyRoute(method, path).kind, 'covered', `${method} ${path}`);
  }
});

test('browser back-office master data stays excluded, POS covered', () => {
  assert.equal(w.classifyRoute('PUT', '/api/products/123').kind, 'excluded');
  assert.equal(w.classifyRoute('POST', '/api/sale-invoices').kind, 'covered');
  assert.equal(w.classifyRoute('POST', '/api/cash-drawer/transaction').kind, 'covered');
  assert.equal(w.classifyRoute('POST', '/api/booker/desk/order-requests/123/convert-to-invoice').kind, 'excluded');
});
