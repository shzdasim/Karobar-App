// Live Billing (Phase 1E) — pure helper unit tests (node:test, no DOM).
//
// The page dedupes the stream by seq because WS replay + HTTP backfill
// overlap on reconnect; amounts arrive positive and the sign comes from
// the event type. Both rules, plus the filters the owner drives, are
// pinned here. The socket/pause/sound behaviour itself needs a live
// server + browser and is covered by manual acceptance, not this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_EVENTS,
  mergeEvents,
  filterEvents,
  collectTerminalOptions,
  collectCashierOptions,
  terminalLabel,
  signedAmount,
  isNegativeType,
  typeLabel,
  discountLabel,
  paymentLabel,
  formatMoney,
  formatEventTime,
  eventHref,
  nextBackoffMs,
} from '../../resources/js/utils/liveBilling.js';

const ev = (seq, over = {}) => ({
  seq,
  type: 'sale_created',
  entity_type: 'sale_invoice',
  entity_id: 100 + seq,
  posted_number: `INV-${seq}`,
  amount: 500,
  payment_method: 'cash',
  item_count: 2,
  discount_amount: 0,
  discount_percentage: 0,
  discount_flag: false,
  user_id: 1,
  cashier_name: 'Ali',
  terminal_id: 2,
  terminal_name: 'Counter 2',
  terminal_kind: 'counter',
  source: 'counter',
  detail: null,
  created_at: '2026-12-12T10:00:00',
  ...over,
});

test('mergeEvents dedupes by seq against the list and within the batch', () => {
  const current = [ev(3), ev(2), ev(1)]; // newest-first, as the page holds it
  const { merged, added } = mergeEvents(current, [ev(2), ev(4), ev(4), ev(5)]);
  assert.deepEqual(merged.map((e) => e.seq), [5, 4, 3, 2, 1]);
  assert.deepEqual(added.map((e) => e.seq), [4, 5]); // only genuinely new, oldest-first
});

test('mergeEvents orders newest-first regardless of arrival order', () => {
  const { merged } = mergeEvents([], [ev(1), ev(3), ev(2)]);
  assert.deepEqual(merged.map((e) => e.seq), [3, 2, 1]);
  const again = mergeEvents(merged, [ev(10), ev(4)]);
  assert.deepEqual(again.merged.map((e) => e.seq), [10, 4, 3, 2, 1]);
});

test('mergeEvents caps the list and drops malformed events', () => {
  const many = Array.from({ length: MAX_EVENTS + 50 }, (_, i) => ev(i + 1));
  const { merged } = mergeEvents([], many);
  assert.equal(merged.length, MAX_EVENTS);
  assert.equal(merged[0].seq, MAX_EVENTS + 50);
  assert.equal(merged[merged.length - 1].seq, 51);

  const bad = mergeEvents([ev(1)], [{ type: 'sale_created' }, { seq: 'x' }, null, ev(2)]);
  assert.deepEqual(bad.merged.map((e) => e.seq), [2, 1]);
  assert.deepEqual(bad.added.map((e) => e.seq), [2]);
});

test('replay + backfill overlap merges to nothing new the second time', () => {
  const first = mergeEvents([ev(5)], [ev(6), ev(7)]); // WS replay
  const second = mergeEvents(first.merged, [ev(6), ev(7), ev(8)]); // HTTP backfill
  assert.deepEqual(second.added.map((e) => e.seq), [8]);
  assert.deepEqual(second.merged.map((e) => e.seq), [8, 7, 6, 5]);
});

test('amount sign comes from type: returns/voids/cancels negative', () => {
  assert.equal(signedAmount(ev(1, { type: 'sale_created', amount: 500 })), 500);
  assert.equal(signedAmount(ev(2, { type: 'sale_return_created', amount: 500 })), -500);
  assert.equal(signedAmount(ev(3, { type: 'sale_void', amount: 500 })), -500);
  assert.equal(signedAmount(ev(4, { type: 'sale_cancelled', amount: 500 })), -500);
  // Cancelling a return puts the money back — positive.
  assert.equal(signedAmount(ev(5, { type: 'sale_return_cancelled', amount: 500 })), 500);
  // A stray sign in the payload never flips the display.
  assert.equal(signedAmount(ev(6, { type: 'sale_created', amount: -500 })), 500);
  assert.equal(signedAmount(ev(7, { type: 'sale_void', amount: -500 })), -500);
  assert.equal(isNegativeType('sale_return_created'), true);
  assert.equal(isNegativeType('sale_created'), false);
});

test('type labels cover every contract type', () => {
  assert.equal(typeLabel('sale_created'), 'Sale');
  assert.equal(typeLabel('sale_return_created'), 'Return');
  assert.equal(typeLabel('sale_void'), 'Void');
  assert.equal(typeLabel('sale_cancelled'), 'Cancelled');
  assert.equal(typeLabel('sale_return_cancelled'), 'Return cancelled');
});

