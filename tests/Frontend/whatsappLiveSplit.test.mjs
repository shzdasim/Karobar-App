// WhatsApp Live pill wiring + inbox/settings split — source-contract tests
// (node:test, no DOM/React mount; same harness as whatsappPopup.test.mjs).
//
// These pin the wiring the 2026-12-08 fixes promise, updated for
// Malik's 2026-12-12 reversal ("bring whatsapp connection setting to
// our sidebar whatsapp with two tabs one inbox other settings"):
//   (1) the dropdown "Live" pill is derived from GET /api/whatsapp/status
//       via resolveWhatsAppLivePill — never a hardcoded literal;
//   (2) the /whatsapp page has Inbox + Settings tabs; the Inbox tab is
//       the unchanged inbox, the Settings tab hosts the connection
//       panel via WhatsAppSettingsTab (never a second copy of it);
//   (3) the connection Control Center does NOT live in Settings anymore
//       (Malik 2026-12-14) — WhatsApp page Settings tab only (wizard
//       first-run excepted); PDF sharing sits under Settings → Printing.
// Live behaviour is proven in the packaged-app verification (see
// ~/workspace/karobar-whatsapp-crm/whatsapp-live-autostart-split/NOTES.md),
// not here, because there is no DOM/React harness in this repo.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

