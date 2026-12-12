// Financial-mutation idempotency keys (multi-terminal Phase 0.5).
//
// The server dedups a money-moving mutation when the client sends an
// Idempotency-Key: same key + same payload replays the original result
// (lost response + retry moves money once), same key + different payload
// is a 409. Sale create and payment create already manage their own body
// keys per checkout/payment (SQ4/SQ6); every other financial mutation
// gets its key here, attached by the axios interceptor in axiosSetup.js.
//
// Key lifecycle = one user action:
//   - first attempt of an action mints a key;
//   - a retry of the SAME action (same method + URL + payload, after a
//     failure or a lost response) reuses it, so the server can dedup;
//   - after a success the slot is cleared, so the next action — even an
//     identical legitimate repeat (second identical drawer payout, second
//     identical expense) — mints a fresh key and really executes;
//   - a different payload to the same URL is a different action and mints
//     a fresh key (never a false 409 against the previous attempt).
// Concurrent double-clicks share the slot synchronously, so both requests
// carry the same key and the server executes exactly once.

const ID = "\\d+";
// Mirror of the server coverage list (server/src/services/idempotency.js).
// Sale/payment create are included so call sites without their own body
// key still send one; when a body key is present the interceptor leaves
// the request untouched.
export const FINANCIAL_MUTATION_PATTERNS = [
  { method: "POST", pattern: /^\/api\/sale-invoices$/ },
  { method: "PUT", pattern: new RegExp(`^/api/sale-invoices/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/sale-invoices/${ID}$`) },
  { method: "POST", pattern: new RegExp(`^/api/sale-invoices/${ID}/reverse$`) },
  { method: "POST", pattern: new RegExp(`^/api/sale-invoices/${ID}/cheque-status$`) },
  { method: "POST", pattern: /^\/api\/purchase-invoices$/ },
  { method: "PUT", pattern: new RegExp(`^/api/purchase-invoices/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/purchase-invoices/${ID}$`) },
  { method: "POST", pattern: new RegExp(`^/api/purchase-invoices/${ID}/reverse$`) },
  { method: "POST", pattern: new RegExp(`^/api/purchase-invoices/${ID}/cheque-status$`) },
  { method: "POST", pattern: /^\/api\/payments$/ },
  // PO receive keeps its receipt_key entity mechanism; the header key
  // satisfies server-mode mandatory idempotency (Phase 1A).
  { method: "POST", pattern: new RegExp(`^/api/purchase-orders/${ID}/receive$`) },
  { method: "POST", pattern: /^\/api\/payments\/apply-credits$/ },
  { method: "POST", pattern: new RegExp(`^/api/payments/${ID}/reverse$`) },
  { method: "POST", pattern: new RegExp(`^/api/payments/${ID}/allocate$`) },
  { method: "POST", pattern: new RegExp(`^/api/payments/${ID}/cheque-status$`) },
  { method: "POST", pattern: /^\/api\/sale-returns$/ },
  { method: "PUT", pattern: new RegExp(`^/api/sale-returns/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/sale-returns/${ID}$`) },
  { method: "POST", pattern: /^\/api\/purchase-returns$/ },
  { method: "PUT", pattern: new RegExp(`^/api/purchase-returns/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/purchase-returns/${ID}$`) },
  { method: "POST", pattern: /^\/api\/cash-drawer\/open$/ },
  { method: "POST", pattern: /^\/api\/cash-drawer\/transaction$/ },
  { method: "POST", pattern: /^\/api\/cash-drawer\/close$/ },
  { method: "POST", pattern: /^\/api\/cash-drawer\/reconcile$/ },
  { method: "POST", pattern: /^\/api\/expenses$/ },
  { method: "POST", pattern: /^\/api\/expenses\/process-recurring$/ },
  { method: "PUT", pattern: new RegExp(`^/api/expenses/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/expenses/${ID}$`) },
  { method: "POST", pattern: /^\/api\/accounts\/transfer$/ },
  { method: "POST", pattern: /^\/api\/accounts\/seed-defaults$/ },
  { method: "POST", pattern: /^\/api\/accounts$/ },
  { method: "PUT", pattern: new RegExp(`^/api/accounts/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/accounts/${ID}$`) },
  { method: "POST", pattern: new RegExp(`^/api/accounts/${ID}/adjust$`) },
  { method: "POST", pattern: /^\/api\/accounting\/journal-entries$/ },
  { method: "POST", pattern: new RegExp(`^/api/accounting/journal-entries/${ID}/reverse$`) },
  { method: "POST", pattern: /^\/api\/stock-adjustments$/ },
  { method: "PUT", pattern: new RegExp(`^/api/stock-adjustments/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/stock-adjustments/${ID}$`) },
  { method: "POST", pattern: /^\/api\/stock-disposals$/ },
  { method: "POST", pattern: new RegExp(`^/api/stock-disposals/${ID}/dispose$`) },
  { method: "POST", pattern: new RegExp(`^/api/stock-disposals/${ID}/restore$`) },
  { method: "POST", pattern: new RegExp(`^/api/stocktake-sessions/${ID}/finalize$`) },
  { method: "POST", pattern: /^\/api\/customer-ledger$/ },
  { method: "PUT", pattern: /^\/api\/customer-ledger\/bulk$/ },
  { method: "DELETE", pattern: new RegExp(`^/api/customer-ledger/${ID}$`) },
  { method: "POST", pattern: /^\/api\/customer-ledger\/settle-invoice$/ },
  { method: "POST", pattern: /^\/api\/supplier-ledger$/ },
  { method: "PUT", pattern: /^\/api\/supplier-ledger\/bulk$/ },
  { method: "DELETE", pattern: new RegExp(`^/api/supplier-ledger/${ID}$`) },
  { method: "POST", pattern: /^\/api\/supplier-ledger\/settle-invoice$/ },
  { method: "POST", pattern: /^\/api\/hr\/advances$/ },
  { method: "POST", pattern: /^\/api\/hr\/payroll-runs\/generate$/ },
  { method: "PUT", pattern: new RegExp(`^/api/hr/payroll-items/${ID}$`) },
  { method: "POST", pattern: new RegExp(`^/api/hr/payroll-items/${ID}/pay$`) },
  { method: "POST", pattern: new RegExp(`^/api/hr/payroll-runs/${ID}/pay-all$`) },
  { method: "POST", pattern: new RegExp(`^/api/invoice-drafts/${ID}/post$`) },
  { method: "POST", pattern: /^\/api\/products$/ },
  { method: "POST", pattern: /^\/api\/(customers|suppliers|products)\/import\/commit$/ },
  // Phase 1D writer inventory gaps (mirror server).
  { method: "POST", pattern: new RegExp(`^/api/products/${ID}/batches$`) },
  { method: "PUT", pattern: new RegExp(`^/api/batches/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/batches/${ID}$`) },
  { method: "POST", pattern: new RegExp(`^/api/batches/${ID}/move-location$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/products/${ID}$`) },
  { method: "POST", pattern: /^\/api\/products\/bulk-destroy$/ },
  { method: "POST", pattern: new RegExp(`^/api/fbr/sale-invoices/${ID}/sync$`) },
  { method: "POST", pattern: new RegExp(`^/api/fbr/sale-returns/${ID}/sync$`) },
  { method: "POST", pattern: /^\/api\/fbr\/retry-queue$/ },
];

