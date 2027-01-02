import axios from "axios";
import { saveLastVisitedPath } from "../utils/lastVisitedPage.js";
import { attachIdempotencyKey, clearIdempotencySlotOnSuccess, clearIdempotencySlotOnConflict } from "../utils/idempotency.js";

const inflightGetMap = new Map();
const responseCacheMap = new Map();

const LONG_TTL_MS = 60_000; // 60s for session/static config endpoints
const SHORT_TTL_MS = 5_000; // 5s for burst deduplication across components

const LONG_TTL_PATTERNS = [
  /^\/api\/me(\?|$)/,
  /^\/api\/user(\?|$)/,
  /^\/api\/settings(\?|$)/,
  /^\/api\/currency(\?|$)/,
  /^\/api\/sale-system(\?|$)/,
  /^\/api\/theme-settings\/active(\?|$)/,
  /^\/api\/preferences(\?|$)/,
  /^\/api\/license\/status(\?|$)/,
];

// Freshness-critical GETs (multi-terminal Phase 1D): stock and price at
// a counter must reflect the server NOW — another counter's sale, a
// price edit on the server PC, or a purchase posting must be visible on
// the very next search/scan without a manual refresh. These paths are
// NEVER served from the in-memory cache and never share an in-flight
// request (TTL 0 below makes the wrapper pass straight through, the
// same as an explicit { cache: false } at the call site). The server
// already sends Cache-Control: no-store on /api, so this memory cache
// was the only stale layer; note product GETs previously rode the 5s
// SHORT ttl, not the 60s long ttl. Freshness is on-demand (every
// search/scan/quantity check fetches live) — no polling or websocket
// is built for POS stock/price.
const NEVER_CACHE_PATTERNS = [
  // Product search / detail / batches / available-quantity / by-ids /
  // list / new-code: every product GET carries stock and/or price.
  /^\/api\/products(\/|\?|$)/,
  // Barcode POS scan: resolves price + stock for the scanned item.
  /^\/api\/barcodes\/scan(\?|$)/,
  // Customer-specific wholesale prices shown at the counter.
  /^\/api\/customers\/\d+\/whole-sale-prices(\?|$)/,
  /^\/api\/customers\/\d+\/channel-prices(\?|$)/,
  // Spendable customer credit at checkout (money, same principle).
  /^\/api\/payments\/available-credits(\?|$)/,
  // Perf Batch 5 (audit M2): money totals/balances are never served
  // from the memory cache either. Dashboard previously escaped the
  // cache only because its callers pass an AbortSignal (the old
  // signal bypass); now that signal requests dedupe/cache like any
  // other GET, these paths are excluded explicitly so a dashboard or
  // ledger opened right after a write — on this counter or another
  // terminal — always shows server truth, never a 5s-old balance.
  /^\/api\/dashboard(\/|\?|$)/,
  /^\/api\/(customer-ledger|supplier-ledger)(\/|\?|$)/,
  /^\/api\/cash-drawer(\/|\?|$)/,
  /^\/api\/customers\/\d+\/credit-summary(\?|$)/,
  /^\/api\/suppliers\/\d+\/credit-summary(\?|$)/,
  // Party info card balance on invoice forms (ledger-exact, same rule).
  /^\/api\/party-info\/(customer|supplier)\/\d+(\?|$)/,
  // Print URLs bake in the Settings-selected template/paper at mint
  // time — a cached print-url prints the previous template after a
  // Settings change.
  /\/print-url(\?|$)/,
  /^\/api\/share\/(metadata|pdf)(\?|$)/,
];

export function isFreshnessCriticalUrl(url) {
  if (typeof url !== "string") return false;
  return NEVER_CACHE_PATTERNS.some((regex) => regex.test(url));
}

export function getCacheTtlForUrl(url) {
  if (typeof url !== "string" || !url.startsWith("/api/")) return 0;
  if (isFreshnessCriticalUrl(url)) return 0;
  for (const regex of LONG_TTL_PATTERNS) {
    if (regex.test(url)) return LONG_TTL_MS;
  }
  return SHORT_TTL_MS;
}

