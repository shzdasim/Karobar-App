// WhatsApp sync completeness (2026-12-11, Lane B) — source contracts.
// Same no-DOM pattern as whatsappHistorySync.test.mjs: pin the wiring —
// thread pagination + load-older-from-phone, archived/pinned/muted
// badges, deleted/edited/reaction rendering, Settings re-sync button.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
const settings = readSrc('resources/js/components/settings/WhatsAppSetting.jsx');
const sidecar = readSrc('scripts/whatsapp-agent.mjs');

test('inbox: thread paginates stored history, then loads older from phone', () => {
  assert.match(inbox, /threadLimit/);
  assert.match(inbox, /Show older messages/);
  assert.match(inbox, /Load older messages from phone/);
  assert.match(inbox, /\/fetch-older/);
});

test('inbox: archived / pinned / muted badges render from synced chat state', () => {
  assert.match(inbox, /c\.pinned_at/);
  assert.match(inbox, /Number\(c\.archived\) === 1/);
  assert.match(inbox, /c\.mute_end_time/);
});

test('inbox: deleted placeholder, edited label and reaction render', () => {
  assert.match(inbox, /This message was deleted/);
  assert.match(inbox, /m\.edited_at/);
  assert.match(inbox, /m\.reaction/);
});

test('settings: phone-sync panel with re-sync chat states button', () => {
  assert.match(settings, /Phone sync/);
  assert.match(settings, /Re-sync chat states/);
  assert.match(settings, /\/api\/whatsapp\/sync\/chat-states/);
});

test('sidecar: full history accepted, fromMe + offline + app-state wired', () => {
  assert.match(sidecar, /syncFullHistory: true/);
  assert.match(sidecar, /shouldSyncHistoryMessage: \(\) => true/);
  assert.match(sidecar, /sourceForUpsertType\(upsertType\)/);
  assert.match(sidecar, /chats\.update/);
  assert.match(sidecar, /messages\.reaction/);
  assert.match(sidecar, /fetchMessageHistory/);
  assert.match(sidecar, /resyncAppState/);
});