// Effective method + path for an axios config, honouring the Laravel
// method-spoof convention (POST ?_method=PUT / FormData _method field)
// the server rewrites before routing.
export function effectiveMethodAndPath(config) {
  const url = String(config?.url || "");
  const [pathPart, queryPart = ""] = url.split("?");
  const path = pathPart.startsWith("/") ? pathPart : `/${pathPart}`;
  let method = String(config?.method || "get").toUpperCase();
  if (method === "POST") {
    const spoof = new URLSearchParams(queryPart).get("_method")
      || (config?.data && typeof config.data.get === "function" ? config.data.get("_method") : null)
      || (config?.data && typeof config.data === "object" ? config.data._method : null);
    if (spoof && ["PUT", "PATCH", "DELETE"].includes(String(spoof).toUpperCase())) {
      method = String(spoof).toUpperCase();
    }
  }
  return { method, path };
}

export function isFinancialMutation(config) {
  const { method, path } = effectiveMethodAndPath(config);
  return FINANCIAL_MUTATION_PATTERNS.some(
    (entry) => entry.method === method && entry.pattern.test(path)
  );
}

function stableStringify(value) {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object") {
    // FormData: fingerprint the fields (files by name+size, never content).
    if (typeof value.entries === "function" && typeof value.get === "function") {
      const parts = [];
      for (const [k, v] of value.entries()) {
        if (k === "_method" || k === "idempotency_key") continue;
        parts.push(`${k}=${v && typeof v === "object" ? `file:${v.name || ""}:${v.size || 0}` : String(v)}`);
      }
      return `form{${parts.sort().join("&")}}`;
    }
    const keys = Object.keys(value)
      .filter((k) => k !== "_method" && k !== "idempotency_key" && value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  // Mirror the server canonicalize(): numeric strings fingerprint as
  // numbers, so "42" and 42 reuse the same slot/key.
  if (typeof value === "string" && /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value.trim())) {
    return JSON.stringify(Number(value.trim()));
  }
  return JSON.stringify(value);
}

