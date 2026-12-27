// Top-bar WhatsApp popup = same iPhone design + same options as the
// full page (2026-12-18, Malik): Updates / Calls / Tools / Chats / Settings,
// Settings carrying the WhatsApp Business settings. Compact popup.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const popup = readSrc('resources/js/components/WhatsAppPopup.jsx');
const page = readSrc('resources/js/pages/WhatsApp.jsx');
const ios = readSrc('resources/js/components/WhatsAppIos.jsx');
const topbar = readSrc('resources/js/components/Topbar.jsx');

test('popup tab bar has the same five WhatsApp Business options as the page', () => {
  for (const [id, label, icon] of [
    ['updates', 'Updates', 'updates'], ['calls', 'Calls', 'calls'], ['tools', 'Tools', 'tools'],
    ['chats', 'Chats', 'chats'], ['settings', 'Settings', 'settings'],
  ]) {
    assert.match(ios, new RegExp(`id: "${id}", label: "${label}", icon: "${icon}"`), label);
  }
  assert.match(popup, /<WaTabBar compact active=\{activeTab\} onSelect=\{selectTab\}/);
  assert.match(ios, /compact = false/);
});

test('popup renders Calls and Status; Settings tab doorways to Settings page', () => {
  assert.match(popup, /import \{ WhatsAppCallsTab, WhatsAppStatusTab \}/);
  assert.match(popup, /<WhatsAppCallsTab \/>/);
  assert.match(popup, /<WhatsAppStatusTab \/>/);
  assert.doesNotMatch(popup, /WhatsAppSettingsTab/, 'one settings home: Settings page');
  assert.match(popup, /data-whatsapp-popup-settings-link/);
  const settings = readSrc('resources/js/components/WhatsAppSettingsTab.jsx');
  assert.match(settings, /<WhatsAppBusinessSettings/);
  // Compact scrollable iOS grouped background for the non-chat sections.
  assert.match(popup, /testId=\"whatsapp-popup-settings\" className=\"[^\"]*overflow-y-auto[^\"]*bg-\[#F2F2F7\]/);
  // Visited panels stay mounted (state survives tab switches).
  assert.match(popup, /visitedTabs\.has\("calls"\)/);
  assert.match(popup, /visitedTabs\.has\("updates"\)/);
  assert.match(popup, /visitedTabs\.has\("settings"\)/);
});

test('phone/document opens Chats; full page lands on the same section', () => {
  assert.match(popup, /if \(open && \(initialPhone \|\| pendingDocument\)\) selectTab\("chats"\)/);
  assert.match(popup, /onOpenFullPage\(activeTab\)/);
  assert.match(topbar, /onOpenFullPage=\{\(tab\) =>/);
  assert.match(topbar, /navigate\(tab && tab !== "chats" \? `\/whatsapp\?tab=\$\{tab\}` : "\/whatsapp"\)/);
  // Escape belongs to the status viewer / sheets above the popup.
  assert.match(popup, /whatsapp-status-viewer/);
  assert.match(popup, /whatsapp-action-sheet/);
  // Business account is named honestly in the header.
  assert.match(popup, /account_type === "business"[\s\S]*?"WhatsApp Business"/);
});
