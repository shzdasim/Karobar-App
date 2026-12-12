// WhatsApp new-message detection — pure helpers (no React, no DOM).
//
// The Topbar badge/toast hook (useWhatsAppUnread) and the inbox page
// (WhatsApp.jsx) both detect fresh inbound messages through these helpers,
// so the logic is identical in both places and unit-testable with plain
// node:test — see tests/Frontend/whatsappFresh.test.mjs.
//
// WHY an id cursor, not per-conversation last_message_id: the old detection
// read only each conversation's latest message id. Three messages from one
// contact between polls therefore produced ONE notification, and an inbound
// followed by an outbound before the poll was skipped entirely (the
// conversation's last_direction flips to "outbound"). The fix fetches fresh
// inbound rows by stable id — GET /api/whatsapp/messages
// ?direction=inbound&after_id=<highest id already processed> — and
// processes EVERY row individually.
//
// CAPS (documented, not silent): at most MAX_FRESH_MESSAGES rows are
// fetched per poll cycle (the API caps per_page at 100; 50 inbound
// WhatsApp messages inside one 10s poll window is far beyond any real
// shop flow). At most MAX_NOTIFY_PER_CYCLE of them get their own toast +
// desktop notification; the rest ride on one summary card. The unread
// badge always shows the full count, and the inbox shows every message —
// nothing is lost from the record, only individual toasts are bounded.

export const MAX_FRESH_MESSAGES = 50;
export const MAX_NOTIFY_PER_CYCLE = 10;

export function displayNameForMessage(msg) {
  if (!msg) return 'WhatsApp';
  return (msg.display_name || '').trim() || (msg.phone ? `+${msg.phone}` : 'WhatsApp');
}

// Unread badge (2026-12-12): server truth — GET /api/whatsapp/unread
// returns unread_total = SUM(per-chat unread_count), the same numbers
// the inbox pills show. The old badge subtracted a localStorage
// seen-total (summed over the LIMIT-500 conversations list) from the
// all-inbound total; any inbound row outside that list (orphan phone,
// >500 chats, null phone) stuck the badge at 99+ forever. This parses
// the /unread payload defensively: anything malformed is 0, never NaN.
export function unreadTotalFromResponse(data) {
  const n = Number(data?.unread_total);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// RETIRED for the badge (2026-12-12, see above) — kept only so older
// imports/tests do not break. Do not use for display: two different
// totals subtracted is exactly the stuck-badge bug.
export function unreadCountFor(total, seen) {
  return Math.max(0, Number(total || 0) - Number(seen || 0));
}

// Notification click target: the exact phone conversation, or the page
// itself when the phone is missing/invalid.
export function whatsappDeepLink(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits ? `/whatsapp?phone=${encodeURIComponent(digits)}` : '/whatsapp';
}

// Desktop notifications fire only when permission is already granted.
// "default" means the caller must ask first; "denied" means never fire —
// and never throw. The toast path does not depend on this at all.
export function shouldFireDesktop(permission) {
  return permission === 'granted';
}

// Given inbound rows fetched with ?after_id=<watermark> (newest first from
// the API), return the unseen ones oldest-first, plus the set of ids now
// known and the new watermark (the highest id in the batch). Rows are new
// by construction (id > watermark); `knownIds` only dedupes a repeated
// delivery of the same batch. Rows without a valid positive id are skipped.
export function selectFreshMessages(rows, knownIds) {
  const known = new Set(knownIds || []);
  const fresh = [];
  let maxId = 0;
  for (const row of rows || []) {
    const id = Number(row?.id || 0);
    if (!Number.isInteger(id) || id <= 0) continue;
    if (id > maxId) maxId = id;
    if (!known.has(id)) {
      fresh.push(row);
      known.add(id);
    }
  }
  // Oldest first, so toasts read in arrival order.
  fresh.sort((a, b) => Number(a.id) - Number(b.id));
  return { fresh, knownIds: known, maxId };
}

// Split a fresh batch into the messages that get their own toast/desktop
// notification and the overflow count covered by one summary card.
export function splitNotifyBatch(fresh, cap = MAX_NOTIFY_PER_CYCLE) {
  const list = Array.isArray(fresh) ? fresh : [];
  return {
    individual: list.slice(0, cap),
    overflow: Math.max(0, list.length - cap),
  };
}

// --- Inbox presentation helpers (pure, unit-tested) ----------------------
// message_timestamp is a unix timestamp in SECONDS (see
// server/src/routes/whatsapp.js). Bubble time: same-day messages show
// just the clock time ("14:32"), yesterday shows "Yesterday 14:32", older
// messages show a short date + time ("05 Dec, 14:32"). The conversation
// list uses the same shape so the two stay consistent.
export function formatMessageTime(ts, nowMs = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n * 1000);
  if (Number.isNaN(d.getTime())) return '';
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const startOf = (ms) => {
    const x = new Date(ms);
    x.setHours(0, 0, 0, 0);
    return x.getTime();
  };
  const dayMs = 24 * 60 * 60 * 1000;
  const diffDays = Math.round((startOf(nowMs) - startOf(d.getTime())) / dayMs);
  if (diffDays <= 0) return time;
  if (diffDays === 1) return `Yesterday ${time}`;
  return `${d.toLocaleDateString([], { day: '2-digit', month: 'short' })}, ${time}`;
}

export function formatListTime(ts, nowMs = Date.now()) {
  return formatMessageTime(ts, nowMs);
}

// Delivery state for an OUTBOUND message, as the shop sees it. Server
// statuses are sent / delivered / read / failed (inbound rows carry
// "received"). The label is what the bubble shows next to the time; the
// `tone` drives its colour (read = blue ticks, failed = red).
export function messageStatusLabel(status) {
  switch (String(status || '')) {
    case 'read':
      return { label: '✓✓ Read', tone: 'read' };
    case 'delivered':
      return { label: '✓✓ Delivered', tone: 'delivered' };
    case 'failed':
      return { label: '✕ Failed', tone: 'failed' };
    case 'sent':
      return { label: '✓ Sent', tone: 'sent' };
    default:
      return { label: '', tone: '' };
  }
}
