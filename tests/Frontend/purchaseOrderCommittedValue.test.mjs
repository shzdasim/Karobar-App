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

test('cards and tabs are interactive server filters with bucket values', () => {
  assert.match(page, /delivery_filter: !selectedDeliveryDate && urgencyFilter !== 'all' \? urgencyFilter : undefined/);
  assert.match(page, /deliveryBucketButton\('overdue', 'Overdue'/);
  assert.match(page, /deliveryBucketButton\('today', 'Due Today'/);
  assert.match(page, /deliveryBucketButton\('upcoming', 'Upcoming'/);
  assert.match(page, /title="Show all active purchase orders still to receive"/);
  assert.match(page, /click to show all/);
  assert.match(page, /sum\?\.due_today_value/);
  assert.match(page, /sum\?\.upcoming_value/);
  assert.match(page, /sum\?\.overdue_value/);
  assert.doesNotMatch(page, /urgencyFilter === 'upcoming'\) return urg\.type === 'upcoming' \|\| urg\.type === 'today'/);
  assert.match(route, /Upcoming means after today only/);
  assert.match(route, /expected_received_date > \?/);
  assert.match(route, /due_today_value/);
  assert.match(route, /selected_date_value/);
});

test('All means still to receive, History is a separate clear tab', () => {
  assert.match(page, /Still to Receive \(\{counts\.active\}\)/);
  assert.match(page, /History \(\{counts\.history\}\)/);
  assert.match(page, /sum\?\.history_orders/);
  assert.doesNotMatch(page, /All Orders \(\{counts\.active\}\)/);
  assert.doesNotMatch(page, /filter\(po => !\['received', 'partially_received'\]/);
  assert.match(route, /'all', 'overdue', 'today', 'upcoming', 'history'/);
  assert.match(route, /All = still to receive/);
  assert.match(route, /history_orders/);
});
