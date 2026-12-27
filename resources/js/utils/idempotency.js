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
//   - a retry of the SAME action (same method + URL + query + payload,
//     after a failure or a lost response) reuses it, so the server can
//     dedup;
//   - after a success the slot is cleared, so the next action — even an
//     identical legitimate repeat (second identical drawer payout, second
//     identical expense) — mints a fresh key and really executes;
//   - a materially different payload is a different action and mints a
//     fresh key (never a false 409 against the previous attempt);
//   - after a 409 the key is poisoned/cleared, so the next save attempt
//     mints a fresh key instead of 409ing forever on the same key.
// Explicit keys supplied by a form (sale/POS body key) are tracked the
// same way: reused only for an identical retry, replaced when the
// payload materially changes or after success/409. A body
// `idempotency_key` on anything other than the entity-create endpoints
// that own one is stale by construction (e.g. an edit form spreading the
// loaded invoice, whose row carries its original CREATE key — reusing it
// on every edit made the second changed-product edit 409 forever); it is
// stripped and replaced with a managed header key.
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
  { method: "POST", pattern: new RegExp(`^/api/sale-invoices/${ID}/convert-home-use$`) },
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
  { method: "POST", pattern: new RegExp(`^/api/expenses/${ID}/cheque-status$`) },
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
  { method: "POST", pattern: /^\/api\/home-issues$/ },
  { method: "POST", pattern: new RegExp(`^/api/home-issues/${ID}/reverse$`) },
  { method: "POST", pattern: /^\/api\/home-issues\/migration\/convert$/ },
  { method: "POST", pattern: /^\/api\/customer-ledger$/ },
  { method: "PUT", pattern: /^\/api\/customer-ledger\/bulk$/ },
  { method: "DELETE", pattern: new RegExp(`^/api/customer-ledger/${ID}$`) },
  { method: "POST", pattern: /^\/api\/customer-ledger\/settle-invoice$/ },
  { method: "POST", pattern: /^\/api\/supplier-ledger$/ },
  { method: "PUT", pattern: /^\/api\/supplier-ledger\/bulk$/ },
  { method: "DELETE", pattern: new RegExp(`^/api/supplier-ledger/${ID}$`) },
  { method: "POST", pattern: /^\/api\/supplier-ledger\/settle-invoice$/ },
  { method: "POST", pattern: /^\/api\/hr\/advances$/ },
  { method: "PUT", pattern: new RegExp(`^/api/hr/advances/${ID}$`) },
  { method: "DELETE", pattern: new RegExp(`^/api/hr/advances/${ID}$`) },
  { method: "POST", pattern: new RegExp(`^/api/hr/advances/${ID}/reverse$`) },
  { method: "POST", pattern: new RegExp(`^/api/hr/advances/${ID}/cheque-status$`) },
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
  // Insurance transition / claim cheque-status + loyalty adjust
  // (mirror server; loyalty is mutex-only there, its ledger key is
  // the record, so the managed header key is what the handler reads).
  { method: "POST", pattern: new RegExp(`^/api/insurance/claims/${ID}/transition$`) },
  { method: "POST", pattern: new RegExp(`^/api/insurance/claims/${ID}/payments/${ID}/cheque-status$`) },
  { method: "POST", pattern: new RegExp(`^/api/loyalty/customers/${ID}/adjust$`) },
  // Distribution money writers (mirror server Modules 2-3).
  { method: "POST", pattern: new RegExp(`^/api/distribution/claims/${ID}/settle$`) },
  { method: "POST", pattern: new RegExp(`^/api/distribution/claims/settlements/${ID}/apply$`) },
  { method: "POST", pattern: new RegExp(`^/api/distribution/claims/settlements/${ID}/cancel$`) },
  { method: "POST", pattern: /^\/api\/distribution\/recovery\/collect$/ },
  { method: "POST", pattern: /^\/api\/distribution\/books\/close$/ },
  { method: "POST", pattern: /^\/api\/distribution\/gatepasses$/ },
  { method: "POST", pattern: new RegExp(`^/api/distribution/gatepasses/${ID}/freight$`) },
  { method: "POST", pattern: new RegExp(`^/api/distribution/gatepasses/${ID}/issue$`) },
  { method: "POST", pattern: new RegExp(`^/api/distribution/gatepasses/${ID}/close$`) },
  { method: "POST", pattern: new RegExp(`^/api/distribution/gatepasses/${ID}/cancel$`) },
  { method: "POST", pattern: new RegExp(`^/api/distribution/rest-bonus/${ID}/settle-end$`) },
  { method: "POST", pattern: /^\/api\/distribution\/late-discounts$/ },
  { method: "POST", pattern: new RegExp(`^/api/distribution/late-discounts/${ID}/approve$`) },
];