test('filters: type groups, discounted only, terminal, cashier', () => {
  const events = [
    ev(5, { type: 'sale_created', discount_flag: true, discount_percentage: 10 }),
    ev(4, { type: 'sale_return_created', entity_type: 'sale_return' }),
    ev(3, { type: 'sale_void' }),
    ev(2, {
      type: 'sale_created', terminal_id: null, terminal_name: null,
      source: 'booker', user_id: 9, cashier_name: 'Booker Bilal',
    }),
    ev(1, {
      type: 'sale_return_cancelled', terminal_id: null, terminal_name: 'This PC',
      source: 'standalone', user_id: 1, cashier_name: 'Ali',
    }),
  ];
  const seqs = (list) => list.map((e) => e.seq);

  assert.deepEqual(seqs(filterEvents(events, {})), [5, 4, 3, 2, 1]);
  assert.deepEqual(seqs(filterEvents(events, { type: 'sales' })), [5, 2]);
  assert.deepEqual(seqs(filterEvents(events, { type: 'returns' })), [4]);
  assert.deepEqual(seqs(filterEvents(events, { type: 'voids' })), [3, 1]);
  assert.deepEqual(seqs(filterEvents(events, { discountedOnly: true })), [5]);
  assert.deepEqual(seqs(filterEvents(events, { terminal: 't:2' })), [5, 4, 3]);
  // Totals null bucket ("none") = every unattributed event.
  assert.deepEqual(seqs(filterEvents(events, { terminal: 'none' })), [2, 1]);
  // Finer source filter still isolates Booker bills.
  assert.deepEqual(seqs(filterEvents(events, { terminal: 's:booker' })), [2]);
  assert.deepEqual(seqs(filterEvents(events, { cashier: 'u:9' })), [2]);
  assert.deepEqual(
    seqs(filterEvents(events, { type: 'sales', discountedOnly: true, terminal: 't:2' })),
    [5]
  );
  assert.deepEqual(
    seqs(filterEvents(events, { type: 'returns', discountedOnly: true })),
    []
  );
});

test('terminal options union totals + seen, cashier options from seen', () => {
  const totalsTerminals = [
    { terminal_id: 1, terminal_name: 'Server PC', kind: 'server' },
    { terminal_id: 2, terminal_name: 'Counter 2', kind: 'counter' },
    { terminal_id: null, terminal_name: 'This PC / unattributed', kind: null },
  ];
  const events = [
    ev(2), // Counter 2, already in totals
    ev(1, { terminal_id: null, terminal_name: null, source: 'booker', user_id: 9, cashier_name: 'Booker Bilal' }),
  ];
  const options = collectTerminalOptions(events, totalsTerminals);
  assert.deepEqual(
    options.map((o) => o.key).sort(),
    ['none', 's:booker', 't:1', 't:2']
  );
  assert.equal(options.find((o) => o.key === 'none').label, 'This PC / unattributed');
  assert.equal(options.find((o) => o.key === 's:booker').label, 'Booker');
  // A quiet counter (in totals, no recent bills) is still selectable.
  assert.equal(options.find((o) => o.key === 't:1').label, 'Server PC');

  assert.deepEqual(
    collectCashierOptions(events).map((o) => o.label).sort(),
    ['Ali', 'Booker Bilal']
  );
});

test('terminal label: Booker wins, server name as given, sane fallbacks', () => {
  assert.equal(terminalLabel(ev(1, { source: 'booker', terminal_name: 'Whatever' })), 'Booker');
  assert.equal(terminalLabel(ev(2, { source: 'standalone', terminal_name: 'This PC' })), 'This PC');
  assert.equal(terminalLabel(ev(3, { source: 'counter', terminal_name: 'Counter 2' })), 'Counter 2');
  assert.equal(terminalLabel(ev(4, { source: 'standalone', terminal_name: null })), 'This PC');
});

test('event href: invoice show page, returns list (no return show route)', () => {
  assert.equal(eventHref(ev(1)), '/sale-invoices/101');
  assert.equal(
    eventHref(ev(2, { entity_type: 'sale_return', entity_id: 55 })),
    '/sale-returns'
  );
  assert.equal(eventHref({ entity_type: 'sale_invoice', entity_id: null }), null);
  assert.equal(eventHref(null), null);
});

test('money, discount and payment formatting', () => {
  assert.equal(formatMoney(1234), 'Rs 1,234');
  assert.equal(formatMoney(-500), '-Rs 500');
  assert.equal(formatMoney(0), 'Rs 0');
  assert.equal(formatMoney(99.5), 'Rs 99.5');
  assert.equal(formatMoney(null), '—');
  assert.equal(formatMoney('nope'), '—');

  assert.equal(discountLabel(ev(1)), null);
  assert.equal(
    discountLabel(ev(2, { discount_flag: true, discount_percentage: 10 })),
    '10% off'
  );
  assert.equal(
    discountLabel(ev(3, { discount_flag: true, discount_amount: 250 })),
    'Rs 250 off'
  );
  assert.equal(discountLabel(ev(4, { discount_flag: true })), 'Discounted');

  assert.equal(paymentLabel('cash'), 'Cash');
  assert.equal(paymentLabel('bank_transfer'), 'Bank Transfer');
  assert.equal(paymentLabel(null), '—');
});

test('event time: clock only today, date + clock for older bills', () => {
  const now = new Date(2026, 11, 12, 15, 0, 0);
  const today = formatEventTime(new Date(2026, 11, 12, 10, 5, 9), now);
  assert.match(today, /^\d{1,2}:\d{2}:\d{2}/);
  const older = formatEventTime(new Date(2026, 11, 10, 10, 5, 9), now);
  assert.match(older, /Dec/); // day/month order is locale-dependent
  assert.match(older, /10/);
  assert.match(older, /\d{1,2}:\d{2}:\d{2}/);
  assert.equal(formatEventTime(null, now), '—');
  assert.equal(formatEventTime('not-a-date', now), '—');
});

test('reconnect backoff doubles from 1s and caps at 15s', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 20].map(nextBackoffMs),
    [1000, 2000, 4000, 8000, 15000, 15000, 15000]
  );
});
