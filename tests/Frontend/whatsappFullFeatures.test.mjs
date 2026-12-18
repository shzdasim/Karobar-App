// WhatsApp full-features frontend (2026-12-18): every control wired to
// POST /api/whatsapp/action per contract; no dummy buttons; iPhone
// ditto design preserved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const read = (r) => fs.readFileSync(new URL(`../../${r}`, import.meta.url), 'utf8');
const inbox = read('resources/js/components/WhatsAppInbox.jsx');
const menus = read('resources/js/components/WhatsAppActionMenus.jsx');
const settings = read('resources/js/components/WhatsAppSettingsTab.jsx');
const popup = read('resources/js/components/WhatsAppPopup.jsx');
const bizSettings = read('resources/js/components/WhatsAppBusinessSettings.jsx');
const css = read('resources/css/app.css');
const all = inbox + menus + settings + bizSettings;

const ACTIONS = [
  'send-text', 'react', 'edit', 'delete-everyone', 'delete-for-me',
  'forward', 'star', 'chat-archive', 'chat-mute', 'chat-pin',
  'chat-clear', 'chat-delete', 'block', 'unblock', 'disappearing',
  'send-media', 'send-poll', 'send-location', 'send-contact',
  'group-create', 'group-participants', 'group-subject', 'group-leave',
  'group-invite-code', 'group-join', 'group-setting', 'group-metadata',
  'broadcast-send', 'status-post', 'profile-name', 'profile-status',
  'privacy-get', 'privacy-set', 'presence', 'newsletter-create',
  'newsletter-follow', 'community-create',
];

test('contract: one action door, every action wired', () => {
  assert.match(menus, /axios\.post\("\/api\/whatsapp\/action"/);
  for (const action of ACTIONS) {
    assert.ok(all.includes(`"${action}"`), `action not wired: ${action}`);
  }
  assert.match(inbox, /\/api\/whatsapp\/search/); // global search
});

test('message menu: reactions, reply/edit/delete/forward/star/copy/download', () => {
  for (const e of ['❤️', '😂', '😮', '😢', '🙏', '👍']) assert.ok(menus.includes(e), e);
  assert.match(menus, /Remove reaction/);
  assert.match(menus, /label="Reply"/);
  assert.match(menus, /label="Edit"/);
  assert.match(menus, /Delete for everyone/);
  assert.match(menus, /Delete for me/);
  assert.match(menus, /label="Forward"/);
  assert.match(menus, /Unstar/);
  assert.match(menus, /label="Copy"/);
  assert.match(menus, /label="Save" icon="document"/);
  assert.match(inbox, /onContextMenu/); // right-click
  assert.match(inbox, /longPressRef/); // long-press
  assert.match(inbox, /whatsapp-reply-quote/); // quote bar
  assert.match(inbox, /reply_to: \{ provider_id/);
  assert.match(inbox, /m\.quoted_body/); // quoted block in bubble
  assert.match(inbox, /m\.forwarded/);
  assert.match(inbox, /m\.starred/);
  assert.match(inbox, /m\.view_once/);
});

test('composer: attach kinds, poll/location/contact, view-once, emoji, voice, presence', () => {
  for (const label of ['Photos', 'Camera', 'Document', 'Audio', 'Sticker', 'GIF', 'Poll', 'Location', 'Contact']) {
    assert.ok(menus.includes(`"${label}"`), label);
  }
  assert.match(menus, /View once/);
  assert.match(inbox, /kind: "ptt"/); // voice note
  assert.match(inbox, /MediaRecorder/);
  assert.match(inbox, /canRecordVoice/); // hidden when unsupported
  assert.match(menus, /Send my current location/);
  assert.match(menus, /navigator\.geolocation/);
  assert.match(menus, /selectable_count/);
  assert.match(inbox, /"presence", \{ phone: selectedPhone, type: "composing" \}/);
  assert.match(menus, /COMPOSER_EMOJIS/);
  for (const kind of ['"image"', '"video"', '"gif"', '"document"', '"audio"', '"sticker"']) {
    assert.ok(inbox.includes(kind) || menus.includes(kind), kind);
  }
});

test('chat header + list: search/mute/archive/pin/disappearing/block/clear/delete, compose, archived, starred', () => {
  for (const label of ['Search', 'Disappearing messages', 'Clear chat', 'Delete chat', 'Archive chat', 'Pin chat']) {
    assert.ok(menus.includes(label), label);
  }
  assert.match(menus, /86400/); assert.match(menus, /604800/); assert.match(menus, /7776000/);
  assert.match(inbox, /whatsapp-blocked-banner/);
  assert.match(inbox, /whatsapp-thread-search/);
  assert.match(inbox, /whatsapp-global-search/);
  for (const label of ['New chat', 'New group', 'Broadcast message', 'Post status', 'Starred messages', 'Join group']) {
    assert.ok(menus.includes(label), label);
  }
  assert.match(inbox, /setChatFilter\("archived"\)/);
  assert.match(inbox, /c\.is_group/); // group rows labelled
  assert.match(menus, /whatsapp-chat-row-menu/);
});

test('info sheet: group participants/subject/invite/settings/leave; 1:1 block/disappearing/starred', () => {
  assert.match(inbox, /groupMeta\.participants/);
  for (const op of ['"add"', '"remove"', '"promote"', '"demote"']) assert.ok(inbox.includes(op), op);
  assert.match(inbox, /chat\.whatsapp\.com/);
  assert.match(inbox, /Only admins can send messages/);
  assert.match(inbox, /Only admins can edit group info/);
  assert.match(inbox, /Leave group/);
  assert.match(inbox, /Starred messages/);
  assert.match(inbox, /Block contact/);
});

test('settings: profile, privacy selects from privacy-get, newsletter, community, honest note', () => {
  assert.match(settings, /whatsapp-account-section/);
  for (const key of ['last_seen', 'online', 'profile_photo', 'status', 'read_receipts', 'groups_add']) {
    assert.ok(settings.includes(`key: "${key}"`), key);
  }
  assert.match(settings, /Voice\/video calls and reporting a contact are not available/);
});

test('no dummy controls; ditto design + popup modal carve-out preserved', () => {
  assert.doesNotMatch(all, /onClick=\{\(\) => \{\}\}/);
  assert.doesNotMatch(all, /TODO|coming soon/i);
  assert.match(css, /\.whatsapp-chat-header \{ background: #EFEAE2/);
  assert.match(css, /\.wa-wallpaper \{ background-color: #EFEAE2/);
  assert.match(inbox, /whatsapp-reaction-badge/);
  assert.match(popup, /whatsapp-action-modal/);
  assert.match(css, /\.wa-menu/);
  assert.match(css, /\.wa-quoted/);
});
