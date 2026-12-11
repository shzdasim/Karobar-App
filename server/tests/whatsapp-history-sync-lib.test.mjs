// WhatsApp history sync (2026-12-09) — pure helper tests (node:test).
//
// Covers the sidecar lib's capping + LID resolution: the caps are enforced
// in the sidecar before sending (the phone's RECENT volume is unbounded
// from our side), and a wrong LID resolution stores a phantom "+28..."
// phone the shop can never reply to. The server-side behaviour (storage,
// dedupe, unread, source filter) is covered by
// server/tests/whatsapp-history-sync.test.mjs against the real server.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_HISTORY_CHATS,
  MAX_HISTORY_MESSAGES_PER_CHAT,
  MAX_HISTORY_MESSAGES_TOTAL,
  MAX_HISTORY_CONTACTS,
  buildLidPnMap,
  resolveHistoryChatPhone,
  resolveHistoryContactPhone,
  historyContactDisplayName,
  capHistoryBatch,
} from '../../scripts/whatsapp-agent-lib.mjs';

assert.equal(MAX_HISTORY_CHATS, 500); // raised 2026-12-11 (Lane B)
assert.equal(MAX_HISTORY_MESSAGES_PER_CHAT, 200);
assert.equal(MAX_HISTORY_MESSAGES_TOTAL, 10000);
assert.equal(MAX_HISTORY_CONTACTS, 2000);

// --- LID mapping ------------------------------------------------------------
test('buildLidPnMap maps LID digits to PN digits, skips identity rows', () => {
  const map = buildLidPnMap([
    { lid: '28110661619765@lid', pn: '923001234567@s.whatsapp.net' },
    { lid: '923001234567@lid', pn: '923001234567@s.whatsapp.net' },
    { lid: null, pn: '923009999999@s.whatsapp.net' },
  ]);
  assert.equal(map.get('28110661619765'), '923001234567');
  assert.equal(map.has('923001234567'), false);
  assert.equal(map.size, 1);
});

test('resolveHistoryChatPhone prefers pnJid, then the LID map, then a PN id', () => {
  const map = buildLidPnMap([{ lid: '28110661619765@lid', pn: '923001234567@s.whatsapp.net' }]);
  assert.equal(
    resolveHistoryChatPhone({ id: '28110661619765@lid', pnJid: '923009999999@s.whatsapp.net' }, map),
    '923009999999',
  );
  assert.equal(
    resolveHistoryChatPhone({ id: '28110661619765@lid' }, map),
    '923001234567',
  );
  assert.equal(
    resolveHistoryChatPhone({ id: '923002222222@s.whatsapp.net' }, map),
    '923002222222',
  );
});

test('resolveHistoryChatPhone skips groups (no group row can ever be stored)', () => {
  assert.equal(resolveHistoryChatPhone({ id: '120363123456789@g.us' }, new Map()), '');
  assert.equal(resolveHistoryChatPhone({ id: 'status@broadcast' }, new Map()), '');
});

test('resolveHistoryChatPhone: bare LID with no mapping resolves to empty, not LID digits', () => {
  assert.equal(resolveHistoryChatPhone({ id: '28110661619765@lid' }, new Map()), '');
});

test('resolveHistoryContactPhone prefers phoneNumber, then pnJid, then the LID map', () => {
  const map = buildLidPnMap([{ lid: '28110661619765@lid', pn: '923001234567@s.whatsapp.net' }]);
  assert.equal(
    resolveHistoryContactPhone({ id: 'x@lid', phoneNumber: '923001111111@s.whatsapp.net' }, map),
    '923001111111',
  );
  assert.equal(
    resolveHistoryContactPhone({ id: 'x@lid', pnJid: '923002222222@s.whatsapp.net' }, map),
    '923002222222',
  );
  assert.equal(
    resolveHistoryContactPhone({ id: '28110661619765@lid' }, map),
    '923001234567',
  );
  assert.equal(
    resolveHistoryContactPhone({ id: '923003333333@s.whatsapp.net' }, map),
    '923003333333',
  );
});

test('resolveHistoryContactPhone: bare LID with no mapping is unresolvable (skipped, never stored as a phone)', () => {
  assert.equal(resolveHistoryContactPhone({ id: '28110661619765@lid' }, new Map()), '');
});

test('historyContactDisplayName takes name, then notify, then verifiedName', () => {
  assert.equal(historyContactDisplayName({ name: 'Ayesha', notify: 'ayesha', verifiedName: 'Ayesha Store' }), 'Ayesha');
  assert.equal(historyContactDisplayName({ notify: 'ayesha' }), 'ayesha');
  assert.equal(historyContactDisplayName({ verifiedName: 'Ayesha Store' }), 'Ayesha Store');
  assert.equal(historyContactDisplayName({}), null);
  assert.equal(historyContactDisplayName({ name: '   ' }), null);
});

