// WhatsApp product-inquiry automation (Phase 2.1 Phase A) — UI controls.
//
// Worker D: settings toggle + per-conversation pause + bubble labels.
// Two kinds of checks live here, because this repo's harness is plain
// node:test with no DOM and no React mount:
//   (a) SOURCE-CONTRACT tests that read the component source and pin the
//       wiring the brief promises: the global toggle riding the existing
//       settings save flow with a visible default-OFF state, the pause
//       endpoint called with the right phone + paused value, the paused
//       banner, the "Automated" bubble label, the uncertain-delivery
//       hint, and the existing 10s poll unchanged (no new polling loop).
//       These fail loudly if a later edit drops a control or adds a
//       second poll — but they cannot click a real button: toggling,
//       pausing and the labels on a live thread are proven in the
//       packaged-app verification instead (see
//       ~/workspace/karobar-whatsapp-crm/whatsapp-automation/NOTES-ui.md),
//       not here, because there is no DOM/React harness in this repo to
//       mount the Settings page or the inbox.
//   (b) HONEST SCOPE NOTE: at the time this file was written the backend
//       contract was only half landed (Worker C, in parallel): the DDL
//       (migrations/2026-12-09-whatsapp-automation.sql) and the settings
//       allow-list entry for whatsapp_automation_enabled HAD landed, and
//       the key's round-trip was verified LIVE against the real server on
//       a scratch SQLite DB (default 0 -> POST true -> GET 1 -> POST
//       false -> GET 0; see NOTES-ui.md) — but GET
//       /api/whatsapp/automation/state and POST
//       /api/whatsapp/conversations/:phone/automation-pause both 404'd,
//       and the conversations/messages selects do not yet expose
//       automation_paused / automated / automation_uncertain, so the
//       pause button, banner and bubble labels are contract-only until
//       Worker C exposes them. The UI reads every flag defensively
//       (Number(flag || 0)), so rows without the flags render exactly as
//       before. Do NOT add a live-API assertion here until those
//       endpoints are on the branch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const count = (src, re) => (src.match(re) || []).length;

// --- (a) Global toggle: present, default OFF, rides the settings flow ---

test('settings: automation toggle exists and reflects the backend value', () => {
  const src = readSrc('resources/js/components/settings/WhatsAppSetting.jsx');
  // The key is the contract key; the control is a checkbox in the same
  // style as the existing whatsapp_enabled / auto-fallback toggles.
  assert.match(src, /whatsapp_automation_enabled/);
  assert.match(src, /type="checkbox"/);
  assert.match(src, /checked=\{Boolean\(form\.whatsapp_automation_enabled\)\}/);
  // Saved through the existing settings save flow — the same
  // handleFieldChange every other whatsapp_* field uses, so the parent
  // Settings page's POST /api/settings carries it. No bespoke save call.
  assert.match(
    src,
    /onChange=\{\(e\) => handleFieldChange\("whatsapp_automation_enabled", e\.target\.checked\)\}/
  );
  assert.doesNotMatch(src, /\/api\/settings\/whatsapp-automation/);
  assert.doesNotMatch(src, /\/api\/whatsapp\/automation\/state/);
  // Plain label, no marketing copy.
  assert.match(src, /Automatic product replies/);
});

test('settings: default state visibly communicates automation is OFF', () => {
  const src = readSrc('resources/js/components/settings/WhatsAppSetting.jsx');
  // Boolean(undefined) is false, so a form that predates the key (or a
  // fresh install, default 0) renders the checkbox unchecked AND the OFF
  // text — the control never claims automation is active when the flag
  // is off or absent.
  assert.match(src, /OFF — customers receive manual replies only/);
  assert.match(src, /No automatic WhatsApp reply is sent/);
  assert.match(src, /Automatic replies OFF/);
  // The ON state is shown only in the enabled branch of the same
  // conditional — it cannot render while the flag is off.
  assert.match(
    src,
    /\{Boolean\(form\.whatsapp_automation_enabled\)\s*\?\s*"ON — product questions/
  );
  assert.match(src, /Automatic replies ON/);
});

test('settings: automation section adds no polling loop of its own', () => {
  const src = readSrc('resources/js/components/settings/WhatsAppSetting.jsx');
  // The file's pre-existing intervals are the local-agent status poll
  // (3s while linking) and its start-retry timer; the automation section
  // must not add another one.
  assert.equal(count(src, /setInterval\(/g), 1, 'settings: still exactly one interval (agent status)');
  assert.match(src, /}, 3000\)/);
});

// --- (a) Per-conversation pause: endpoint, state update, banner ----------

