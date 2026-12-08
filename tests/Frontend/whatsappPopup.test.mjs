// WhatsApp popup restructure — presentation helpers + wiring contracts.
//
// Two kinds of tests live here, because this repo's harness is plain
// node:test with no DOM and no React mount:
//   (a) REAL unit tests for the pure presentation helpers in
//       resources/js/utils/whatsappFresh.js (timestamps, delivery states).
//   (b) SOURCE-CONTRACT tests that read the component/hook source and pin
//       the wiring the restructure promises: 10s poll, exactly one polling
//       loop per owner, notification clicks opening the popup (never
//       navigating), the sidebar entry back, and ONE shared inbox component
//       used by both the page and the popup. These fail loudly if a later
//       edit re-introduces a second poll or re-points a notification click
//       at the page — but they cannot click a real button: popup open/close
//       on click, badge clearing on popup open, and the live latency are
//       proven in the packaged-app verification instead (see
//       ~/workspace/karobar-whatsapp-crm/popup-restructure/NOTES.md), not
//       here, because there is no DOM/React harness in this repo to mount
//       the Topbar.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  formatMessageTime,
  formatListTime,
  messageStatusLabel,
} from '../../resources/js/utils/whatsappFresh.js';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const count = (src, re) => (src.match(re) || []).length;

// --- (a) Timestamps -------------------------------------------------------
// message_timestamp is unix SECONDS. Same-day shows just the clock time,
// yesterday shows "Yesterday <time>", older shows a short date + time.
// Expected strings are computed from the same Date objects so the test is
// timezone-independent.
const NOW = new Date(2026, 11, 8, 14, 30, 0).getTime(); // 8 Dec 2026, 14:30 local
const secs = (d) => Math.floor(d.getTime() / 1000);
const clockOf = (d) =>
  d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const dateOf = (d) =>
  d.toLocaleDateString([], { day: '2-digit', month: 'short' });

test('same-day message shows just the clock time', () => {
  const d = new Date(2026, 11, 8, 9, 5, 0);
  assert.equal(formatMessageTime(secs(d), NOW), clockOf(d));
  assert.equal(formatListTime(secs(d), NOW), clockOf(d));
});

test('yesterday shows "Yesterday <time>"', () => {
  const d = new Date(2026, 11, 7, 18, 45, 0);
  assert.equal(formatMessageTime(secs(d), NOW), `Yesterday ${clockOf(d)}`);
});

test('older messages show a short date + time', () => {
  const d = new Date(2026, 11, 3, 11, 20, 0);
  assert.equal(formatMessageTime(secs(d), NOW), `${dateOf(d)}, ${clockOf(d)}`);
});

test('invalid timestamps render empty, never throw', () => {
  assert.equal(formatMessageTime(0, NOW), '');
  assert.equal(formatMessageTime(null, NOW), '');
  assert.equal(formatMessageTime('not-a-time', NOW), '');
  assert.equal(formatMessageTime(-5, NOW), '');
});

// --- (a) Delivery states --------------------------------------------------

test('outbound delivery states label distinctly, read stands out', () => {
  assert.deepEqual(messageStatusLabel('read'), { label: '✓✓ Read', tone: 'read' });
  assert.deepEqual(messageStatusLabel('delivered'), { label: '✓✓ Delivered', tone: 'delivered' });
  assert.deepEqual(messageStatusLabel('sent'), { label: '✓ Sent', tone: 'sent' });
  assert.deepEqual(messageStatusLabel('failed'), { label: '✕ Failed', tone: 'failed' });
  // Inbound rows carry "received" and unknown values show no state.
  assert.deepEqual(messageStatusLabel('received'), { label: '', tone: '' });
  assert.deepEqual(messageStatusLabel(undefined), { label: '', tone: '' });
});

// --- (b) Latency: the Topbar poll is 10s -----------------------------------

