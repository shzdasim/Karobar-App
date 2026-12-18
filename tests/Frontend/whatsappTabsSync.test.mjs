// WhatsApp Inbox/Settings tabs + old-messages sync UI (2026-12-12) —
// source contracts, same no-DOM pattern as whatsappSyncCompleteness.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const page = readSrc('resources/js/pages/WhatsApp.jsx');
const settingsTab = readSrc('resources/js/components/WhatsAppSettingsTab.jsx');
const setting = readSrc('resources/js/components/settings/WhatsAppSetting.jsx');
const docSharing = readSrc('resources/js/components/settings/DocumentSharingSetting.jsx');

test('page: iPhone tab bar Chats/Calls/Status/Settings, tab state in URL query', () => {
  assert.match(page, /<WaTabBar/);
  assert.match(page, /label: "Chats"/);
  assert.match(page, /label: "Settings"/);
  assert.match(page, /label: "Calls"/);
  assert.match(page, /label: "Status"/);
  assert.match(page, /\["calls", "status", "settings"\]/);
  assert.match(page, /next\.set\("tab", tab\)/);
  const ios = readSrc('resources/js/components/WhatsAppIos.jsx');
  assert.match(ios, /role="tab" aria-selected=\{on\}/);
});

test('page: inbox unchanged, phone deep-link implies inbox, settings tab renders host', () => {
  assert.match(page, /<WhatsAppInbox/);
  assert.match(page, /initialPhone=\{requestedPhone\}/);
  assert.match(page, /!requestedPhone/);
  assert.match(page, /<WhatsAppSettingsTab \/>/);
  // Connection settings button + banner switch tabs instead of leaving.
  assert.match(page, /selectTab\("settings"\)/);
  assert.doesNotMatch(page, /navigate\("\/settings/);
});

test('settings tab host: reuses WhatsAppSetting, loads + saves whatsapp_* subset only', () => {
  assert.match(settingsTab, /import WhatsAppSetting from "@\/components\/settings\/WhatsAppSetting\.jsx"/);
  assert.match(settingsTab, /axios\.get\("\/api\/settings"/);
  assert.match(settingsTab, /axios\.post\("\/api\/settings", payload\)/);
  assert.match(settingsTab, /WHATSAPP_FIELDS/);
  assert.match(settingsTab, /setting\.view/);
  assert.match(settingsTab, /setting\.update/);
  assert.match(settingsTab, /Save WhatsApp Settings/);
});

test('Settings page no longer duplicates connection setup; wizard opts in', () => {
  // DocumentSharingSetting hides the WhatsApp connection sub-tab unless
  // showWhatsAppConnection is passed (Setup Wizard only).
  assert.match(docSharing, /showWhatsAppConnection = false/);
  assert.match(docSharing, /showWhatsAppConnection && subTab === "whatsapp"/);
  const setting = readSrc('resources/js/pages/Setting.jsx');
  assert.doesNotMatch(setting, /id: "sharing"/);
  assert.match(setting, /activeTab === "printer"[\s\S]*?<DocumentSharingSetting/);
  const wizard = readSrc('resources/js/pages/SetupWizard.jsx');
  assert.match(wizard, /showWhatsAppConnection/);
});

test('phone sync panel: sync old messages action with progress, stop, honest limits', () => {
  assert.match(setting, /Sync old messages & chats/);
  assert.match(setting, /\/api\/whatsapp\/sync\/history/);
  assert.match(setting, /\/api\/whatsapp\/sync\/history\/stop/);
  assert.match(setting, /Stop sync/);
  assert.match(setting, /chats_done/);
  assert.match(setting, /messages_added/);
  assert.match(setting, /only sends old chat history when the device first links/);
  assert.match(setting, /only receives the history the phone hands over/);
  assert.match(setting, /Keep the shop phone online/);
});