test('inbox: pause/resume button calls the contract endpoint with phone + paused', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // Button lives in the thread header, next to the message count, and is
  // gated on the same whatsapp.manage permission as replying.
  assert.match(src, /data-testid="whatsapp-automation-pause-toggle"/);
  assert.match(src, /onClick=\{handleToggleAutomationPause\}/);
  assert.match(src, /\{canReply && \(/);
  // The POST carries the selected conversation's digits and the flipped
  // paused value — never a hardcoded phone.
  assert.match(
    src,
    /axios\.post\(\s*`\/api\/whatsapp\/conversations\/\$\{encodeURIComponent\(selectedPhone\)\}\/automation-pause`,\s*\{\s*paused: nextPaused\s*\}/
  );
  // The next value is the flip of the current row's flag, read from the
  // conversations list (not from a stale prop).
  assert.match(src, /const nextPaused = !isAutomationPaused\(current\)/);
  assert.match(
    src,
    /const current = conversations\.find\(\(c\) => c\.phone === selectedPhone\)/
  );
  // In-flight guard: no double-fire while the POST is outstanding.
  assert.match(src, /if \(!selectedPhone \|\| automationPausing\) return;/);
  assert.match(src, /disabled=\{automationPausing\}/);
});

test('inbox: pause state updates locally from the response, server value wins', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // The response's automation_paused is applied to that conversation's
  // row (1/0, matching the conversations API shape); the optimistic
  // value is only the fallback when the server says nothing.
  assert.match(src, /data\?\.automation_paused \?\? nextPaused/);
  assert.match(
    src,
    /c\.phone === selectedPhone\s*\?\s*\{\s*\.\.\.c, automation_paused: paused \? 1 : 0 \}/
  );
  // Staff get a plain confirmation either way; a failed call toasts an
  // error and leaves the UI as it was (no local state change on error).
  assert.match(src, /Automation paused — staff replies only for this chat\./);
  assert.match(src, /Automation resumed for this chat\./);
  assert.match(src, /Could not change the automation pause\./);
  // Missing flag on old rows reads as not paused — no crash, no banner.
  assert.match(
    src,
    /\(conv\) => Number\(conv\?\.automation_paused \|\| 0\) === 1/
  );
});

test('inbox: paused banner shows in the thread when automation_paused=1', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /data-testid="whatsapp-automation-paused-banner"/);
  assert.match(
    src,
    /\{isAutomationPaused\(selectedConv\) && \(/
  );
  assert.match(src, /Automation paused — staff replies only/);
  // Button label flips with the same flag, so the control always says
  // what it will do next.
  assert.match(src, /Resume automation/);
  assert.match(src, /Pause automation/);
});

// --- (a) Bubble labels: Automated + uncertain delivery --------------------

test('inbox: automated outbound messages show an "Automated" label', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // Gated on outbound AND the automated flag from GET
  // /api/whatsapp/messages — inbound rows never carry the label, and a
  // row without the flag (pre-backend) shows nothing.
  assert.match(
    src,
    /\{!inbound && Number\(m\.automated \|\| 0\) === 1 && \(/
  );
  assert.match(src, /Automated/);
});

test('inbox: uncertain automated replies show a "Delivery uncertain" hint', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // Gated on the automation_uncertain flag from GET
  // /api/whatsapp/messages; rendered inside the bubble so it cannot be
  // missed when reading the thread.
  assert.match(
    src,
    /\{Number\(m\.automation_uncertain \|\| 0\) === 1 && \(/
  );
  assert.match(src, /Delivery uncertain — please check/);
});

// --- (a) No new polling loops, no redesign --------------------------------

test('inbox: the 10s poll is unchanged — exactly one interval, no new loop', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.equal(count(src, /setInterval\(/g), 1, 'inbox: exactly one interval (10s)');
  assert.match(src, /setInterval\(\(\) => \{[\s\S]*?\}, 10000\)/);
  assert.match(src, /clearInterval\(timer\)/);
  // The pause toggle is event-driven (a click POSTs, then local state
  // updates); it must never start its own poll or refresh timer.
  assert.doesNotMatch(src, /setInterval\(.*automation/i);
  assert.doesNotMatch(src, /setTimeout\(.*automation/i);
  // The conversations/messages fetches are untouched.
  assert.match(src, /axios\.get\("\/api\/whatsapp\/conversations"\)/);
  assert.match(
    src,
    /axios\.get\("\/api\/whatsapp\/messages", \{\s*params: \{ phone, per_page: 50 \}/
  );
});

test('page: WhatsApp.jsx needed no automation change and is untouched', () => {
  const src = readSrc('resources/js/pages/WhatsApp.jsx');
  // The automation state surfaces entirely inside the shared inbox
  // component (settings toggle + thread header/banner/labels), so the
  // page — which only owns the agent-status pill and passes historySync
  // down — needed nothing. If a later change adds automation UI here,
  // this test names the drift.
  assert.doesNotMatch(src, /automation/);
  assert.equal((src.match(/setInterval\(/g) || []).length, 1, 'page: still exactly one interval (status)');
  assert.match(src, /setInterval\(fetchAgentStatus, 10000\)/);
});

// --- Final safety (R12): list-level failed / uncertain flags --------------
// The thread already showed both states per bubble ("✕ Failed" red bold
// + error, "Delivery uncertain — please check" amber), but the
// conversation LIST showed nothing — a failed/uncertain latest outbound
// looked identical to a sent one until the thread was opened. These pin
// the list equivalent: a flag on the list row, driven by last_status
// (already returned) + last_automation_uncertain (GET /conversations).

test('inbox list: failed latest outbound shows a red "✕ Failed" flag', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // Gated on the LAST message being an outbound with status failed —
  // not on every row, and never on inbound rows (status "received").
  assert.match(
    src,
    /\{c\.last_direction === "outbound" &&\s*c\.last_status === "failed" &&\s*\(/
  );
  assert.match(src, /✕ Failed/);
});

test('inbox list: delivery-uncertain latest outbound shows "Delivery uncertain", not "Failed"', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // The uncertain branch is chosen by the conversations endpoint flag;
  // a row without the flag (pre-backend) falls back to "✕ Failed".
  assert.match(src, /Number\(c\.last_automation_uncertain \|\| 0\) === 1/);
  assert.match(src, /Delivery uncertain/);
});

test('conversations API: exposes last_automation_uncertain for the list flag', () => {
  const src = readSrc('server/src/routes/whatsapp.js');
  assert.match(src, /last_automation_uncertain/);
  // Derived from the audit log: the latest message is uncertain when a
  // log row claims it as its send with decision 'uncertain'.
  assert.match(
    src,
    /l\.outgoing_message_id = m\.id AND l\.decision = 'uncertain'/
  );
  // Pre-Phase-A DBs (no log table / no automation_paused column) fall
  // back instead of 500ing the inbox: the flag is 0 there.
  assert.match(src, /last_automation_uncertain: 0/);
});
