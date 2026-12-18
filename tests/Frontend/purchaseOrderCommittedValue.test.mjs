import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const page = fs.readFileSync(new URL('../../resources/js/pages/PurchaseOrders.jsx', import.meta.url), 'utf8');
const route = fs.readFileSync(new URL('../../server/src/routes/purchaseOrders.js', import.meta.url), 'utf8');
test('committed value card explains itself in plain words', () => {
  assert.match(page, /Still to Receive \(Value\)/);
  assert.match(page, /Ordered, not yet received — plan cash for these supplier bills/);
  assert.match(page, /roughly the supplier bill to pay/);
  assert.doesNotMatch(page, /Committed Value|committed value/);
});
test('card uses server summary over awaiting-delivery orders, not the current page', () => {
  assert.match(page, /listing\?\.summary/);
  assert.match(page, /sum\.committed_value/);
  assert.match(route, /po\.status = 'ordered'/);
  assert.doesNotMatch(route, /summaryWhere = \["po\.status IN/);
  assert.match(route, /committed_value/);
  assert.match(route, /packs_in_pipeline/);
});
