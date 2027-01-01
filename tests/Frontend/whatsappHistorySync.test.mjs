// WhatsApp history sync (2026-12-09) — wiring contracts (node:test).
//
// This repo's harness is plain node:test with no DOM and no React mount,
// so these are SOURCE-CONTRACT tests (same pattern as
// tests/Frontend/whatsappPopup.test.mjs): they read the component/hook
// source and pin the wiring the sync promises — source=live on every
// fresh-message fetch (history can never toast), the read endpoint on
// thread open, the per-row "New" pill driven by unread_count, and the
// sync banner fed by the page/popup's existing /status poll (no second
// polling loop anywhere). The live behaviour — 0 toasts while a sync
// lands, badge rising, banner showing — is proven in the packaged-app
// verification instead (see
// ~/workspace/karobar-whatsapp-crm/history-sync/NOTES.md), because there
// is no DOM/React harness here to mount the inbox.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const count = (src, re) => (src.match(re) || []).length;

const inbox = readSrc('resources/js/components/WhatsAppInbox.jsx');
const hook = readSrc('resources/js/hooks/useWhatsAppUnread.js');
const popup = readSrc('resources/js/components/WhatsAppPopup.jsx');
const page = readSrc('resources/js/pages/WhatsApp.jsx');

// --- No false notifications: every fresh-message fetch is source=live -----
test('inbox: seed + growth fresh-message fetches pass source=live', () => {
  // Two /api/whatsapp/messages fetches in the fresh-detection path (seed
  // + growth) — both must carry source: "live" so synced rows
  // (source='history') can never toast.
  const fetches = inbox.match(/axios\.get\("\/api\/whatsapp\/messages", \{[\s\S]*?params: \{[\s\S]*?\}\)/g) || [];
  const fresh = fetches.filter((f) => /direction: "inbound"/.test(f));
  assert.equal(fresh.length, 2, `expected 2 fresh-detection fetches (seed + growth), found ${fresh.length}`);
  for (const f of fresh) {
    assert.ok(/source: "live"/.test(f), `fresh-message fetch must pass source=live:\n${f}`);
  }
  // The thread fetch (?phone=) is NOT a fresh-detection fetch — it must
  // show history rows, so it must NOT filter by source.
  const thread = fetches.filter((f) => /params: \{ phone, per_page: Math\.min\(limit, 500\) \}/.test(f));
  assert.equal(thread.length, 1, 'exactly one thread fetch (?phone=)');
  assert.ok(!/source/.test(thread[0]), 'thread fetch must NOT filter by source (history rows show in threads)');
});

test('Topbar hook: baseline seed + growth fetches pass source=live; badge is server truth', () => {
  // Badge (2026-12-12): GET /unread (SUM of per-chat unread_count) —
  // never inbound-total minus seen-total (the stuck-99+ bug). The
  // per_page:1 total query remains ONLY for toast growth detection and
  // stays unfiltered by source.
  assert.ok(/axios\.get\("\/api\/whatsapp\/unread"\)/.test(hook), 'badge must read GET /unread');
  assert.ok(/unreadCount = unreadTotalFromResponse\(unreadRes\.data\)/.test(hook), 'badge value comes from /unread');
  const totalFetch = hook.match(/params: \{ direction: "inbound", per_page: 1 \}/);
  assert.ok(totalFetch, 'toast growth total query must stay unfiltered (counts all inbound)');
  // The seed-rows fetch and the growth fetch both pass source=live.
  const seedFetch = hook.match(/params: \{ direction: "inbound", source: "live", per_page: MAX_FRESH_MESSAGES \}/);
  assert.ok(seedFetch, 'baseline seed fetch must pass source=live');
  const growthFetch = hook.match(/direction: "inbound",[\s\S]*?source: "live",[\s\S]*?after_id: watermarkRef\.current/);
  assert.ok(growthFetch, 'growth fetch must pass source=live with the id cursor');
});

// --- Per-chat unread: pill + read on open -----------------------------------
test('inbox: iOS unread badge comes from unread_count (one badge, never two)', () => {
  assert.ok(
    /Number\(c\.unread_count \|\| 0\) > 0/.test(inbox),
    'isConversationNew must treat unread_count > 0 as new',
  );
  assert.ok(
    /const isConversationNew = useCallback/.test(inbox),
    'a single isConversationNew helper drives filter + row',
  );
  // Both render sites use the helper — no second inline "New" rule.
  assert.equal(count(inbox, /isConversationNew\(c\)/g), 2, 'unread filter + list row use isConversationNew');
  assert.equal(count(inbox, /whatsapp-unread-badge/g), 1, 'exactly one iOS unread count badge in the list row');
});

test('inbox: opening a thread POSTs /conversations/:phone/read and clears unread locally', () => {
  assert.ok(
    /axios\s*\.post\(\s*`\/api\/whatsapp\/conversations\/\$\{encodeURIComponent\(selectedPhone\)\}\/read`/.test(inbox),
    'thread open must POST the read endpoint for the selected phone',
  );
  assert.ok(
    /\{ \.\.\.c, unread_count: 0 \}/.test(inbox),
    'thread open must optimistically clear unread_count in local state',
  );
});

// --- Sync progress UI: banner from the existing /status poll ----------------
test('inbox: sync banner renders from the historySync prop (syncing / paused / done)', () => {
  assert.ok(/historySync = null/.test(inbox), 'historySync is an optional prop (null default)');
  assert.ok(/historySync\?\.state === "syncing"/.test(inbox), 'syncing banner');
  assert.ok(/Syncing chats…/.test(inbox), 'syncing banner text');
  assert.ok(/historySync\?\.state === "paused"/.test(inbox), 'paused banner');
  assert.ok(/historySync\?\.state === "done" && syncDoneVisible/.test(inbox), 'done banner shows briefly');
  assert.ok(/Synced \{Number\(historySync\.chats/.test(inbox), 'done banner shows counts');
  assert.ok(/setTimeout\(\(\) => setSyncDoneVisible\(false\), 10000\)/.test(inbox), 'done banner clears after 10s');
  assert.ok(/data-testid="whatsapp-sync-banner"/.test(inbox), 'banner is addressable in live verification');
});

test('popup + page: historySync comes from the existing /status poll — no second polling loop', () => {
  // Popup: its existing 10s status poll feeds the inbox prop.
  assert.ok(/historySync=\{agentStatus\?\.history_sync/.test(popup), 'popup passes its polled history_sync to the inbox');
  assert.equal(count(popup, /setInterval\(fetchStatus, 10000\)/g), 1, 'popup keeps exactly one status poll');
  // Page: its /status fetch (now on a 10s interval) feeds the same prop.
  assert.ok(/historySync=\{agentStatus\?\.history_sync/.test(page), 'page passes its polled history_sync to the inbox');
  assert.ok(/startVisibilityPoll\(fetchAgentStatus, 10000\)/.test(page), 'page re-polls status every 10s for the banner');
  // Neither surface adds another polling loop for sync state. Count
  // every poll starter (interval / visibility / leader) per owner.
  const starters = /\b(?:setInterval|startLeaderPoll|startVisibilityPoll)\(/g;
  assert.equal(count(page, starters), 1, 'page has exactly one polling loop (status)');
  assert.equal(count(popup, starters), 1, 'popup has exactly one polling loop (status)');
});

// --- Media-only history rows render a type label, never empty text ----------
test('inbox: media-only rows show their type label in list + thread', () => {
  // List snippet: [Image] / [Video] / [Voice message] / [Document] / [Sticker].
  for (const label of ['"[Image]"', '"[Video]"', '"[Voice message]"', '"[Document]"', '"[Sticker]"']) {
    assert.ok(inbox.includes(label), `list snippet must map a media type to ${label}`);
  }
  // Thread bubble: non-text type label + snippet fallback when body is null.
  assert.ok(/m\.message_type && m\.message_type !== "text"/.test(inbox), 'thread shows a type label for non-text rows');
  assert.ok(/m\.body \|\| snippetFor\(/.test(inbox), 'thread falls back to the type label when body is null');
});

// --- Server contract: the routes the frontend calls exist --------------------
test('server: read endpoint + unread_count + source filter exist in the route file', () => {
  const routes = readSrc('server/src/routes/whatsapp.js');
  assert.ok(/router\.post\('\/conversations\/:phone\/read'/.test(routes), 'POST /conversations/:phone/read');
  assert.ok(/c\.unread_count/.test(routes), 'GET /conversations returns unread_count');
  assert.ok(/req\.query\.source/.test(routes), 'GET /messages honours the source filter');
  assert.ok(/router\.post\('\/agent\/history-sync'/.test(routes), 'POST /agent/history-sync');
  assert.ok(/source VARCHAR\(16\) NOT NULL DEFAULT 'live'/.test(readSrc('server/schema.sqlite.sql')), 'source column in the sqlite schema');
  assert.ok(/unread_count INTEGER NOT NULL DEFAULT 0/.test(readSrc('server/schema.sqlite.sql')), 'unread_count column in the sqlite schema');
});
