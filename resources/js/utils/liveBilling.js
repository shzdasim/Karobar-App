// liveBilling — pure helpers for the Live Billing page (Phase 1E).
//
// The server streams billing events (sale / return / void / cancel) over
// GET /api/live-billing/recent + WS /ws/live-billing. Every event carries a
// monotonically increasing `seq`; the client dedupes by seq because the
// same event can legitimately arrive twice (WS replay on reconnect AND
// the HTTP backfill that runs alongside it). Amounts arrive positive —
// the sign shown to the owner is derived from the event type here, in
// one place, so the page and the tests agree.
//
// Pure functions, no DOM: unit-tested in tests/Frontend/liveBilling.test.mjs.

export const MAX_EVENTS = 300;

export const EVENT_TYPE_LABELS = {
  sale_created: "Sale",
  sale_return_created: "Return",
  sale_void: "Void",
  sale_cancelled: "Cancelled",
  sale_return_cancelled: "Return cancelled",
};

// Money-out / money-reversed types display negative (red). A cancelled
// RETURN is the opposite: the return is undone, so the money is back —
// it displays positive. Everything else (sale_created, unknown types)
// is positive.
const NEGATIVE_TYPES = new Set([
  "sale_return_created",
  "sale_void",
  "sale_cancelled",
]);

export function isNegativeType(type) {
  return NEGATIVE_TYPES.has(type);
}

export function typeLabel(type) {
  return EVENT_TYPE_LABELS[type] || "Billing";
}

// Signed amount for display. Server amount is always positive; the sign
// comes from the type alone (never trust a sign in the payload).
export function signedAmount(event) {
  const amount = Math.abs(Number(event?.amount) || 0);
  return isNegativeType(event?.type) ? -amount : amount;
}

// Filter groups for the type selector: all | sales | returns | voids.
// "voids" is the owner's "something was undone" bucket: voids plus both
// cancel flavours.
export function matchesTypeFilter(event, typeFilter) {
  switch (typeFilter) {
    case "sales":
      return event?.type === "sale_created";
    case "returns":
      return event?.type === "sale_return_created";
    case "voids":
      return (
        event?.type === "sale_void" ||
        event?.type === "sale_cancelled" ||
        event?.type === "sale_return_cancelled"
      );
    case "all":
    default:
      return true;
  }
}

function validSeq(event) {
  const seq = Number(event?.seq);
  return Number.isFinite(seq) ? seq : null;
}

// Merge incoming events into the current newest-first list.
// - dedupes by seq (against the current list AND within the batch),
// - drops malformed events with no numeric seq,
// - result sorted newest-first (seq descending), capped at `cap`,
// - `added` is the genuinely-new events, oldest-first, so the caller
//   can flash/beep/count exactly what just arrived.
export function mergeEvents(existing, incoming, cap = MAX_EVENTS) {
  const current = Array.isArray(existing) ? existing : [];
  const batch = Array.isArray(incoming) ? incoming : [];
  const seen = new Set();
  for (const event of current) {
    const seq = validSeq(event);
    if (seq !== null) seen.add(seq);
  }
  const added = [];
  for (const event of batch) {
    const seq = validSeq(event);
    if (seq === null || seen.has(seq)) continue;
    seen.add(seq);
    added.push(event);
  }
  added.sort((a, b) => Number(a.seq) - Number(b.seq));
  const merged = [...current, ...added]
    .sort((a, b) => Number(b.seq) - Number(a.seq))
    .slice(0, Math.max(0, cap));
  return { merged, added };
}

// Terminal filter keys. Registered terminals key by id; unattributed
// events (terminal_id null — standalone PC, legacy, Booker) key by
// source so "Booker only" stays filterable. The totals endpoint folds
// all unattributed billing into ONE null bucket, keyed "none" here,
// which matches every terminal_id-null event.
export function eventTerminalKey(event) {
  if (event?.terminal_id !== null && event?.terminal_id !== undefined) {
    return `t:${event.terminal_id}`;
  }
  return `s:${event?.source || "standalone"}`;
}

export function totalsTerminalKey(terminal) {
  if (terminal?.terminal_id !== null && terminal?.terminal_id !== undefined) {
    return `t:${terminal.terminal_id}`;
  }
  return "none";
}

export function matchesTerminalFilter(event, terminalFilter) {
  if (!terminalFilter || terminalFilter === "all") return true;
  if (terminalFilter === "none") {
    return event?.terminal_id === null || event?.terminal_id === undefined;
  }
  return eventTerminalKey(event) === terminalFilter;
}

