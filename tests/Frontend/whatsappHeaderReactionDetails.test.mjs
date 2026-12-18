// WhatsApp header / reactions / contact details (Malik 2026-12-18).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = (r) => fs.readFileSync(new URL(`../../${r}`, import.meta.url), 'utf8');
const inbox = read('resources/js/components/WhatsAppInbox.jsx');
const css = read('resources/css/app.css');
const agent = read('scripts/whatsapp-agent.mjs');
const lib = read('scripts/whatsapp-agent-lib.mjs');
const route = read('server/src/routes/whatsapp.js');

test('headers compact with explicit fill/ink pair (no white-on-white)', () => {
  assert.match(inbox, /whatsapp-chat-header px-3 py-1\.5/);
  assert.doesNotMatch(inbox, /whatsapp-contacts-strip/); // iOS Chats has no contacts strip
  assert.match(css, /\.whatsapp-chat-header[^{]*\{[^}]*background: #EFEAE2 !important; color: #111B21 !important/);
  assert.match(css, /\.dark \.whatsapp-chat-header[^{]*\{[^}]*background: #202C33 !important; color: #E9EDEF !important/);
  assert.match(css, /\.whatsapp-popup-header \{ background: #F6F6F6 !important; color: #111B21 !important;/);
});

test('reaction frames become emoji on target, never a [reaction] row', () => {
  assert.match(lib, /export function extractReaction/);
  assert.doesNotMatch(lib, /"audioMessage", "reactionMessage"/);
  assert.equal((agent.match(/extractReaction\(wamessage\)/g) || []).length, 2); // live + history
  assert.match(agent, /provider_message_id: reaction\.targetId/);
  assert.match(route, /m\.message_type <> \\'reaction\\'/);
  assert.match(inbox, /data-testid="whatsapp-reaction-badge"/);
  assert.match(inbox, /absolute -bottom-2\.5 right-2/);
});

test('contact details open from list avatar and chat header identity', () => {
  assert.match(inbox, /setContactDetailPhone\(c\.phone\)/);
  assert.match(inbox, /onClick=\{\(\) => setContactDetailPhone\(selectedConv\.phone\)\}/);
  assert.match(inbox, /(data-testid|testId)="whatsapp-contact-details"/);
  assert.match(inbox, /Contact info/);
});
