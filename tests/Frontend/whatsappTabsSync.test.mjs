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

test('page: iPhone tab bar Updates/Calls/Tools/Chats/Settings, tab state in URL query', () => {
  assert.match(page, /<WaTabBar/);
  assert.match(page, /WA_TABS/);
  assert.match(page, /next\.set\("tab", tab\)/);
  const ios = readSrc('resources/js/components/WhatsAppIos.jsx');
  assert.match(ios, /role="tab" aria-selected=\{on\}/);
});

test('page: inbox unchanged, phone deep-link implies inbox, settings gear to Settings page', () => {
  assert.match(page, /<WhatsAppInbox/);
  assert.match(page, /initialPhone=\{requestedPhone\}/);
  assert.match(page, /!requestedPhone/);
  assert.doesNotMatch(page, /WhatsAppSettingsTab/, 'settings host moved to Settings page');
  assert.match(page, /<SettingsGearLink tab="whatsapp"/);
  assert.match(page, /navigate\("\/settings\?tab=whatsapp"\)/);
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
  // DocumentSharingSetting shows only the caller's onlySubTabs: the
  // Settings printing tab restricts it to the PDF design (WhatsApp
  // connection lives in Settings -> WhatsApp, never duplicated), and
  // the Setup Wizard explicitly opts in to all three sub-tabs.
  assert.match(docSharing, /onlySubTabs = null/);
  assert.match(docSharing, /allSubTabs\.filter\(\(t\) => onlySubTabs\.includes\(t\.id\)\)/);
  assert.doesNotMatch(docSharing, /showWhatsAppConnection/);
  const setting = readSrc('resources/js/pages/Setting.jsx');
  assert.doesNotMatch(setting, /id: "sharing"/);
  assert.match(setting, /activeTabMeta\.id === "printing"[\s\S]*?<DocumentSharingSetting[\s\S]*?onlySubTabs=\{\["pdf_design"\]\}/);
  const wizard = readSrc('resources/js/pages/SetupWizard.jsx');
  assert.match(wizard, /onlySubTabs=\{\["pdf_design", "whatsapp", "smtp"\]\}/);
  assert.doesNotMatch(wizard, /showWhatsAppConnection/);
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