// --- Caps -------------------------------------------------------------------
const chat = (i) => ({ phone: `923000000${String(i).padStart(3, '0')}`, name: `Chat ${i}`, unread_count: 0, conversation_timestamp: 1700000000 + i });
const msg = (phone, i, ts = 1700000000 + i) => ({ provider_message_id: `HIST-${phone}-${i}`, phone, remote_jid: `${phone}@s.whatsapp.net`, message_timestamp: ts });
const contact = (i) => ({ phone: `923000000${String(i).padStart(3, '0')}`, display_name: `Contact ${i}` });

test('chats cap: 500 most recent by conversationTimestamp, dropped counted', () => {
  const chats = Array.from({ length: 650 }, (_, i) => chat(i));
  const out = capHistoryBatch({ chats, contacts: [], messages: [] });
  assert.equal(out.chats.length, 500);
  assert.equal(out.dropped.chats, 150);
  // Most recent first: chat 649 (newest timestamp) is kept, chat 0 dropped.
  assert.equal(out.chats[0].phone, chat(649).phone);
  assert.equal(out.chats[499].phone, chat(150).phone);
});

test('messages cap: 200 most recent per chat', () => {
  const phone = '923001234567';
  const messages = Array.from({ length: 260 }, (_, i) => msg(phone, i));
  const out = capHistoryBatch({ chats: [], contacts: [], messages });
  assert.equal(out.messages.length, 200);
  assert.equal(out.dropped.messages, 60);
  assert.equal(out.messages[0].provider_message_id, `HIST-${phone}-259`);
});

test('messages cap: 10000 total across chats (per-chat cap applied first)', () => {
  const messages = [];
  for (let c = 0; c < 60; c += 1) {
    const phone = `92300000${String(100 + c).padStart(3, '0')}`;
    for (let i = 0; i < 200; i += 1) messages.push(msg(phone, i, 1700000000 + c * 1000 + i));
  }
  assert.equal(messages.length, 12000);
  const out = capHistoryBatch({ chats: [], contacts: [], messages });
  assert.equal(out.messages.length, 10000);
  assert.equal(out.dropped.messages, 2000);
});

test('contacts cap: 2000, first occurrence per phone wins (name preferred)', () => {
  const contacts = Array.from({ length: 2100 }, (_, i) => contact(i));
  contacts.push({ phone: contact(0).phone, display_name: null }); // dup, no name
  contacts.push({ phone: '923009999999', display_name: null });
  contacts.push({ phone: '923009999999', display_name: 'Late Name' }); // dup, name wins
  const out = capHistoryBatch({ chats: [], contacts, messages: [] });
  assert.equal(out.contacts.length, 2000);
  assert.equal(out.dropped.contacts, 101); // 2101 unique - 2000 kept
  const late = out.contacts.find((c) => c.phone === '923009999999');
  assert.equal(late, undefined); // beyond the 2000 cap, order preserved
  const first = out.contacts.find((c) => c.phone === contact(0).phone);
  assert.equal(first.display_name, 'Contact 0');
});

test('contacts dedupe prefers the occurrence with a name', () => {
  const out = capHistoryBatch({
    chats: [], messages: [],
    contacts: [
      { phone: '923001234567', display_name: null },
      { phone: '923001234567', display_name: 'Ayesha' },
      { phone: '923001234567', display_name: 'Someone Else' },
    ],
  });
  assert.equal(out.contacts.length, 1);
  assert.equal(out.contacts[0].display_name, 'Ayesha');
});

test('messages dedupe by provider id across overlapping chunks', () => {
  const m = msg('923001234567', 1);
  const out = capHistoryBatch({ chats: [], contacts: [], messages: [m, { ...m }, { ...m, body: 'changed' }] });
  assert.equal(out.messages.length, 1);
  assert.equal(out.dropped.messages, 0);
});

test('empty / missing inputs cap to empty, never throw', () => {
  const out = capHistoryBatch({});
  assert.deepEqual(out, { chats: [], contacts: [], messages: [], dropped: { chats: 0, contacts: 0, messages: 0 } });
  const out2 = capHistoryBatch({ chats: [null, { phone: '' }], contacts: [null], messages: [null, {}] });
  assert.equal(out2.chats.length, 0);
  assert.equal(out2.contacts.length, 0);
  assert.equal(out2.messages.length, 0);
});