function getTtlForUrl(url) {
  return getCacheTtlForUrl(url);
}

function stableParamsKey(params) {
  if (!params || typeof params !== "object") return "";
  try {
    const keys = Object.keys(params).sort();
    const normalized = {};
    for (const k of keys) {
      const val = params[k];
      if (val !== undefined) normalized[k] = val;
    }
    return JSON.stringify(normalized);
  } catch {
    return "";
  }
}

function cloneResponse(res) {
  if (!res || typeof res !== "object") return res;
  let clonedData = res.data;
  try {
    if (clonedData !== null && typeof clonedData === "object") {
      clonedData =
        typeof structuredClone === "function"
          ? structuredClone(clonedData)
          : JSON.parse(JSON.stringify(clonedData));
    }
  } catch {
    // Fallback to shallow reference if non-clonable (e.g. Blob)
  }
  return { ...res, data: clonedData };
}

export function clearApiCache(prefix = null) {
  if (!prefix) {
    inflightGetMap.clear();
    responseCacheMap.clear();
    return;
  }
  for (const key of responseCacheMap.keys()) {
    if (key.includes(prefix)) {
      responseCacheMap.delete(key);
    }
  }
}

const SESSION_CONFIG_MUTATION_REGEX =
  /\/api\/(settings|theme-settings|preferences|roles|permissions|users|license|login|logout)/;

function invalidateCacheForMutation(mutationUrl = "") {
  if (!mutationUrl || SESSION_CONFIG_MUTATION_REGEX.test(mutationUrl)) {
    clearApiCache();
    return;
  }
  inflightGetMap.clear();
  for (const key of responseCacheMap.keys()) {
    const parts = key.split("|");
    const cachedUrl = parts[1] || "";
    const isStaticSessionConfig = LONG_TTL_PATTERNS.some((rx) => rx.test(cachedUrl));
    if (!isStaticSessionConfig) {
      responseCacheMap.delete(key);
    }
  }
}

let notifDebounceTimer = null;
let drawerDebounceTimer = null;
let inflightSessionExtend = null;

function dispatchSessionExpiredModal() {
  try {
    window.dispatchEvent(new CustomEvent("karobar:session-expired"));
    if (window.top && window.top !== window) {
      window.top.dispatchEvent(new CustomEvent("karobar:session-expired"));
    }
  } catch {
    // ignore cross-frame dispatch errors
  }
}

function forceLogoutAndRedirect() {
  saveLastVisitedPath(window.location);
  clearApiCache();
  localStorage.removeItem("token");
  localStorage.removeItem("user");
  localStorage.removeItem("token_expires_at");
  localStorage.removeItem("karobar_session_prompt_at");
  delete axios.defaults.headers.common["Authorization"];
  if (window.location.pathname !== "/") {
    window.location.assign("/");
  }
}

/* Perf Batch 5 (audit M2): requests carrying an AbortSignal /
 * CancelToken used to bypass the cache AND in-flight dedupe entirely,
 * so every search-as-you-type component and list page refetched on
 * every mount/keystroke-burst even when an identical GET was already
 * in flight or had just completed. They now share the dedupe/cache
 * like any other GET, with per-caller cancellation: aborting rejects
 * only that caller's promise (with an axios CanceledError, so
 * axios.isCancel checks keep working) and never cancels the shared
 * underlying request other callers are waiting on — the signal is
 * stripped from the shared request for exactly that reason. The
 * trade-off: a sole caller's abort no longer stops the network
 * request itself; it completes in the background and populates the
 * short-TTL cache (which is what makes backspacing in a search box
 * instant). Freshness-critical paths (TTL 0 above: stock, price,
 * money balances) still pass straight through with the caller's
 * signal untouched, so counter stock/money freshness is unchanged. */
function makeCancelError() {
  if (typeof axios.CanceledError === "function") {
    return new axios.CanceledError("canceled");
  }
  const err = new Error("canceled");
  err.name = "CanceledError";
  err.code = "ERR_CANCELED";
  err.__CANCEL__ = true;
  return err;
}