// Entity-column idempotency endpoints the generic server middleware does
// not record (their handlers read body/header key themselves). They still
// get a managed key here so a lost-response retry dedups and a changed
// payload never reuses a recorded key.
export const ENTITY_IDEMPOTENCY_PATTERNS = [
  { method: "POST", pattern: new RegExp(`^/api/insurance/claims/${ID}/payments$`) },
];

// The only operations where a body `idempotency_key` is a deliberate,
// form-managed key. Everywhere else a body key can only be a stale field
// spread from a loaded entity (sale invoice edit carried its CREATE key)
// and must not be sent.
const BODY_KEY_PATTERNS = [
  { method: "POST", pattern: /^\/api\/sale-invoices$/ },
  { method: "POST", pattern: /^\/api\/payments$/ },
  ...ENTITY_IDEMPOTENCY_PATTERNS,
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
  return { method, path, queryPart };
}

function matchesAny(patterns, method, path) {
  return patterns.some((entry) => entry.method === method && entry.pattern.test(path));
}

export function isFinancialMutation(config) {
  const { method, path } = effectiveMethodAndPath(config);
  return matchesAny(FINANCIAL_MUTATION_PATTERNS, method, path)
    || matchesAny(ENTITY_IDEMPOTENCY_PATTERNS, method, path);
}

