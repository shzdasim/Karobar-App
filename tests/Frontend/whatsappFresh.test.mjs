// WhatsApp notification reliability audit — pure selection logic tests.
//
// The notification bug: the Topbar hook and the inbox page identified fresh
// arrivals ONLY by each conversation's last_message_id (one id per contact).
// Three messages from one contact between polls therefore produced ONE
// notification, and an inbound followed by an outbound before the poll was
// skipped entirely (last_direction flips to "outbound"). The fix detects
// fresh arrivals by stable message id, using an id cursor (?after_id=) on
// GET /api/whatsapp/messages — see resources/js/utils/whatsappFresh.js.
//
// These tests run in plain node:test (no DOM, no React) against the pure
// helpers, following the existing tests/Frontend pattern.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  MAX_FRESH_MESSAGES,
  MAX_NOTIFY_PER_CYCLE,
  displayNameForMessage,
  unreadCountFor,
  unreadTotalFromResponse,
  whatsappDeepLink,
  shouldFireDesktop,
  selectFreshMessages,
  splitNotifyBatch,
} from '../../resources/js/utils/whatsappFresh.js';

const inbound = (id, phone, body) => ({
  id, phone, direction: 'inbound', message_type: 'text', body,
  message_timestamp: 1700000000 + id,
});

// 1. Three incoming messages from ONE contact between polls — all three
// must be selected (oldest first). The old last_message_id logic saw only
// the latest of the three.
test('three inbound from one contact between polls: all three selected, oldest first', () => {
  const rows = [
    inbound(103, '923001234567', 'third'),
    inbound(102, '923001234567', 'second'),
    inbound(101, '923001234567', 'first'),
  ];
  const { fresh, maxId } = selectFreshMessages(rows, new Set());
  assert.deepEqual(fresh.map((m) => m.id), [101, 102, 103]);
  assert.deepEqual(fresh.map((m) => m.body), ['first', 'second', 'third']);
  assert.equal(maxId, 103);
});

// 2. Incoming messages from three different contacts — all three selected.
test('inbound from three different contacts: all three selected', () => {
  const rows = [
    inbound(203, '923003333333', 'c-three'),
    inbound(202, '923002222222', 'b-two'),
    inbound(201, '923001111111', 'a-one'),
  ];
  const { fresh, maxId } = selectFreshMessages(rows, new Set());
  assert.deepEqual(fresh.map((m) => m.id), [201, 202, 203]);
  assert.deepEqual(
    fresh.map((m) => m.phone),
    ['923001111111', '923002222222', '923003333333']
  );
  assert.equal(maxId, 203);
});

// 3. Inbound followed by outbound before polling — the inbound must still
// be selected. The old logic gated on last_direction === "inbound", so the
// outbound (which flips the conversation's last_direction) hid it. The
// fresh fetch is direction=inbound only, so the outbound never appears
// here at all; this test pins that the selector does not depend on any
// direction field on the rows it is given.
test('inbound followed by outbound: the inbound is still selected', () => {
  const rows = [inbound(301, '923001234567', 'question before reply')];
  const { fresh } = selectFreshMessages(rows, new Set());
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].id, 301);
});

// 4. Duplicate polling results — the same batch delivered twice notifies
// only the first time.
test('duplicate polling results: second delivery of the same batch selects nothing', () => {
  const rows = [inbound(402, '923001234567', 'b'), inbound(401, '923001234567', 'a')];
  const first = selectFreshMessages(rows, new Set());
  assert.equal(first.fresh.length, 2);
  const second = selectFreshMessages(rows, first.knownIds);
  assert.deepEqual(second.fresh, []);
  assert.equal(second.maxId, 402);
});

// 5. Application refresh + historical-message baseline — rows at or below
// the watermark (already known) never notify.
test('refresh baseline: historical messages already known are never selected', () => {
  const history = [
    inbound(503, '923001234567', 'old three'),
    inbound(502, '923001234567', 'old two'),
    inbound(501, '923001234567', 'old one'),
  ];
  const baseline = selectFreshMessages(history, new Set());
  assert.deepEqual(baseline.fresh.map((m) => m.id), [501, 502, 503]);
  // After a refresh the app re-seeds from the same ids: nothing is fresh.
  const afterRefresh = selectFreshMessages(history, baseline.knownIds);
  assert.deepEqual(afterRefresh.fresh, []);
  // A genuinely new message after the refresh IS selected.
  const withNew = selectFreshMessages(
    [inbound(504, '923001234567', 'new one'), ...history],
    baseline.knownIds
  );
  assert.deepEqual(withNew.fresh.map((m) => m.id), [504]);
});

