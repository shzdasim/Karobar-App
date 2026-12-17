// productSearchCore — shared speed layer for every invoice product picker
// (purchase / sale retail / sale wholesale / purchase order / returns).
//
// Why this exists (2026-12-17, "~10s moving to the next row"): each form
// merged every search result into its `products` state forever, and the
// picker rendered the WHOLE accumulated list as heavy table rows when it
// opened on an empty next row. With a few thousand accumulated products
// that is >100k DOM nodes and seconds of layout before the picker paints,
// and every ArrowDown re-rendered all of it.
//
// Rules enforced here:
//  1. The picker only ever RENDERS one window of rows (PICKER_PAGE_SIZE);
//     scrolling / arrowing grows the window. Filtering still counts every
//     match so the footer total stays truthful.
//  2. A form's accumulated product list is capped; products already on the
//     invoice (keepIds) are never evicted. Merging an unchanged result set
//     returns the SAME array identity, so React skips the whole form
//     re-render instead of rebuilding every row.
//  3. Identical searches within a short TTL (open + debounce duplicate,
//     moving row to row, backspacing) are served from cache / deduped
//     in-flight instead of hitting the API again.
//  4. id -> product lookup is O(1) via a WeakMap index keyed by the array,
//     instead of every row scanning the whole catalogue on every render.

export const PICKER_PAGE_SIZE = 50;
export const PRODUCT_LIST_CAP = 240;
export const SEARCH_CACHE_TTL_MS = 10_000;

const indexCache = new WeakMap();
const lowerNameCache = new WeakMap();

export function normalizeQuery(q) {
  return String(q ?? "").trim().toLowerCase();
}

/** O(1) id lookup map for a products array (built once per array identity). */
export function productIndex(products) {
  const list = Array.isArray(products)
    ? products
    : Array.isArray(products?.data)
      ? products.data
      : [];
  let index = indexCache.get(list);
  if (!index) {
    index = new Map();
    for (const p of list) {
      if (p?.id != null) index.set(String(p.id), p);
    }
    indexCache.set(list, index);
  }
  return index;
}

function lowerName(p) {
  let name = lowerNameCache.get(p);
  if (name === undefined) {
    name = String(p?.name ?? "").toLowerCase();
    lowerNameCache.set(p, name);
  }
  return name;
}

/**
 * Prefix-filter `items` by product name (picker semantics), collecting at
 * most `limit` rows to render while still counting every match.
 * Returns { rows, total }.
 */
export function filterPickerProducts(items, query, limit = PICKER_PAGE_SIZE) {
  const list = Array.isArray(items) ? items : [];
  const q = normalizeQuery(query);
  const cap = Math.max(1, limit | 0);
  if (!q) {
    return { rows: list.slice(0, cap), total: list.length };
  }
  const rows = [];
  let total = 0;
  for (const p of list) {
    if (lowerName(p).startsWith(q)) {
      total += 1;
      if (rows.length < cap) rows.push(p);
    }
  }
  return { rows, total };
}

function sameNested(a, b) {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return String(a.id ?? "") === String(b.id ?? "") && String(a.name ?? "") === String(b.name ?? "");
}

/** True when two product payloads carry identical picker/invoice fields. */
export function sameProduct(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  for (const key of Object.keys(b)) {
    const av = a[key];
    const bv = b[key];
    if (bv && typeof bv === "object") {
      if (!sameNested(av, bv)) return false;
    } else if (String(av ?? "") !== String(bv ?? "")) {
      return false;
    }
  }
  return true;
}

/**
 * Merge `incoming` into `prev` by id.
 * - Unchanged products keep their object identity; if nothing changed at
 *   all the SAME array is returned (callers can setState with it safely —
 *   React bails out, no form-wide re-render).
 * - The result is capped at `cap` entries; oldest non-kept entries are
 *   evicted first. `keepIds` (products already on the invoice) and the
 *   just-merged incoming products are never evicted.
 */
export function mergeProducts(prev, incoming, { keepIds = [], cap = PRODUCT_LIST_CAP } = {}) {
  const before = Array.isArray(prev) ? prev : [];
  const list = (Array.isArray(incoming) ? incoming : []).filter((p) => p?.id != null);
  if (!list.length) return before;

  const byId = new Map(before.filter(Boolean).map((p) => [String(p.id), p]));
  let changed = false;
  const merged = before.slice();
  const position = new Map(merged.map((p, i) => [String(p?.id), i]));

  for (const p of list) {
    const id = String(p.id);
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, p);
      position.set(id, merged.length);
      merged.push(p);
      changed = true;
    } else if (!sameProduct(existing, p)) {
      const next = { ...existing, ...p };
      byId.set(id, next);
      merged[position.get(id)] = next;
      changed = true;
    }
  }

  const keep = new Set([...keepIds].filter((id) => id != null && id !== "").map(String));
  for (const p of list) keep.add(String(p.id));

  let result = merged;
  if (merged.length > cap) {
    const excess = merged.length - cap;
    let dropped = 0;
    result = merged.filter((p) => {
      if (dropped >= excess) return true;
      if (keep.has(String(p?.id))) return true;
      dropped += 1;
      return false;
    });
    if (result.length !== merged.length) changed = true;
  }

  return changed ? result : before;
}

/**
 * Tiny per-form search cache: dedupes in-flight identical queries and
 * reuses results for `ttlMs`. `force` bypasses (product just created).
 */
export function createProductSearchCache({ ttlMs = SEARCH_CACHE_TTL_MS, maxEntries = 60 } = {}) {
  const entries = new Map(); // key -> { at, promise }
  return {
    get(query, fetcher, { force = false } = {}) {
      const key = normalizeQuery(query);
      const now = Date.now();
      const hit = entries.get(key);
      if (!force && hit && now - hit.at < ttlMs) return hit.promise;
      const promise = Promise.resolve()
        .then(fetcher)
        .catch((err) => {
          if (entries.get(key)?.promise === promise) entries.delete(key);
          throw err;
        });
      entries.set(key, { at: now, promise });
      if (entries.size > maxEntries) {
        // Evict oldest entries (Map preserves insertion order).
        for (const k of entries.keys()) {
          if (entries.size <= maxEntries) break;
          if (k !== key) entries.delete(k);
        }
      }
      return promise;
    },
    invalidate() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}