export function payloadFingerprint(config) {
  const { method, path } = effectiveMethodAndPath(config);
  let data = config?.data;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { /* keep raw string */ }
  }
  return `${method} ${path} ${stableStringify(data ?? null)}`;
}

function newKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

// Pending-action slots: method+path -> { fingerprint, key }. A slot lives
// from the first attempt until a success clears it (see header).
const slots = new Map();

// Attach an Idempotency-Key header to a financial-mutation axios config.
// Returns the key used, or null when the request is not covered or already
// carries a key (header or body idempotency_key — sale/POS/payment forms).
// Phase 1C: in the terminal shell, persist key+payload before send so a
// lost response / restart replays the SAME key (1B pending-op contract).
// Fire-and-forget from the interceptor; the shell store is authoritative
// for lockout/recovery, this slot map remains the in-page dedup.
function persistPending(config, key) {
  try {
    const bridge = typeof window !== "undefined" && window.karobarTerminalPending;
    if (!bridge) return;
    const { method, path } = effectiveMethodAndPath(config);
    let payload = config?.data;
    if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { payload = null; } }
    if (payload && typeof payload === "object" && typeof payload.get === "function") payload = null; // FormData: key only
    bridge.begin({ operation: `${method} ${path}`, method, urlPath: path, payload, key }).catch(() => {});
  } catch { /* standalone/browser: no shell store */ }
}

export function attachIdempotencyKey(config) {
  if (!config || !isFinancialMutation(config)) return null;
  const headers = config.headers || (config.headers = {});
  const existingHeader = headers["Idempotency-Key"] || headers["idempotency-key"];
  if (existingHeader) return existingHeader;
  const data = config.data;
  const bodyKey = data && typeof data === "object"
    ? (typeof data.get === "function" ? data.get("idempotency_key") : data.idempotency_key)
    : null;
  if (bodyKey) return bodyKey;

  const { method, path } = effectiveMethodAndPath(config);
  const slotId = `${method} ${path}`;
  const fingerprint = payloadFingerprint(config);
  const slot = slots.get(slotId);
  if (slot && slot.fingerprint === fingerprint) {
    headers["Idempotency-Key"] = slot.key;
    return slot.key;
  }
  const key = newKey();
  slots.set(slotId, { fingerprint, key });
  persistPending(config, key);
  headers["Idempotency-Key"] = key;
  return key;
}

// A success ends the action: the next identical submission is a new
// action and must mint a fresh key. Failures keep the slot so a retry
// reuses the key. Only clears the slot this response's key belongs to
// (a concurrent different action to the same URL keeps its own).
export function clearIdempotencySlotOnSuccess(config) {
  if (!config || !isFinancialMutation(config)) return;
  const key = config.headers?.["Idempotency-Key"] || config.headers?.["idempotency-key"];
  if (!key) return;
  const { method, path } = effectiveMethodAndPath(config);
  const slotId = `${method} ${path}`;
  const slot = slots.get(slotId);
  if (slot && slot.key === key) slots.delete(slotId);
}

// Test hook.
export function _resetIdempotencySlots() {
  slots.clear();
}