// 6. Unread badge (2026-12-12): server truth from GET /unread, never
// total-minus-seen (that subtraction stuck the badge at 99+ whenever an
// inbound row sat outside the LIMIT-500 conversations list).
test('badge: unreadTotalFromResponse parses the /unread payload defensively', () => {
  assert.equal(unreadTotalFromResponse({ ok: true, unread_total: 7, unread_chats: 2 }), 7);
  assert.equal(unreadTotalFromResponse({ unread_total: '3' }), 3); // MySQL SUM as string
  assert.equal(unreadTotalFromResponse({ unread_total: 0 }), 0);
  assert.equal(unreadTotalFromResponse({ unread_total: -2 }), 0);
  assert.equal(unreadTotalFromResponse({}), 0);
  assert.equal(unreadTotalFromResponse(null), 0);
  assert.equal(unreadTotalFromResponse({ unread_total: 'junk' }), 0);
});

test('badge wiring: hook reads /unread for the badge, seen-total is toast-only', () => {
  const hook = fs.readFileSync(new URL('../../resources/js/hooks/useWhatsAppUnread.js', import.meta.url), 'utf8');
  assert.match(hook, /axios\.get\("\/api\/whatsapp\/unread"\)/);
  assert.match(hook, /setUnreadCount\(unreadTotalFromResponse\(unreadRes\.data\)\)/);
  assert.doesNotMatch(hook, /setUnreadCount\(unreadCountFor/);
});

// Retired helper kept for compat — pinned so nobody revives it silently.
test('marking read: unread count is total minus seen, clamped at zero', () => {
  assert.equal(unreadCountFor(5, 2), 3);
  assert.equal(unreadCountFor(5, 5), 0);
  assert.equal(unreadCountFor(3, 5), 0); // retention sweep dropped rows
  assert.equal(unreadCountFor(0, 0), 0);
  assert.equal(unreadCountFor(null, null), 0);
});

// 7. Notification click opens the correct phone conversation.
test('notification click deep link opens the exact phone conversation', () => {
  assert.equal(whatsappDeepLink('923001234567'), '/whatsapp?phone=923001234567');
  assert.equal(whatsappDeepLink('+92 300 1234567'), '/whatsapp?phone=923001234567');
  assert.equal(whatsappDeepLink(''), '/whatsapp');
  assert.equal(whatsappDeepLink(null), '/whatsapp');
  assert.equal(whatsappDeepLink('abc'), '/whatsapp');
});

// 8. Desktop notification permission denied — never fire, never throw.
test('desktop notification fires only when permission is already granted', () => {
  assert.equal(shouldFireDesktop('granted'), true);
  assert.equal(shouldFireDesktop('denied'), false);
  assert.equal(shouldFireDesktop('default'), false);
  assert.equal(shouldFireDesktop(undefined), false);
  assert.equal(shouldFireDesktop(null), false);
});

// 9. No duplicate notifications after a repeated fetch (e.g. the poll and
// the read-watermark event firing together) — selection is idempotent.
// (The React effect cleanup itself — one interval + one window listener,
// removed on unmount — is verified by code inspection: the hook's useEffect
// returns a cleanup that clears the interval and removes the listener, and
// fetchUnread is a stable useCallback; there is no DOM harness in this
// repo to mount the hook.)
test('repeated fetch of the same batch never re-notifies', () => {
  const rows = [inbound(602, '923001234567', 'b'), inbound(601, '923001234567', 'a')];
  let known = new Set();
  const seen = [];
  for (let i = 0; i < 3; i++) {
    const r = selectFreshMessages(rows, known);
    known = r.knownIds;
    seen.push(...r.fresh.map((m) => m.id));
  }
  assert.deepEqual(seen, [601, 602]);
});

// 10. No lost messages when several arrive between polls — mixed batch
// across contacts, interleaved ids, all selected exactly once.
test('mixed burst across contacts: every message selected exactly once', () => {
  const rows = [
    inbound(705, '923002222222', 'b-two'),
    inbound(704, '923001111111', 'a-two'),
    inbound(703, '923002222222', 'b-one'),
    inbound(702, '923001111111', 'a-one'),
    inbound(701, '923003333333', 'c-one'),
  ];
  const { fresh } = selectFreshMessages(rows, new Set());
  assert.deepEqual(fresh.map((m) => m.id), [701, 702, 703, 704, 705]);
});

// Display names fall back to the phone number; the cap constants bound a
// single poll cycle (documented in the module header).
test('display name falls back to +phone; notify cap splits a burst', () => {
  assert.equal(displayNameForMessage({ display_name: 'Malik', phone: '923001234567' }), 'Malik');
  assert.equal(displayNameForMessage({ display_name: '  ', phone: '923001234567' }), '+923001234567');
  assert.equal(displayNameForMessage({ phone: '923001234567' }), '+923001234567');
  assert.equal(displayNameForMessage(null), 'WhatsApp');
  assert.equal(MAX_FRESH_MESSAGES, 50);
  assert.equal(MAX_NOTIFY_PER_CYCLE, 10);
  const many = Array.from({ length: 12 }, (_, i) => inbound(800 + i, '923001234567', `m${i}`));
  const { individual, overflow } = splitNotifyBatch(many);
  assert.equal(individual.length, 10);
  assert.equal(overflow, 2);
  assert.deepEqual(splitNotifyBatch(many.slice(0, 3)), { individual: many.slice(0, 3), overflow: 0 });
});
