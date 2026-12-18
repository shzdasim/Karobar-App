// WhatsApp iPhone UI/UX (2026-12-18, Malik: same look/feel + UX, not
// plain text) — source contracts for the iOS kit and its wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const ios = readSrc('resources/js/components/WhatsAppIos.jsx');
const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
const menus = readSrc('resources/js/components/WhatsAppActionMenus.jsx');
const page = readSrc('resources/js/pages/WhatsApp.jsx');

test('iOS kit: icons, sheet grabber, action sheet, tab bar, grouped rows, switch', () => {
  for (const name of ['WaIcon','WaSheet','WaActionSheet','WaTabBar','WaGroupedRow','WaSwitch','WaNavButton','WaMenuItem']) {
    assert.match(ios, new RegExp(`export function ${name}`), name);
  }
  assert.match(ios, /backdrop-blur/);
  assert.match(ios, /role="switch"/);
  assert.match(ios, /whatsapp-tab-bar/);
});

test('no plain-text glyph controls remain in inbox/menus', () => {
  for (const glyph of ['⌄','⋯','😊','📌','🔇','↪','🚫','🖼️','📄','💬','👥','📣']) {
    assert.ok(!inbox.includes(glyph), `inbox glyph ${glyph}`);
    assert.ok(!menus.includes(glyph), `menus glyph ${glyph}`);
  }
  assert.doesNotMatch(page, />Refresh</);
  assert.doesNotMatch(page, />Connection settings</);
});

test('swipe + long-press equivalents wired to real actions', () => {
  assert.match(inbox, /data-testid="whatsapp-chat-row"/);
  assert.match(inbox, /chat-archive/); assert.match(inbox, /chat-mute/); assert.match(inbox, /chat-pin/);
  assert.match(inbox, /setReplyTo\(m\)/); // swipe-to-reply
  assert.match(inbox, /setTimeout\(\(\) => setMsgMenuId\(m\.id\), 550\)/); // long-press
  assert.match(inbox, /onContextMenu/);
});

test('attach grid, reaction pill, context-menu icons, composer camera/sticker', () => {
  assert.match(menus, /grid grid-cols-3/);
  assert.match(menus, /whatsapp-reaction-pill/);
  assert.match(menus, /icon="reply"/); assert.match(menus, /icon="trash"/);
  assert.match(inbox, /aria-label="Camera — send photo or video"/);
  assert.match(inbox, /pickFile\("photo-video"\)/);
  assert.match(menus, /WaActionSheet/);
  assert.match(menus, /WaSheet/);
});
