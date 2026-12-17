// dirtyFormGuardCore.js — pure logic for the unsaved-changes guard.
//
// Kept framework-free so node --test can cover it without a DOM:
//   * stable stringify + dirty comparison (key order never matters)
//   * draft persistence in an injected Storage-like object
//   * which navigations count as "leaving" a dirty form
//   * the registry of currently-mounted dirty forms
//
// The React side lives in context/DirtyFormGuardContext.jsx and
// hooks/useDirtyFormGuard.js.

export const DRAFT_KEY_PREFIX = "karobar.dirtyDraft.";
export const DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // recover for a week

// JSON with sorted object keys; undefined/functions dropped like JSON.
// Form state is plain data, so this is a safe equality snapshot.
export function stableStringify(value) {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined && typeof value[k] !== "function")
      .sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export function valuesEqual(a, b) {
  return stableStringify(a) === stableStringify(b);
}

// A navigation "leaves" the form when the path or query changes.
// Hash-only changes (in-page anchors) never leave. Same URL never leaves.
export function isLeavingNavigation(fromUrl, toUrl) {
  try {
    const from = new URL(fromUrl, "http://karobar.local");
    const to = new URL(toUrl, from.href);
    if (from.origin !== to.origin) return true;
    return from.pathname !== to.pathname || from.search !== to.search;
  } catch {
    return String(fromUrl) !== String(toUrl);
  }
}

// Should an anchor click be guarded? Only plain left-clicks on
// same-origin links that stay in this tab. Modified clicks
// (ctrl/cmd/shift/middle) open a new tab/window — the form stays
// alive there, so they are never blocked. Downloads and external
// links are left alone (beforeunload covers real unloads).
export function shouldGuardAnchorClick(event, anchor, currentUrl) {
  if (!event || !anchor) return false;
  if (event.defaultPrevented) return false;
  if (event.button !== undefined && event.button !== 0) return false;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return false;
  const href = anchor.getAttribute ? anchor.getAttribute("href") : anchor.href;
  if (!href || href.startsWith("#") || href.startsWith("javascript:")) return false;
  if (anchor.hasAttribute && anchor.hasAttribute("download")) return false;
  const target = anchor.getAttribute ? anchor.getAttribute("target") : anchor.target;
  if (target && target !== "_self") return false;
  let url;
  try {
    url = new URL(href, currentUrl);
  } catch {
    return false;
  }
  const current = new URL(currentUrl);
  if (url.origin !== current.origin) return false;
  return isLeavingNavigation(currentUrl, url.href);
}

// Ctrl/Cmd+N: in the Electron shell this must not silently abandon a
// dirty form; in a plain browser the browser reserves it for a new
// window (the form survives in its own tab) so we only guard when the
// caller says the shell will honour preventDefault.
export function isNewWindowCombo(event) {
  if (!event) return false;
  const key = String(event.key || "").toLowerCase();
  return key === "n" && Boolean(event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
}

// ---- Draft store -------------------------------------------------------

export function draftKey(id) {
  return `${DRAFT_KEY_PREFIX}${id}`;
}

export function saveDraftToStorage(storage, id, draft) {
  if (!storage || !id) return false;
  try {
    storage.setItem(
      draftKey(id),
      JSON.stringify({ ...draft, id, savedAt: draft?.savedAt || Date.now() })
    );
    return true;
  } catch {
    return false; // quota / private mode — guard still works without drafts
  }
}

export function loadDraftFromStorage(storage, id, now = Date.now()) {
  if (!storage || !id) return null;
  try {
    const raw = storage.getItem(draftKey(id));
    if (!raw) return null;
    const draft = JSON.parse(raw);
    if (!draft || typeof draft !== "object" || !("snapshot" in draft)) return null;
    if (draft.savedAt && now - draft.savedAt > DRAFT_MAX_AGE_MS) {
      storage.removeItem(draftKey(id));
      return null;
    }
    return draft;
  } catch {
    return null;
  }
}

export function clearDraftFromStorage(storage, id) {
  if (!storage || !id) return;
  try {
    storage.removeItem(draftKey(id));
  } catch {}
}

// ---- Registry ----------------------------------------------------------
// One entry per mounted form. An entry is "blocking" when enabled and
// dirty. The provider asks the registry before any navigation.

export function createDirtyRegistry() {
  const entries = new Map();
  return {
    register(id, entry) {
      entries.set(id, entry);
      return () => {
        if (entries.get(id) === entry) entries.delete(id);
      };
    },
    update(id, entry) {
      if (entries.has(id)) entries.set(id, entry);
    },
    unregister(id) {
      entries.delete(id);
    },
    get(id) {
      return entries.get(id) || null;
    },
    blocking() {
      return [...entries.values()].filter(
        (e) => e && e.enabled !== false && typeof e.isDirty === "function" && e.isDirty()
      );
    },
    hasBlocking() {
      return this.blocking().length > 0;
    },
    size() {
      return entries.size;
    },
  };
}

// Invoice forms continuously recalculate derived money/stock fields;
// those must not count as user edits when comparing an edited invoice
// against its loaded baseline.
const DERIVED_KEYS = new Set([
  "total", "gross_amount", "sub_total", "total_receive", "cash_given",
  "current_quantity", "available_quantity", "tax_amount",
]);
export function stripDerivedFields(value) {
  if (Array.isArray(value)) return value.map(stripDerivedFields);
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (!DERIVED_KEYS.has(k)) out[k] = stripDerivedFields(v);
    }
    return out;
  }
  return value;
}
export function invoiceFormDirty(form, loadedBaseline) {
  if (!form) return false;
  if (loadedBaseline) {
    return stableStringify(stripDerivedFields(form)) !== loadedBaseline;
  }
  const items = Array.isArray(form.items) ? form.items : [];
  return (
    items.some((it) => Boolean(it?.product_id)) ||
    Boolean(String(form.remarks || "").trim()) ||
    Boolean(String(form.patient_name || "").trim()) ||
    Boolean(String(form.notes || "").trim())
  );
}
export function invoiceBaseline(form) {
  return stableStringify(stripDerivedFields(form));
}
