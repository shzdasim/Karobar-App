// WhatsApp iPhone ditto (Malik 2026-12-18): iOS tokens/layout, desktop two-pane.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = (r) => fs.readFileSync(new URL(`../../${r}`, import.meta.url), 'utf8');
const inbox = read('resources/js/components/WhatsAppInbox.jsx');
const css = read('resources/css/app.css');
const page = read('resources/js/pages/WhatsApp.jsx');

test('iOS tokens: beige header/wallpaper, mint outgoing, white incoming, dark mirrors', () => {
  assert.match(css, /\.whatsapp-chat-header \{ background: #EFEAE2 !important; color: #111B21 !important/);
  assert.match(css, /\.wa-wallpaper \{ background-color: #EFEAE2/);
  assert.match(css, /\.wa-bubble-out \{ --wa-bubble-bg: #D9FDD3; \}/);
  assert.match(css, /\.dark \.wa-bubble-out \{ --wa-bubble-bg: #005C4B; \}/);
  assert.match(css, /border-radius: 8px/);
  assert.match(css, /SF Pro Text/);
  assert.doesNotMatch(css, /\.whatsapp-popup-header \{ background: #008069/); // not Android teal
});

test('chat list: Chats title, search, All/Unread chips, 49px avatar, count badge, no strip', () => {
  assert.match(inbox, />Chats<\/h2>/);
  assert.match(inbox, /placeholder="Search"/);
  assert.match(inbox, /\["all","All"\],\["unread","Unread"\]/);
  assert.match(inbox, /h-\[49px\] w-\[49px\]/);
  assert.match(inbox, /data-testid="whatsapp-unread-badge"/);
  assert.doesNotMatch(inbox, /whatsapp-contacts-strip/);
  assert.doesNotMatch(inbox, /message\{c\.message_count === 1/); // no phone/count line in row
});

test('thread: grouped bubbles with tail, date pill, SVG ticks, iOS composer', () => {
  assert.match(inbox, /wa-bubble-tail-in/);
  assert.match(inbox, /wa-bubble-tail-out/);
  assert.match(inbox, /firstInRun/);
  assert.match(inbox, /dayLabel\(m\.message_timestamp\)/);
  assert.match(inbox, /function WaTicks/);
  assert.match(inbox, /#53BDEB/);
  assert.match(inbox, /placeholder="Message"/);
  assert.match(inbox, /rounded-\[20px\]/);
  assert.match(inbox, /aria-label="Send message"/);
});

test('contact info grouped iOS sheet; page iPhone tab bar Chats/Settings', () => {
  assert.match(inbox, /wa-group mx-4/);
  assert.match(css, /\.whatsapp-contact-details \{ background: #F2F2F7 !important/);
  assert.match(page, /label: "Chats"/);
  assert.match(page, /<WaTabBar/);
});
