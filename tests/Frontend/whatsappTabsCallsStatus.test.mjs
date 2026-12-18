// WhatsApp iPhone tabs (2026-12-18, Malik): Chats / Calls / Status /
// Settings. Calls = honest history + reject (no call-media dummy
// buttons); Status = view/create/upload; Settings = whole WhatsApp.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const page = readSrc('resources/js/pages/WhatsApp.jsx');
const tabs = readSrc('resources/js/components/WhatsAppCallsStatus.jsx');
const settings = readSrc('resources/js/components/WhatsAppSettingsTab.jsx');
const routes = readSrc('server/src/routes/whatsapp.js');
const agent = readSrc('scripts/whatsapp-agent.mjs');

test('bottom tab bar: Updates, Calls, Tools, Chats, Settings with deep links', () => {
  for (const [id, label] of [['updates', 'Updates'], ['calls', 'Calls'], ['tools', 'Tools'], ['chats', 'Chats'], ['settings', 'Settings']]) {
    assert.match(readSrc('resources/js/components/WhatsAppIos.jsx'), new RegExp(`id: "${id}", label: "${label}"`), label);
  }
  assert.match(page, /WA_TABS/);
  assert.match(page, /WhatsAppCallsTab/);
  assert.match(page, /WhatsAppStatusTab/);
});

test('calls: history + reject only, no dummy answer/place-call buttons', () => {
  assert.match(tabs, /\/api\/whatsapp\/calls/);
  assert.match(tabs, /reject-call/);
  assert.match(tabs, /can only be answered/);
  assert.doesNotMatch(tabs, />Answer</);
  assert.doesNotMatch(tabs, /start-call/);
  assert.match(routes, /router\.get\('\/calls'/);
  assert.match(routes, /can_call: false/);
  assert.match(agent, /ev\.on\("call"/);
  assert.match(routes, /whatsapp_calls/);
});

test('status: 24h feed grouped by author, viewer, text/photo/video post', () => {
  assert.match(tabs, /\/api\/whatsapp\/status-feed/);
  assert.match(tabs, /whatsapp-status-viewer/);
  assert.match(tabs, /My Status/);
  assert.match(tabs, /status-post/);
  assert.match(tabs, /media_base64/);
  assert.match(tabs, /background_color/);
  assert.match(routes, /router\.get\('\/status-feed'/);
  assert.match(routes, /24 \* 3600/);
  assert.match(routes, /participant_phone/);
});

test('settings: whole WhatsApp — profile, privacy, notifications, chats, storage, help', () => {
  for (const label of ['Profile photo', 'Notifications', 'Chats', 'Storage and data', 'Help', 'Linked device']) {
    assert.ok(settings.includes(label), label);
  }
  assert.match(settings, /profile-photo/);
  assert.match(settings, /writeStoredWhatsAppSoundToggle/);
  assert.match(settings, /karobar_whatsapp_enter_send/);
  assert.match(settings, /WhatsApp Business profile/);
  assert.match(settings, /Privacy/);
});

test('status audience: real remote_jid (LID kept), no local numbers, own JID added by sidecar', () => {
  const lib = readSrc('scripts/whatsapp-agent-lib.mjs');
  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // UI sends each chat's real JID, never bare LID digits as a phone.
  assert.match(tabs, /c\.remote_jid/);
  assert.match(tabs, /s\\\.whatsapp\\\.net\|lid/);
  assert.match(inbox, /statusEntry/);
  // Sidecar puts the shop's own PN+LID in statusJidList (else My Status
  // is invisible on the phone) and verifies bare phones via onWhatsApp.
  assert.match(lib, /buildStatusJidList/);
  assert.match(lib, /broadcast: true/);
  assert.match(agent, /ownLid/);
});