function withCallerAbort(promise, config) {
  const signal = config?.signal;
  const cancelToken = config?.cancelToken;
  if (!signal && !cancelToken) return promise;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(makeCancelError());
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener?.("abort", onAbort, { once: true });
    }
    if (cancelToken?.promise) {
      cancelToken.promise.then(onAbort);
    }
    promise.then(
      (res) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", onAbort);
        resolve(res);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", onAbort);
        reject(err);
      }
    );
  });
}

let isInitialized = false;

export function initAxiosAuth() {
  if (isInitialized) return;
  isInitialized = true;

  axios.defaults.headers.common["X-Requested-With"] = "XMLHttpRequest";

  // Wrap axios.get for in-flight deduplication and short-TTL memory caching
  const rawGet = axios.get.bind(axios);
  axios.get = function cachedAxiosGet(url, config) {
    const ttl = getTtlForUrl(url);
    const skipCache =
      !ttl ||
      config?.cache === false ||
      (config?.responseType && config.responseType !== "json");

    if (skipCache) {
      return rawGet(url, config);
    }

    const token = localStorage.getItem("token") || "anon";
    const cacheKey = `${token.slice(-12)}|${url}|${stableParamsKey(config?.params)}`;
    const now = Date.now();

    const cached = responseCacheMap.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return withCallerAbort(Promise.resolve(cloneResponse(cached.response)), config);
    }

    const existingInflight = inflightGetMap.get(cacheKey);
    if (existingInflight) {
      return withCallerAbort(existingInflight.then((res) => cloneResponse(res)), config);
    }

    // Shared request: strip the caller's signal/cancelToken so one
    // caller aborting cannot cancel the fetch for everyone else (see
    // withCallerAbort above).
    const sharedConfig =
      config?.signal || config?.cancelToken
        ? { ...config, signal: undefined, cancelToken: undefined }
        : config;
    const reqPromise = rawGet(url, sharedConfig)
      .then((res) => {
        inflightGetMap.delete(cacheKey);
        if (res && res.status >= 200 && res.status < 300) {
          // Bound cache size to prevent memory bloat
          if (responseCacheMap.size > 200) {
            const oldestKey = responseCacheMap.keys().next().value;
            if (oldestKey) responseCacheMap.delete(oldestKey);
          }
          responseCacheMap.set(cacheKey, {
            response: cloneResponse(res),
            expiresAt: Date.now() + ttl,
          });
        }
        return res;
      })
      .catch((err) => {
        inflightGetMap.delete(cacheKey);
        throw err;
      });

    inflightGetMap.set(cacheKey, reqPromise);
    return withCallerAbort(reqPromise.then((res) => cloneResponse(res)), config);
  };

  // Request interceptor to attach token on every request
  // This ensures the token is always available even if localStorage changes
  axios.interceptors.request.use(
    (config) => {
      const token = localStorage.getItem("token");
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
      const method = (config?.method || "get").toLowerCase();
      const reqUrl = config?.url || "";
      if (
        ["post", "put", "patch", "delete"].includes(method) &&
        !reqUrl.includes("/api/cube/")
      ) {
        invalidateCacheForMutation(reqUrl);
      }
      // Phase 0.5: every financial mutation carries an idempotency key
      // (per user action, reused on retry of the same action, fresh after
      // success — see utils/idempotency.js). The 401 session-extend retry
      // below replays err.config, so it reuses the same key automatically.
      try { attachIdempotencyKey(config); } catch { /* never block a request */ }
      return config;
    },
    (error) => {
      return Promise.reject(error);
    }
  );

  axios.interceptors.response.use(
    (r) => {
      // Phase 0.5: a successful financial mutation ends its idempotency
      // action — the next identical submission is a new action.
      try { clearIdempotencySlotOnSuccess(r?.config); } catch { /* ignore */ }
      try {
        const method = (r?.config?.method || "get").toLowerCase();
        const url = r?.config?.url || "";
        const isCubeEndpoint = url.includes("/api/cube/");
        const cubeDidMutateProducts = Boolean(r?.data?.task_meta?.refresh_products);
        if (
          ["post", "put", "patch", "delete"].includes(method) &&
          (!isCubeEndpoint || cubeDidMutateProducts)
        ) {
          invalidateCacheForMutation(url);
        }
        if (
          ["post", "put", "patch", "delete"].includes(method) &&
          /\/api\/(sale-invoices|purchase-invoices|purchase-orders|sale-returns|purchase-returns|user-demands|stock-adjustments|stock-disposals|stocktake-sessions|batches|products)/.test(
            url
          ) &&
          !url.includes("/notifications/")
        ) {
          if (notifDebounceTimer) window.clearTimeout(notifDebounceTimer);
          notifDebounceTimer = window.setTimeout(() => {
            window.dispatchEvent(
              new CustomEvent("notifications-changed", { detail: { url, method } })
            );
          }, 250);
        }
        if (
          ["post", "put", "patch", "delete"].includes(method) &&
          /\/api\/(sale-invoices|purchase-invoices|sale-returns|purchase-returns|payments|accounts|expenses|cash-drawer)/.test(
            url
          )
        ) {
          if (drawerDebounceTimer) window.clearTimeout(drawerDebounceTimer);
          drawerDebounceTimer = window.setTimeout(() => {
            window.dispatchEvent(new CustomEvent("cash-drawer-changed"));
            window.dispatchEvent(new CustomEvent("accounts-changed"));
          }, 200);
        }
      } catch {
        /* ignore event dispatch errors */
      }
      return r;
    },
    (err) => {
      const status = err?.response?.status;
      const url = err?.config?.url || "";
      // A 409 means the idempotency key is bound to a different/completed
      // payload server-side: poison it so the next save attempt mints a
      // fresh key instead of 409ing forever (utils/idempotency.js).
      if (status === 409) {
        try { clearIdempotencySlotOnConflict(err?.config); } catch { /* ignore */ }
      }

      // Only handle license errors from actual license-protected endpoints
      // Don't redirect for /license/status - let the LicenseContext handle it
      const isLicenseApi = url.includes("/license/");
      const isLicenseStatusEndpoint = url === "/api/license/status";
      const isAuth = url.includes("/login") || url.includes("/user") || url.includes("/me");
      const isCubeApi = url.includes("/api/cube/");

      // Never trigger a full-page browser navigation for background Cube / GuideBot requests;
      // let FeatureGuideBot catch errors and gracefully fall back without refreshing the screen.
      if (isCubeApi) {
        return Promise.reject(err);
      }

      // Only redirect to activate for 402 from protected API endpoints (not status check)
      if (status === 402 && !isLicenseApi && !isLicenseStatusEndpoint && !isAuth) {
        // stop console spam & bounce to activate
        window.location.assign("/activate");
        return Promise.reject(err);
      }

      // When a 401 occurs while logged in, do NOT abruptly close the session or lose unsaved invoice work.
      // Instead, show the "Wait 10 Minutes / Login Now" popup and extend the backend token for 10 minutes
      // so the in-flight request (e.g. saving an invoice) succeeds without data loss.
      if (status === 401 && !url.includes("/login") && !url.includes("/session/extend")) {
        const currentToken = localStorage.getItem("token");
        if (!currentToken || window.location.pathname === "/") {
          forceLogoutAndRedirect();
          return Promise.reject(err);
        }

        // Open the Session Expiry Popup ("Wait 10 Minutes" / "Login Now")
        dispatchSessionExpiredModal();

        if (err.config && !err.config._retriedAfterSessionExtend) {
          err.config._retriedAfterSessionExtend = true;
          if (!inflightSessionExtend) {
            inflightSessionExtend = axios
              .post(
                "/api/session/extend",
                { minutes: 10 },
                { headers: { Authorization: `Bearer ${currentToken}` } }
              )
              .finally(() => {
                inflightSessionExtend = null;
              });
          }

          return inflightSessionExtend
            .then(() => axios.request(err.config))
            .catch((extendErr) => {
              const extStatus = extendErr?.response?.status;
              if (extStatus === 401 || extStatus === 403) {
                forceLogoutAndRedirect();
              }
              return Promise.reject(err);
            });
        }
      }

      return Promise.reject(err);
    }
  );
}