function stableStringify(value) {
  if (value === null || value === undefined) return "null";
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map((v) => (
      v === undefined || typeof v === "function" || typeof v === "symbol"
        ? "null" : stableStringify(v)
    )).join(",")}]`;
  }
  if (typeof value === "object") {
    // FormData / URLSearchParams: fingerprint the fields (files by
    // name+size+type, never content). Sort by field name only (stable),
    // so duplicate fields keep their relative order like the server's
    // canonical body (sorted keys, array order preserved).
    if (typeof value.entries === "function" && typeof value.get === "function") {
      const parts = [];
      for (const [k, v] of value.entries()) {
        if (k === "_method" || k === "idempotency_key") continue;
        parts.push([k, v && typeof v === "object"
          ? `file:${v.name || ""}:${v.size || 0}:${v.type || ""}` : String(v)]);
      }
      parts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      return `form{${parts.map(([k, v]) => `${k}=${v}`).join("&")}}`;
    }
    // JSON semantics: undefined/function/symbol properties are dropped
    // before the server ever sees them, so they must not split the
    // fingerprint either.
    const keys = Object.keys(value)
      .filter((k) => k !== "_method" && k !== "idempotency_key"
        && value[k] !== undefined
        && typeof value[k] !== "function" && typeof value[k] !== "symbol")
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value === 0 ? 0 : value) : "null";
  }
  if (typeof value === "bigint") return JSON.stringify(String(value));
  if (typeof value === "string") {
    const v = value.trim();
    // Mirror the server canonicalize(): uploaded-file paths are
    // normalised, and numeric strings fingerprint as numbers, so "42"
    // and 42 reuse the same slot/key.
    if (/^uploads\/\d+-[a-z0-9]+-/i.test(v)) return JSON.stringify("uploads/<file>");
    if (/^-?(0|[1-9]\d*)(\.\d+)?$/.test(v)) return JSON.stringify(Number(v));
    return JSON.stringify(value);
  }
  return JSON.stringify(value);
}

export function payloadFingerprint(config) {
  const { method, path, queryPart } = effectiveMethodAndPath(config);
  let data = config?.data;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { /* keep raw string */ }
  }
  // The server fingerprint includes the query string; a query-only change
  // must mint a fresh key or the reused key 409s server-side.
  const query = {};
  for (const [k, v] of new URLSearchParams(queryPart).entries()) {
    if (k === "_method") continue;
    if (query[k] === undefined) query[k] = v;
    else if (Array.isArray(query[k])) query[k].push(v);
    else query[k] = [query[k], v];
  }
  const params = config?.params && typeof config.params === "object"
    ? stableStringify(config.params) : "null";
  return `${method} ${path} ?${stableStringify(query)} params=${params} ${stableStringify(data ?? null)}`;
}

function newKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

// Pending-action slots: fingerprint -> key. Keying by fingerprint (not
// just method+URL) means interleaved actions to the same URL each keep
// their own key for an identical retry. A slot lives from the first
// attempt until success/409 clears it (see header).
const slots = new Map();
// Explicit form-supplied keys: operation-scope + key -> { fingerprint,
// state }. state: pending | completed | poisoned. A completed/poisoned
// key, or one presented with a different fingerprint, is replaced.
const explicitKeys = new Map();
const MAX_TRACKED = 1000;

function trimTracked(map) {
  while (map.size > MAX_TRACKED) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function headerGet(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === "function") {
    try { return headers.get(name) ?? undefined; } catch { /* fall through */ }
  }
  return headers[name] || headers[name.toLowerCase()];
}

function headerSet(headers, name, value) {
  if (typeof headers.set === "function") {
    try { headers.set(name, value); return; } catch { /* fall through */ }
  }
  headers[name] = value;
}

function bodyKeyOf(data) {
  if (!data || typeof data !== "object") return null;
  const raw = typeof data.get === "function" ? data.get("idempotency_key") : data.idempotency_key;
  return raw === undefined || raw === null || String(raw).trim() === "" ? null : String(raw);
}

function bodyKeySet(data, value) {
  if (!data || typeof data !== "object") return;
  if (typeof data.set === "function" && typeof data.get === "function") {
    if (value === null) { if (typeof data.delete === "function") data.delete("idempotency_key"); }
    else data.set("idempotency_key", value);
  } else if (value === null) {
    delete data.idempotency_key;
  } else {
    data.idempotency_key = value;
  }
}

function explicitScope(method, path, key) {
  // Mirror the server scope (operation without entity id); the
  // fingerprint still carries the concrete path, so the same key aimed
  // at a different entity is a different payload and gets replaced.
  return `${method} ${path.replace(/\/\d+(?=\/|$)/g, "/:id")} ${key}`;
}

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

// Attach an Idempotency-Key to a financial-mutation axios config and
// return the key used (null when not covered). Managed header keys come
// from the fingerprint slot; explicit form keys are kept only for an
// identical pending retry and replaced when stale (see header).
export function attachIdempotencyKey(config) {
  if (!config || !isFinancialMutation(config)) return null;
  const headers = config.headers || (config.headers = {});
  const { method, path } = effectiveMethodAndPath(config);
  const fingerprint = payloadFingerprint(config);
  const bodyKeyAllowed = matchesAny(BODY_KEY_PATTERNS, method, path);
  let bodyKey = bodyKeyOf(config.data);
  if (bodyKey && !bodyKeyAllowed) {
    // Stale spread field (loaded entity's create key): never send it.
    bodyKeySet(config.data, null);
    bodyKey = null;
  }
  const headerKeyRaw = headerGet(headers, "Idempotency-Key");
  const headerKey = headerKeyRaw ? String(headerKeyRaw) : null;

  const explicit = headerKey || bodyKey;
  if (explicit) {
    if (headerKey && bodyKey && headerKey !== bodyKey) {
      // One key only: header/body precedence differs per endpoint, so a
      // divergent pair could record under a key we are not tracking.
      bodyKeySet(config.data, null);
    }
    const scope = explicitScope(method, path, explicit);
    const seen = explicitKeys.get(scope);
    if (!seen) {
      explicitKeys.set(scope, { fingerprint, state: "pending" });
      trimTracked(explicitKeys);
      return explicit;
    }
    if (seen.state === "pending" && seen.fingerprint === fingerprint) {
      return explicit;
    }
    // A form may present its original ref key again on the next attempt
    // (it never saw the replacement): the same stale key + same changed
    // payload must resolve to the SAME replacement key, or a lost
    // response retry would mint yet another key and double-post.
    const priorReplacement = seen.replacements?.get(fingerprint);
    if (priorReplacement) {
      const replacementSeen = explicitKeys.get(explicitScope(method, path, priorReplacement));
      if (replacementSeen && replacementSeen.state === "pending"
        && replacementSeen.fingerprint === fingerprint) {
        if (headerKey) headerSet(headers, "Idempotency-Key", priorReplacement);
        else bodyKeySet(config.data, priorReplacement);
        return priorReplacement;
      }
    }
    // Materially changed payload, or reuse after success/409: this key
    // is already bound to another (or a completed) payload server-side.
    // Replace it in place so the form's own field carries the fresh key.
    const fresh = newKey();
    if (!seen.replacements) seen.replacements = new Map();
    seen.replacements.set(fingerprint, fresh);
    if (headerKey) headerSet(headers, "Idempotency-Key", fresh);
    else bodyKeySet(config.data, fresh);
    explicitKeys.set(explicitScope(method, path, fresh), { fingerprint, state: "pending" });
    trimTracked(explicitKeys);
    persistPending(config, fresh);
    return fresh;
  }

  const slotKey = slots.get(fingerprint);
  if (slotKey) {
    headerSet(headers, "Idempotency-Key", slotKey);
    return slotKey;
  }
  const key = newKey();
  slots.set(fingerprint, key);
  trimTracked(slots);
  persistPending(config, key);
  headerSet(headers, "Idempotency-Key", key);
  return key;
}

function keysOfConfig(config) {
  const keys = [];
  const headerKey = headerGet(config?.headers, "Idempotency-Key");
  if (headerKey) keys.push(String(headerKey));
  const bodyKey = bodyKeyOf(config?.data);
  if (bodyKey && !keys.includes(bodyKey)) keys.push(bodyKey);
  return keys;
}

// Record the outcome of a financial mutation. Success ends the action
// (next identical submission is a new action); 409 poisons the key (it
// is bound to a different/completed payload server-side, so the next
// attempt must mint fresh instead of 409ing forever). Other failures
// keep the slot so an identical retry reuses the key.
export function noteIdempotencyOutcome(config, status) {
  if (!config || !isFinancialMutation(config)) return;
  const code = Number(status);
  const succeeded = code >= 200 && code < 300;
  if (!succeeded && code !== 409) return;
  const { method, path } = effectiveMethodAndPath(config);
  for (const key of keysOfConfig(config)) {
    for (const [fingerprint, slotKey] of slots) {
      if (slotKey === key) slots.delete(fingerprint);
    }
    const scope = explicitScope(method, path, key);
    const seen = explicitKeys.get(scope);
    if (seen) seen.state = succeeded ? "completed" : "poisoned";
    else {
      // Outcome for a key first seen in an earlier page session (e.g.
      // 409 on a stale loaded-entity key): remember it as poisoned so
      // the next attempt in this session replaces it.
      explicitKeys.set(scope, {
        fingerprint: payloadFingerprint(config),
        state: succeeded ? "completed" : "poisoned",
      });
      trimTracked(explicitKeys);
    }
  }
}

// Back-compat name used by the axios response interceptor.
export function clearIdempotencySlotOnSuccess(config) {
  noteIdempotencyOutcome(config, 200);
}

export function clearIdempotencySlotOnConflict(config) {
  noteIdempotencyOutcome(config, 409);
}

// Test hook.
export function _resetIdempotencySlots() {
  slots.clear();
  explicitKeys.clear();
}
