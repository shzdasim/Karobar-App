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
    // Integration: money-moving writers that were unclassified /
    // admin-excluded are now covered (loyalty mutex-only, own ledger
    // key records; insurance payments keep their own key column).
    ['POST', '/api/hr/advances/123/reverse'],
    ['POST', '/api/hr/advances/123/cheque-status'],
    // Full-page test: advance edit/delete reverse + repost treasury
    // money and were the only unclassified mutating routes.
    ['PUT', '/api/hr/advances/123'],
    ['DELETE', '/api/hr/advances/123'],
    ['POST', '/api/expenses/123/cheque-status'],
    ['POST', '/api/insurance/claims/123/transition'],
    ['POST', '/api/insurance/claims/123/payments/456/cheque-status'],
    ['POST', '/api/loyalty/customers/123/adjust'],
  ]) {
    assert.equal(w.classifyRoute(method, path).kind, 'covered', `${method} ${path}`);
  }
});

test('post-1D feature writers are classified with their own guards', () => {
  // Regression (2026-12-14 full-suite run): loyalty/insurance/refill/
  // zakat/clinical routes shipped after 1D were unclassified (28).
  for (const [method, path, category] of [
    ['PUT', '/api/customers/123/channel-prices', 'master-data'],
    ['PUT', '/api/customers/123/allergies', 'metadata'],
    ['POST', '/api/insurance/payers', 'master-data'],
    ['POST', '/api/insurance/preview', 'admin'],
    ['POST', '/api/insurance/claims/123/payments', 'own-mechanism'],
    ['POST', '/api/refills/sync', 'derived'],
    ['POST', '/api/refills/plans/123/action', 'metadata'],
    ['POST', '/api/refills/plans/123/reorder', 'draft'],
    ['POST', '/api/zakat/snapshots/123/payments', 'admin'],
    ['DELETE', '/api/clinical/interaction-rules/123', 'master-data'],
    // Template-literal loop routes, now enumerated (reject/skip).
    ['POST', '/api/image-finder/candidates/123/reject', 'metadata'],
    ['POST', '/api/image-finder/candidates/123/skip', 'metadata'],
  ]) {
    const c = w.classifyRoute(method, path);
    assert.equal(c.kind, 'excluded', `${method} ${path}`);
    assert.equal(c.category, category, `${method} ${path}`);
  }
});

test('browser back-office master data stays excluded, POS covered', () => {
  assert.equal(w.classifyRoute('PUT', '/api/products/123').kind, 'excluded');
  assert.equal(w.classifyRoute('POST', '/api/sale-invoices').kind, 'covered');
  assert.equal(w.classifyRoute('POST', '/api/cash-drawer/transaction').kind, 'covered');
  assert.equal(w.classifyRoute('POST', '/api/booker/desk/order-requests/123/convert-to-invoice').kind, 'excluded');
});

test('distribution/phone/document writers are classified by money effect', () => {
  // Modules 2-5 route files carry digits (distributionModule2.js...):
  // the enumerator must see them, not just Module 1/phone/document.
  const paths = w.enumerateRoutes().map((r) => `${r.method} ${r.path}`);
  for (const p of [
    'POST /api/distribution/claims/:id/send',
    'POST /api/distribution/claims/:id/approve',
    'POST /api/distribution/schemes/:id/approve',
    'POST /api/distribution/module5/trial/start',
  ]) assert.ok(paths.includes(p), `enumerated: ${p}`);
  // Money/stock posters are covered (serialized + key + identity gate).
  for (const [method, path] of [
    ['POST', '/api/distribution/claims/123/settle'],
    ['POST', '/api/distribution/claims/settlements/123/apply'],
    ['POST', '/api/distribution/claims/settlements/123/cancel'],
    ['POST', '/api/distribution/recovery/collect'],
    ['POST', '/api/distribution/books/close'],
    ['POST', '/api/distribution/gatepasses'],
    ['POST', '/api/distribution/gatepasses/123/freight'],
    ['POST', '/api/distribution/gatepasses/123/issue'],
    ['POST', '/api/distribution/gatepasses/123/close'],
    ['POST', '/api/distribution/gatepasses/123/cancel'],
    ['POST', '/api/distribution/rest-bonus/123/settle-end'],
    ['POST', '/api/distribution/late-discounts'],
    ['POST', '/api/distribution/late-discounts/123/approve'],
  ]) {
    assert.equal(w.classifyRoute(method, path).kind, 'covered', `${method} ${path}`);
  }
  // Draft/master-data/identity writers stay excluded with a category.
  for (const [method, path, category] of [
    ['POST', '/api/distribution/towns', 'master-data'],
    ['DELETE', '/api/distribution/companies/123', 'master-data'],
    ['POST', '/api/distribution/claims', 'draft'],
    ['POST', '/api/distribution/claims/123/approve', 'draft'],
    ['POST', '/api/distribution/gatepasses/123/pack', 'draft'],
    ['POST', '/api/distribution/schemes', 'master-data'],
    ['POST', '/api/distribution/periods/2026-12/close', 'admin'],
    ['POST', '/api/distribution/module5/setup', 'admin'],
    ['POST', '/api/phone-upload/phone/pair', 'identity-admin'],
    ['POST', '/api/phone-upload/pairing/123/approve', 'identity-admin'],
    ['POST', '/api/phone-upload/inbox/123/approve', 'own-mechanism'],
    ['POST', '/api/document-capture/abc123/upload', 'own-mechanism'],
    ['POST', '/api/customers/123/documents', 'metadata'],
    ['POST', '/api/purchase-ocr/scan', 'draft'],
  ]) {
    const c = w.classifyRoute(method, path);
    assert.equal(c.kind, 'excluded', `${method} ${path}`);
    assert.equal(c.category, category, `${method} ${path}`);
  }
});