// --- (1) Live pill: derived state, never hardcoded -------------------------
test('dropdown Live pill is derived from /api/whatsapp/status, not hardcoded', () => {
  const popup = readSrc('resources/js/components/WhatsAppPopup.jsx');
  // The pill reads the real agent state...
  assert.match(popup, /resolveWhatsAppLivePill/);
  assert.match(popup, /import \{ resolveWhatsAppLivePill \} from "@\/utils\/whatsappLive\.js"/);
  assert.match(popup, /axios\.get\("\/api\/whatsapp\/status"\)/);
  // ...on open, and re-checks every 10s while open (same cadence as the
  // inbox poll) so a state change while the panel is open shows up.
  assert.match(popup, /setInterval\(fetchStatus, 10000\)/);
  // ...and renders whatever the helper returns, with a stable hook for
  // the live driver to read.
  assert.match(popup, /data-testid="whatsapp-live-pill"/);
  assert.match(popup, /\{livePill\.label\}/);
  // The old hardcoded pill is gone: no literal "Live" text node. (The
  // word "Live" still appears in comments explaining the rule — that is
  // not a pill.) The tone mapping (green/amber/muted classes) keys off
  // the helper's tone, so the colour follows the derived state.
  assert.doesNotMatch(popup, />\s*Live\s*</, 'no hardcoded Live text node');
  assert.match(popup, /livePill\.tone === "live"/);
  // The helper — not the popup — owns the rule, so a later edit cannot
  // silently re-hardcode it in the component: the popup must never
  // construct a live-state pill label itself. (The one object it does
  // build is the transient "Checking…" placeholder shown before the
  // first status fetch lands — a loading state, not a live-state claim.)
  assert.doesNotMatch(popup, /\{\s*label:\s*"(Live|Not linked|Agent stopped|Offline)"\s*,/);
});

// --- (2) /whatsapp two tabs: Inbox + Settings -------------------------------
test('whatsapp page: inbox tab unchanged, settings tab hosts the panel', () => {
  const page = readSrc('resources/js/pages/WhatsApp.jsx');
  // The page hosts the panel through WhatsAppSettingsTab — it never
  // imports or renders WhatsAppSetting directly (no second copy).
  assert.doesNotMatch(page, /import WhatsAppSetting from/, 'panel must come via the tab host');
  assert.doesNotMatch(page, /<WhatsAppSetting[\s/>]/, 'panel must not render directly here');
  assert.match(page, /<WhatsAppSettingsTab onNavigateTab={selectTab} \/>/);
  assert.match(page, /<WaTabBar/);
  assert.doesNotMatch(page, /waForm|WHATSAPP_FORM_FIELDS/, 'no connection settings form state in the page');
  // The inbox itself is unchanged: shared component, ?phone= deep-link.
  // (2026-12-09: the render also passes historySync from the page's
  // /status poll so the inbox can show the link-time sync banner — the
  // component and the deep-link are the same.)
  assert.match(page, /<WhatsAppInbox[\s\S]*?initialPhone=\{requestedPhone\}[\s\S]*?historySync=\{agentStatus\?\.history_sync \?\? null\}[\s\S]*?\/>/);
  assert.match(page, /searchParams\.get\("phone"\)/);
  // The header keeps a read-only status pill; linking points at the
  // Settings tab now, not away to the Settings page.
  assert.match(page, /Connection settings/);
  assert.match(page, /selectTab\("settings"\)/);
  assert.doesNotMatch(page, /navigate\("\/settings#whatsapp"\)/);
});

// --- (3) Connection panel is back in Settings --------------------------------
test('Settings has no WhatsApp connection panel; PDF sharing under Printing', () => {
  const sharing = readSrc('resources/js/components/settings/DocumentSharingSetting.jsx');
  // Connection panel only when explicitly opted in (Setup Wizard).
  assert.match(sharing, /showWhatsAppConnection = false/);
  assert.match(sharing, /showWhatsAppConnection && subTab === "whatsapp"/);
  assert.match(sharing, /filter\(\(item\) => showWhatsAppConnection \|\| item\.id !== "whatsapp"\)/);
  const setting = readSrc('resources/js/pages/Setting.jsx');
  assert.doesNotMatch(setting, /WhatsApp & Sharing/);
  assert.match(setting, /label: "Printing & PDF Sharing"/);
  assert.match(setting, /hash === "whatsapp"[\s\S]*?redirect: "\/whatsapp\?tab=settings"/);
  const wizard = readSrc('resources/js/pages/SetupWizard.jsx');
  assert.match(wizard, /showWhatsAppConnection/);
});

// --- (3b) Settings must not clobber whatsapp_* connection fields --------
test('Settings form does not post whatsapp connection fields (no clobber)', () => {
  const setting = readSrc('resources/js/components/settings/settingsForm.js');
  assert.doesNotMatch(setting, /appendField\(fd, fields, "whatsapp_enabled"/);
  assert.doesNotMatch(setting, /appendField\(fd, fields, "whatsapp_provider"/);
  assert.doesNotMatch(setting, /appendField\(fd, fields,\s*"whatsapp_media_retention_days"/);
  // Message templates (PDF sharing) still save from Sale Settings.
  assert.match(setting, /appendField\(fd, fields, "whatsapp_message_en"/);
});

// --- (1b/2b) Server data path + auto-start rule, pinned at the source -------
// (Behaviour is proven by server/tests/whatsapp-live-pill.test.mjs and
// server/tests/whatsapp-autostart.test.mjs; these pins fail loudly if a
// later edit drops the wiring.)
test('server status reports linked, and Start/Stop persist the enabled flag', () => {
  const agent = readSrc('server/src/services/whatsappAgent.js');
  assert.match(agent, /linked: hasLinkedSession\(\)/);
  assert.match(agent, /linked: data\.status === 'connected' \|\| hasLinkedSession\(\)/);
  assert.match(agent, /registered === true/);
  assert.match(agent, /if \(result\?\.ok\) await setWhatsappEnabled\(true\)/);
  assert.match(agent, /async function setWhatsappEnabled/);
  assert.match(agent, /UPDATE settings SET whatsapp_enabled/);
  const routes = readSrc('server/src/routes/settings.js');
  assert.match(routes, /await whatsappAgent\.setWhatsappEnabled\(false\)/);
  // The supervisor's boot pass is the auto-start: first pass runs at
  // startSupervisor time and spawns when enabled.
  assert.match(agent, /ensureAgent\(\)\.catch/);
});
