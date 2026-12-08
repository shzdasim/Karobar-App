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
// WhatsApp messages inside one 60s poll window is far beyond any real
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

// Unread badge: total inbound minus the inbox's seen total, never negative
// (a retention sweep can drop the total below the seen watermark).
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
