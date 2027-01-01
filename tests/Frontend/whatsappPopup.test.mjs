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
  // Perf Batch 5: one leader tab polls at POLL_MS (10s visible / 30s
  // hidden heartbeat), followers receive the result — cadence unchanged.
  assert.match(src, /startLeaderPoll\(fetchUnread, POLL_MS,/);
  assert.match(src, /hiddenIntervalMs: WHATSAPP_POLL_HIDDEN_MS/);
  assert.match(src, /WHATSAPP_POLL_HIDDEN_MS\s*=\s*30000/);
  assert.doesNotMatch(src, /60000/);
});

// --- (b) No duplicate polling loops ---------------------------------------

test('one polling loop per owner, no second WhatsApp poll anywhere', () => {
  // Count every poll starter per owner (raw interval, visibility
  // poll, leader poll) so a second loop in any form fails.
  const starters = /\b(?:setInterval|startLeaderPoll|startVisibilityPoll)\(/g;
  const hook = readSrc('resources/js/hooks/useWhatsAppUnread.js');
  assert.equal(count(hook, starters), 1, 'hook: exactly one polling loop');
  assert.match(hook, /poller\.stop\(\)/);
  assert.match(hook, /removeEventListener\("whatsapp-unread-changed"/);

  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.equal(count(inbox, starters), 1, 'inbox: exactly one polling loop (10s)');
  assert.match(inbox, /startVisibilityPoll\(\(\) => \{[\s\S]*?\}, 10000\)/);
  assert.match(inbox, /stopPoll\(\)/);

  // The sidebar must not poll at all (the Topbar owns the one poll).
  const sidebar = readSrc('resources/js/utils/navigation.js');
  assert.equal(count(sidebar, starters), 0, 'sidebar: no polling loop');

  // The Topbar keeps only its pre-existing 30s low-stock/demands/expiry
  // poll; the WhatsApp poll lives in the hook, called exactly once.
  const topbar = readSrc('resources/js/components/Topbar.jsx');
  assert.equal(count(topbar, starters), 1, 'topbar: only the pre-existing notifications poll');
  assert.match(topbar, /startVisibilityPoll\([\s\S]*?, 30000\)/);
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
  // Notification DROPDOWN (2026-12-08, NOT the old right-side drawer):
  // anchored below the icon, ~380px wide, no backdrop/scrim, no body
  // scroll lock, scale + translateY + fade open animation from the
  // top-right corner, re-measured on resize/scroll, narrow = pinned
  // under the bar 8px from both edges.
  assert.match(popup, /PANEL_WIDTH\s*=\s*380/);
  assert.match(popup, /rect\.bottom \+ PANEL_GAP/);
  assert.match(popup, /karobarWaDropIn/);
  assert.match(popup, /scale\(0\.96\) translateY\(-4px\)/);
  assert.match(popup, /transformOrigin:\s*"top right"/);
  assert.match(popup, /addEventListener\("resize", measure\)/);
  assert.match(popup, /addEventListener\("scroll", measure, true\)/);
  assert.match(popup, /NARROW_BREAKPOINT\s*=\s*600/);
  assert.doesNotMatch(popup, /inset-y-0 right-0/, 'the full-height drawer is gone');
  assert.doesNotMatch(popup, /backdrop-blur/, 'a dropdown has no scrim/backdrop');
  assert.doesNotMatch(popup, /karobarWaSlideIn/, 'the drawer slide-in animation is gone');
  assert.doesNotMatch(popup, /overflow:\s*"hidden"/, 'no body scroll lock');
  assert.doesNotMatch(popup, /document\.body\.style/, 'no body style manipulation');
  // Focus returns to the trigger on close (a dropdown never traps).
  assert.match(popup, /anchorRef\?\.\s*current\?\.\s*focus/);

  const page = readSrc('resources/js/pages/WhatsApp.jsx');
  assert.match(page, /import WhatsAppInbox from "@\/components\/WhatsAppInbox\.jsx"/);
  // (2026-12-09: the render also passes historySync from the page's
  // /status poll so the inbox can show the link-time sync banner.)
  assert.match(page, /<WhatsAppInbox[\s\S]*?initialPhone=\{requestedPhone\}[\s\S]*?historySync=\{agentStatus\?\.history_sync \?\? null\}[\s\S]*?\/>/);
  // The inbox logic moved out of the page: no duplicated fetch/poll here.
  assert.doesNotMatch(page, /after_id/);
  // (2026-12-09: the page re-polls /status every 10s — its own single
  // status loop, mirroring the popup's — so the sync banner moves from
  // "Syncing chats…" to "Synced …" without a manual Refresh. That is a
  // status poll, not a second inbox poll: exactly one interval, and it
  // calls fetchAgentStatus, nothing inbox-shaped.)
  assert.equal(
    (page.match(/\b(?:setInterval|startLeaderPoll|startVisibilityPoll)\(/g) || []).length,
    1,
    'page has exactly one polling loop (status)'
  );
  assert.match(page, /startVisibilityPoll\(fetchAgentStatus, 10000\)/);
});

// --- (b) Sidebar entry returns, opening the full page -----------------------

test('sidebar WhatsApp entry is back and opens the full page', () => {
  const sidebar = readSrc('resources/js/utils/navigation.js');
  assert.match(sidebar, /name:\s*"WhatsApp"/);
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

// --- (c) Profile photos in the list (2026-12-08) ---------------------------
// The inbox shows a real photo in all three avatar spots (strip, list
// rows, thread header) and falls back to initials on ANY failure — never
// a broken image. The photo URL is always the app's own authenticated
// route, never a WhatsApp CDN URL.
test('avatars render the stored photo in all three spots, with an onError initials fallback', () => {
  const avatar = readSrc('resources/js/components/WhatsAppAvatar.jsx');
  // Auth is Bearer-token only (no cookies), so a plain <img src={photoUrl}>
  // would 401 and every photo would fall back to initials (proven live).
  // The avatar fetches the bytes Bearer-authed and renders a blob URL.
  assert.match(avatar, /responseType:\s*"blob"/);
  assert.match(avatar, /URL\.createObjectURL\(blob\)/);
  assert.match(avatar, /URL\.revokeObjectURL/);
  assert.doesNotMatch(avatar, /src=\{photoUrl\}/, 'a raw photoUrl as img src can never authenticate');
  assert.match(avatar, /<img/);
  assert.match(avatar, /src=\{src\}/);
  assert.match(avatar, /onError=\{\(\) => setFailed\(true\)\}/);
  assert.match(avatar, /object-cover/);
  // A non-image body must not render as a broken image either.
  assert.match(avatar, /blob\.type\.startsWith\("image\/"\)/);
  // One fetch per photo URL per session, shared by the three spots.
  assert.match(avatar, /blobCache/);
  // No WhatsApp CDN URL is ever rendered: the only URL fetched is the
  // photoUrl prop handed in (the server's own route).
  assert.doesNotMatch(avatar, /whatsapp\.net/);
  assert.doesNotMatch(avatar, /cdn/);
  assert.doesNotMatch(avatar, /profilePictureUrl/);

  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(inbox, /import WhatsAppAvatar from "\.\/WhatsAppAvatar\.jsx"/);
  // All three spots pass the conversation's photo_url to the avatar.
  assert.equal((inbox.match(/<WhatsAppAvatar/g) || []).length, 3, 'list row + thread header + contact details');
  assert.match(inbox, /photoUrl=\{c\.photo_url \|\| null\}/);
  assert.match(inbox, /photoUrl=\{selectedConv\.photo_url \|\| null\}/);
  // The old initials-only avatar spans are gone (no hand-rolled circles).
  assert.doesNotMatch(inbox, /inline-grid h-12 w-12 place-items-center/);
  assert.doesNotMatch(inbox, /inline-grid h-11 w-11 place-items-center/);
  assert.doesNotMatch(inbox, /inline-grid h-9 w-9 place-items-center/);
  // Unread rows carry the iOS green count badge.
  assert.match(inbox, /whatsapp-unread-badge/);
});

test('inbox refreshes missing photos once per mount, debounced and silent', () => {
  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // Debounced (800ms), capped at 8 contacts, once per phone per mount.
  assert.match(inbox, /setTimeout\(async \(\) => \{/);
  assert.match(inbox, /800\)/);
  assert.match(inbox, /\.slice\(0, 8\)/);
  assert.match(inbox, /photoRefreshAttemptedRef/);
  assert.match(inbox, /photoRefreshScheduledRef/);
  // Only contacts that lack a photo are refreshed, via the server route.
  assert.match(inbox, /!c\.photo_url/);
  assert.match(inbox, /\/api\/whatsapp\/contacts\/\$\{encodeURIComponent\(c\.phone\)\}\/refresh-photo/);
  // Failures are swallowed silently (no toast, no error state) and a
  // successful refresh re-fetches the list.
  assert.match(inbox, /\} catch \{\s*\/\* silent/);
  assert.match(inbox, /if \(refreshed\) fetchConversations\(\{ silent: true \}\)/);
  // The refresh never runs on every poll — it is scheduled once per mount.
  assert.match(inbox, /if \(photoRefreshScheduledRef\.current\) return;/);
});

test('server exposes photo_url on conversations and serves photos through its own route', () => {
  const route = readSrc('server/src/routes/whatsapp.js');
  assert.match(route, /c\.profile_photo_path/);
  assert.match(route, /photo_url: c\.profile_photo_path/);
  assert.match(route, /\/api\/whatsapp\/contacts\/\$\{encodeURIComponent\(String\(c\.phone\)\)\}\/photo/);
  assert.match(route, /router\.get\('\/contacts\/:phone\/photo'/);
  assert.match(route, /router\.post\('\/contacts\/:phone\/refresh-photo'/);
  // The stored path is validated like media_path (relative, profiles dir).
  assert.ok(route.includes('media\\/profiles\\/\\d{1,32}\\.(jpg|jpeg|png|webp)$'),
    'profile_photo_path must be validated as a media/profiles/<phone>.<ext> relative path');
  // No WhatsApp CDN URL is ever stored or served.
  assert.doesNotMatch(route, /profilePictureUrl/);
  assert.doesNotMatch(route, /pps\.whatsapp|https:\/\/[^'" ]*whatsapp\.net/); // JID suffix @s.whatsapp.net is addressing, not a CDN URL
  // The sidecar is the ONLY place that calls profilePictureUrl (via the
  // shared lib — the socket lives in the sidecar process, nowhere else).
  const agent = readSrc('scripts/whatsapp-agent.mjs');
  assert.match(agent, /POST.*\/refresh-profile-photo/);
  assert.match(agent, /downloadProfilePhoto\(\{ sock, phone/);
  const lib = readSrc('scripts/whatsapp-agent-lib.mjs');
  assert.match(lib, /sock\.profilePictureUrl/);
  assert.match(lib, /export async function downloadProfilePhoto/);
});

test('profile_photo_path migration exists on both drivers and fresh schemas carry the column', () => {
  const sqliteMig = readSrc('server/migrations-sqlite/2026-12-08-whatsapp-profile-photo.sql');
  assert.match(sqliteMig, /ALTER TABLE whatsapp_contacts ADD COLUMN profile_photo_path VARCHAR\(255\) NULL/);
  const mysqlMig = readSrc('server/migrations/2026-12-08-whatsapp-profile-photo.sql');
  assert.match(mysqlMig, /ALTER TABLE whatsapp_contacts ADD COLUMN profile_photo_path VARCHAR\(255\) NULL/);
  // Fresh installs get the column from the schemas (never an edit to the
  // phase-1 migration files).
  assert.match(readSrc('server/schema.sqlite.sql'), /profile_photo_path VARCHAR\(255\) NULL/);
  assert.match(readSrc('server/schema.sql'), /profile_photo_path VARCHAR\(255\) NULL/);
  assert.doesNotMatch(readSrc('server/migrations-sqlite/2026-12-07-whatsapp-phase1.sql'), /profile_photo_path/);
  assert.doesNotMatch(readSrc('server/migrations/2026-12-07-whatsapp-phase1.sql'), /profile_photo_path/);
});

// --- (d) Compact mode is single-column at EVERY viewport width ----------
// The dropdown is 380px wide; the old `md:` escapes showed list + thread
// side by side on a wide viewport, crushing the thread to a ~40px sliver.
// In compact mode the panes must stack (list XOR thread) with a Back
// button that is visible at every width. Page mode keeps two-pane.
test('compact inbox stacks list/thread at all widths; page mode keeps two-pane', () => {
  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // No md: escape can ever show the hidden pane in compact mode.
  assert.doesNotMatch(inbox, /compact && mobileThread \? "hidden md:flex"/);
  assert.doesNotMatch(inbox, /compact && !mobileThread \? "hidden md:flex"/);
  assert.match(inbox, /compact \? \(mobileThread \? "hidden" : `flex /);
  assert.match(inbox, /compact \? \(mobileThread \? "flex" : "hidden"\)/);
  // The list is full-width in compact mode (no md:w-76 squeeze). The
  // compact branch also carries flex-1 min-h-0 (popup scroll fix,
  // 2026-12-09: the pane must fill the panel height so its list scrolls
  // internally instead of growing the page) — the full-width intent is
  // unchanged, only the literal class string moved.
  assert.match(inbox, /compact \? "w-full flex-1 min-h-0" : "w-full md:w-\[340px\] shrink-0"/);
  // The Back button is not hidden at md+ widths in compact mode (it only
  // renders in compact mode, so md:hidden would strand the user in the
  // thread with no way back).
  assert.doesNotMatch(inbox, /aria-label="Back to conversations"[\s\S]{0,200}md:hidden/);
  // Page mode (non-compact) still has the two-pane md: layout.
  assert.match(inbox, /flex-col md:flex-row/);
});

// --- (f) A notification phone must not yank the user back on every poll --
// The requested-phone effect used to re-select on every conversations
// refetch, so ~10s after tapping a different conversation the panel
// jumped back to the notification's conversation (proven live: a reply
// typed in A's thread landed in D's thread). It must apply once per
// requested phone only.
test('requested phone applies once per phone, never on every poll', () => {
  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(inbox, /appliedRequestedPhoneRef/);
  assert.match(inbox, /if \(appliedRequestedPhoneRef\.current === requestedPhone\) return;/);
  assert.match(inbox, /appliedRequestedPhoneRef\.current = requestedPhone;/);
});
// A notification panel shows all conversations first; only a tap (or a
// notification click carrying a phone) flips to the thread. The old
// compact auto-select flipped to the thread on every open, so the list
// (and its photos) was never what the user saw first.
// --- (e) The dropdown opens on the LIST, not the thread -------------------
// A notification panel shows all conversations first; only a tap (or a
// notification click carrying a phone) flips to the thread. The old
// compact auto-select flipped to the thread on every open, so the list
// (and its photos) was never what the user saw first.
test('dropdown opens on the list: auto-select does not flip to the thread', () => {
  const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(inbox, /openThread = true/);
  assert.match(inbox, /if \(compact && openThread\) setMobileThread\(true\)/);
  assert.match(inbox, /openThread: Boolean\(match\)/);
  // A notification phone still opens its thread (toast/desktop clicks).
  assert.match(inbox, /selectConversation\(match\.phone\)/);
});

// --- Chat-open scroll (Malik, 2026-12-11: share a document, open the
// chat, it goes to top) -------------------------------------------------
// The jump to the last message was armed only on selectedPhone change
// and consumed while the compact thread pane was display:none, so
// tapping the auto-selected first conversation (exactly the chat a
// just-shared document went to) opened at the top. Load-older also
// yanked to the bottom because the open-thread effect depended on
// fetchThread, whose identity changes with threadLimit. The real-input
// proof lives in karobar-test-report/e2e/repro-chat-scroll.cjs (12/12);
// these contracts pin the wiring so it cannot silently regress.
test('opening a chat arms the last-message jump on the tap itself', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /if \(openThread\) justOpenedRef\.current = true;/,
    'selectConversation must arm the jump even when the chat is already selected');
});

test('open jump is never consumed while the thread pane is hidden', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /el\.offsetParent === null \|\| el\.clientHeight === 0/,
    'scroll effect must stay armed while the pane is display:none');
  assert.match(src, /\[thread\.length, threadLoading, selectedPhone, mobileThread, scrollThreadToBottom\]/,
    'scroll effect must re-run when the pane becomes visible');
});

test('open-thread effect does not depend on fetchThread identity', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.ok(!src.includes('}, [selectedPhone, fetchThread]);'),
    'depending on fetchThread re-arms the jump on every load-older (threadLimit change)');
  assert.match(src, /fetchThreadRef\.current\(selectedPhone, 50\)/,
    'fresh chat fetches the latest 50 explicitly');
});

test('thread scroll container carries the harness testid', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  assert.match(src, /data-testid="whatsapp-thread-scroll"/);
});

test('load-older compensation waits for the prepend to render', () => {
  const src = readSrc('resources/js/components/WhatsAppInbox.jsx');
  // A rAF after awaiting the fetch raced React's render (and the 10s
  // poll superseding the fetch): delta measured 0, scrollTop stayed 0,
  // anchor pushed a page down (scenario 5, parent re-run 2026-12-11).
  // Compensation must happen in a layout effect keyed on the previous
  // first message moving below index 0.
  assert.match(src, /pendingOlderAnchorRef\.current = \{/,
    'load-older must record a pending anchor before fetching');
  assert.match(src, /useLayoutEffect\(\(\) => \{\s*\n\s*const pending = pendingOlderAnchorRef\.current;/,
    'compensation must run in a layout effect after the prepend commits');
  assert.match(src, /thread\.findIndex\(\(m\) => m\.id === pending\.prevFirstId\)/,
    'a true prepend is recognised by the old first message moving down');
  assert.ok(!/await fetchThread\(selectedPhone, next\);\s*\n\s*requestAnimationFrame/.test(src),
    'no rAF compensation straight after the awaited fetch');
});