test('Topbar unread poll is 10s (WHATSAPP_POLL_MS = 10000)', () => {
  const src = readSrc('resources/js/hooks/useWhatsAppUnread.js');
  assert.match(src, /WHATSAPP_POLL_MS\s*=\s*10000/);
  assert.match(src, /setInterval\(run,\s*POLL_MS\)/);
  assert.doesNotMatch(src, /60000/);
});

// --- (b) No duplicate polling loops ---------------------------------------

test('one polling loop per owner, no second WhatsApp poll anywhere', () => {
  const hook = readSrc('resources/js/hooks/useWhatsAppUnread.js');
  assert.equal(count(hook, /setInterval\(/g), 1, 'hook: exactly one interval');
  assert.match(hook, /clearInterval\(timer\)/);
  assert.match(hook, /removeEventListener\("whatsapp-unread-changed"/);

  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.equal(count(inbox, /setInterval\(/g), 1, 'inbox: exactly one interval (10s)');
  assert.match(inbox, /setInterval\(\(\) => \{[\s\S]*?\}, 10000\)/);
  assert.match(inbox, /clearInterval\(timer\)/);

  // The sidebar must not poll at all (the Topbar owns the one poll).
  const sidebar = readSrc('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.equal(count(sidebar, /setInterval\(/g), 0, 'sidebar: no polling loop');

  // The Topbar keeps only its pre-existing 30s low-stock/demands/expiry
  // poll; the WhatsApp poll lives in the hook, called exactly once.
  const topbar = readSrc('resources/js/components/Topbar.jsx');
  assert.equal(count(topbar, /setInterval\(/g), 1, 'topbar: only the pre-existing notifications poll');
  assert.equal(count(topbar, /useWhatsAppUnread\(\{/g), 1, 'hook called once');
});

// --- (b) Missed-message fix preserved in the shared inbox ------------------

test('shared inbox keeps the id-cursor detection (after_id, watermark, caps)', () => {
  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(inbox, /after_id:\s*watermarkRef\.current/);
  assert.match(inbox, /per_page:\s*Math\.min\(growth,\s*MAX_FRESH_MESSAGES\)/);
  assert.match(inbox, /MAX_FRESH_MESSAGES/);
  // Stable per-message toast id: page + popup mounted together can never
  // double-toast the same arrival.
  assert.match(inbox, /id:\s*`wa-inbox-\$\{m\.id\}`/);
});

// --- (b) Notification clicks open the POPUP, not the page ------------------

test('toast + desktop notification clicks open the popup with the phone', () => {
  const topbar = readSrc('resources/js/components/Topbar.jsx');
  // Toast primary action opens the popup on that conversation.
  assert.match(topbar, /onPrimary:\s*\(\) => openWhatsAppPopup\(msg\.phone\)/);
  // Desktop notification click focuses the window, then opens the popup.
  assert.match(topbar, /window\.focus\(\)/);
  assert.match(topbar, /openWhatsAppPopup\(phone\)/);
  // Summary (overflow) opens the popup with no specific conversation.
  assert.match(topbar, /onPrimary:\s*\(\) => openWhatsAppPopup\(null\)/);
  // Nothing in the WhatsApp notification path navigates to the page.
  assert.doesNotMatch(topbar, /navigate\(whatsappDeepLink/);
  assert.doesNotMatch(topbar, /onPrimary:\s*\(\) => navigate\("\/whatsapp"\)/);
  // The popup is rendered, anchored to the Topbar button, and the icon
  // toggles it (aria-expanded, dialog).
  assert.match(topbar, /<WhatsAppPopup/);
  assert.match(topbar, /anchorRef=\{whatsappBtnRef\}/);
  assert.match(topbar, /aria-haspopup="dialog"/);
  // While the popup is open the Topbar stays silent (the popup's own
  // inbox toasts instead) — otherwise every arrival would notify twice.
  assert.match(topbar, /if \(whatsappPopupOpen\) return;/);
});

// --- (b) Popup shares the inbox with the page -------------------------------

test('popup renders the shared inbox in compact mode; page uses the same component', () => {
  const popup = readSrc('resources/js/components/WhatsAppPopup.jsx');
  assert.match(popup, /<WhatsAppInbox/);
  assert.match(popup, /\bcompact\b/);
  assert.match(popup, /initialPhone=\{initialPhone\}/);
  // Close paths: Escape, click-outside, X / toggle (onClose).
  assert.match(popup, /e\.key === "Escape"/);
  assert.match(popup, /addEventListener\("mousedown", onDown\)/);
  assert.match(popup, /onClick=\{onClose\}/);
  // "Open full page" leaves the popup for /whatsapp.
  assert.match(popup, /Open full page/);
  // Narrow viewports: the card is clamped inside the viewport instead of
  // sliding off the left edge when the icon sits mid-row (proven live at
  // 480px wide: the unclamped card sat 129px off-screen), and the resize
  // handler re-measures 150ms later so a transient innerWidth mid-change
  // cannot leave it 7px off either. Belt and braces: the render itself
  // clamps the right offset against a ResizeObserver-tracked viewport
  // width, so containment never depends on measurement timing at all.
  assert.match(popup, /if \(vw - right - width < 8\) right = Math\.max\(8, vw - width - 8\);/);
  assert.match(popup, /setTimeout\(measure, 150\)/);
  assert.match(popup, /right: Math\.max\(8, Math\.min\(pos\.right, vw - pos\.width - 8\)\)/);
  assert.match(popup, /new ResizeObserver\(update\)/);
  // Sizing uses the usable width (clientWidth, scrollbar excluded), not
  // innerWidth — innerWidth's extra 15px is what left the card 7px
  // off-screen at 480px wide even with the clamp in place.
  assert.match(popup, /document\.documentElement\.clientWidth/);

  const page = readSrc('resources/js/pages/WhatsApp.jsx');
  assert.match(page, /import WhatsAppInbox from "@\/components\/WhatsAppInbox\.jsx"/);
  assert.match(page, /<WhatsAppInbox initialPhone=\{requestedPhone\} \/>/);
  // The inbox logic moved out of the page: no duplicated fetch/poll here.
  assert.doesNotMatch(page, /after_id/);
  assert.doesNotMatch(page, /setInterval\(/);
});

// --- (b) Sidebar entry returns, opening the full page -----------------------

test('sidebar WhatsApp Inbox entry is back and opens the full page', () => {
  const sidebar = readSrc('resources/js/components/sidebar-templates/ClassicSidebar.jsx');
  assert.match(sidebar, /name:\s*"WhatsApp Inbox"/);
  assert.match(sidebar, /path:\s*"\/whatsapp"/);
  assert.match(sidebar, /perm:\s*"whatsapp\.view"/);
});

// --- (b) ?phone= deep-link still works on the full page ----------------------

test('full page keeps the ?phone= deep-link (digits only)', () => {
  const page = readSrc('resources/js/pages/WhatsApp.jsx');
  assert.match(page, /searchParams\.get\("phone"\)/);
  assert.match(page, /\.replace\(\/\\D\/g, ""\)/);
  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // The inbox selects the requested phone when it matches a real
  // conversation, and re-selects if a new phone arrives while open.
  assert.match(inbox, /convs\.find\(\(c\) => c\.phone === requestedPhone\)/);
});

// --- (b) Opening the popup marks seen (badge clears) ------------------------

test('opening the popup marks seen: inbox markSeen writes the seen total + event', () => {
  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(inbox, /localStorage\.setItem\(WHATSAPP_SEEN_TOTAL_KEY, String\(total\)\)/);
  assert.match(inbox, /dispatchEvent\(\s*new CustomEvent\("whatsapp-unread-changed"/);
  // The popup mounts the inbox on open, so markSeen runs on popup open.
  const popup = readSrc('resources/js/components/WhatsAppPopup.jsx');
  assert.match(popup, /if \(!open\) return null;/);
});