// Row label for where the bill came from. Booker bills are labelled
// Booker; everything else uses the server-provided terminal_name
// (which carries the 'This PC' / standalone wording), falling back to
// a plain source label when the server sent no name.
export function terminalLabel(event) {
  if (event?.source === "booker") return "Booker";
  if (event?.terminal_name) return event.terminal_name;
  if (event?.source === "counter") return "Counter";
  if (event?.source === "server") return "Server PC";
  return "This PC";
}

export function cashierKey(event) {
  if (event?.user_id !== null && event?.user_id !== undefined) {
    return `u:${event.user_id}`;
  }
  return `n:${event?.cashier_name || ""}`;
}

export function cashierLabel(event) {
  return event?.cashier_name || "Unknown cashier";
}

// Options for the terminal <select>: union of the totals terminals
// (so a quiet counter with no recent bills is still selectable) and
// the terminals/sources actually seen in the event list.
export function collectTerminalOptions(events, totalsTerminals) {
  const options = new Map();
  for (const terminal of Array.isArray(totalsTerminals) ? totalsTerminals : []) {
    const key = totalsTerminalKey(terminal);
    if (!options.has(key)) {
      options.set(key, {
        key,
        label: terminal?.terminal_name || (key === "none" ? "This PC / unattributed" : "Terminal"),
      });
    }
  }
  for (const event of Array.isArray(events) ? events : []) {
    const key = eventTerminalKey(event);
    if (!options.has(key)) {
      options.set(key, { key, label: terminalLabel(event) });
    }
  }
  return [...options.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function collectCashierOptions(events) {
  const options = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    const key = cashierKey(event);
    if (!options.has(key)) {
      options.set(key, { key, label: cashierLabel(event) });
    }
  }
  return [...options.values()].sort((a, b) => a.label.localeCompare(b.label));
}

// Full filter predicate. filters: { terminal, cashier, type, discountedOnly }
export function filterEvents(events, filters = {}) {
  const { terminal = "all", cashier = "all", type = "all", discountedOnly = false } = filters;
  return (Array.isArray(events) ? events : []).filter((event) => {
    if (!matchesTypeFilter(event, type)) return false;
    if (!matchesTerminalFilter(event, terminal)) return false;
    if (cashier !== "all" && cashierKey(event) !== cashier) return false;
    if (discountedOnly && !event?.discount_flag) return false;
    return true;
  });
}

// Click-through target for a row's posted number. Sale invoices have a
// show page; sale returns have no show route (only list/create/edit),
// so returns land on the returns list rather than an edit form the
// owner did not ask to open.
export function eventHref(event) {
  if (event?.entity_type === "sale_invoice" && event?.entity_id != null) {
    return `/sale-invoices/${event.entity_id}`;
  }
  if (event?.entity_type === "sale_return") {
    return "/sale-returns";
  }
  return null;
}

const moneyFormat = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 2,
});

// "Rs 1,234" / "-Rs 500". Null/NaN renders an em dash — a missing
// figure must never masquerade as Rs 0.
export function formatMoney(value) {
  if (value === null || value === undefined || value === "") return "—";
  const n = Number(value);
  if (!Number.isFinite(n)) return "—";
  const sign = n < 0 ? "-" : "";
  return `${sign}Rs ${moneyFormat.format(Math.abs(n))}`;
}

// Row time: clock time for today's bills, date + time for older ones
// (the recent-100 window can span midnight / closed days).
export function formatEventTime(value, now = new Date()) {
  if (!value) return "—";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "—";
  const time = d.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return time;
  const date = d.toLocaleDateString([], { day: "numeric", month: "short" });
  return `${date}, ${time}`;
}

// Badge text for a flagged discount, or null when not flagged.
export function discountLabel(event) {
  if (!event?.discount_flag) return null;
  const pct = Number(event.discount_percentage) || 0;
  if (pct > 0) return `${moneyFormat.format(pct)}% off`;
  const amount = Number(event.discount_amount) || 0;
  if (amount > 0) return `${formatMoney(amount)} off`;
  return "Discounted";
}

// "bank_transfer" -> "Bank Transfer"; missing method -> em dash.
export function paymentLabel(method) {
  if (!method) return "—";
  return String(method)
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// WebSocket reconnect backoff: 1s, 2s, 4s, 8s, then capped at 15s.
export function nextBackoffMs(attempt) {
  const n = Math.max(0, Number(attempt) || 0);
  return Math.min(1000 * 2 ** n, 15000);
}
