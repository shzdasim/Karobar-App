// useDirtyFormGuard — register one form with the unsaved-changes guard.
//
// Two ways to say what "dirty" means:
//
//   1. Value mode (plain forms): pass the form state object and its
//      setter. Dirty = value differs from the baseline (captured when
//      `ready` first turns true, or when `baselineKey` changes — e.g.
//      the loaded record id). Draft snapshot = value, restore = setter.
//
//        const guard = useDirtyFormGuard({
//          id: "customer-create", label: "New Customer",
//          value: form, setValue: setForm, ready: !loading,
//        });
//
//   2. Explicit mode (invoice/POS forms with derived defaults): pass
//      `dirty` computed from meaningful data (e.g. any item selected),
//      plus getSnapshot/restore.
//
//        const guard = useDirtyFormGuard({
//          id: "sale-retail", label: "Retail Sale Invoice",
//          dirty: hasItems, getSnapshot: () => form,
//          restore: (snap) => setForm(normalize(snap)),
//          saveDraft: async () => { const d = await draftHook.saveDraft(); return Boolean(d); },
//        });
//
// Returns { isDirty, markClean, allowLeave, recoverableDraft,
//           restoreDraft, discardDraft }.
//   * markClean()   — after a save that stays on the page: new baseline.
//   * allowLeave()  — after a save that navigates away: call BEFORE
//                     navigate() so the guard does not block the save.
//   * recoverableDraft — a draft saved earlier for this form id, to
//                     offer via <DraftRecoveryBanner guard={guard} />.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useDirtyFormGuardContext } from "@/context/DirtyFormGuardContext.jsx";
import {
  clearDraftFromStorage,
  loadDraftFromStorage,
  saveDraftToStorage,
  stableStringify,
} from "@/utils/dirtyFormGuardCore.js";

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export default function useDirtyFormGuard({
  id,
  label,
  enabled = true,
  // value mode
  value,
  setValue,
  ready = true,
  baselineKey = "",
  // explicit mode
  dirty: dirtyProp,
  getSnapshot,
  restore,
  saveDraft,
  onDiscard,
  // Strip secrets etc. from the stored draft snapshot (Settings).
  snapshotFilter,
} = {}) {
  const ctx = useDirtyFormGuardContext();
  const [baseline, setBaseline] = useState(null); // stable-stringified
  const [recoverableDraft, setRecoverableDraft] = useState(null);
  const latestRef = useRef({});
  latestRef.current = { value, setValue, getSnapshot, restore, saveDraft, onDiscard, label, snapshotFilter };

  const valueMode = dirtyProp === undefined;
  const valueString = valueMode && value !== undefined ? stableStringify(value) : null;

  // Capture / recapture the baseline when the form becomes ready or
  // switches record. Until then the form cannot be dirty (loading).
  const baselineForRef = useRef(null);
  const prevReadyRef = useRef(false);
  useEffect(() => {
    if (!valueMode) return;
    if (!ready) {
      prevReadyRef.current = false;
      return;
    }
    // ready flipping true (modal opened, data loaded) recaptures.
    const key = `${id}|${baselineKey}`;
    if (!prevReadyRef.current) baselineForRef.current = null;
    prevReadyRef.current = true;
    if (baselineForRef.current !== key) {
      baselineForRef.current = key;
      // Deferred a tick: forms that apply `initial` in a mount effect
      // (Role/User) settle first, so loading never looks like editing.
      const t = setTimeout(() => {
        setBaseline(stableStringify(latestRef.current.value));
      }, 0);
      return () => clearTimeout(t);
    }
    // valueString intentionally excluded: baseline is the loaded state,
    // not every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, baselineKey, ready, valueMode]);

  const isDirty = !enabled
    ? false
    : valueMode
      ? ready && baseline !== null && valueString !== baseline
      : Boolean(dirtyProp);

  const markClean = useCallback(() => {
    if (valueMode) setBaseline(stableStringify(latestRef.current.value));
    clearDraftFromStorage(storage(), id);
    setRecoverableDraft(null);
  }, [id, valueMode]);

  const allowLeave = useCallback(() => {
    clearDraftFromStorage(storage(), id);
    ctx?.allowLeave();
  }, [ctx, id]);

  // Offer a previously saved draft once, on mount / id change. Only
  // when it differs from what is on screen now.
  useEffect(() => {
    if (!enabled) return;
    const draft = loadDraftFromStorage(storage(), id);
    if (draft && stableStringify(draft.snapshot) !== stableStringify(latestRef.current.value ?? latestRef.current.getSnapshot?.())) {
      setRecoverableDraft(draft);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, enabled]);

  const restoreDraft = useCallback(() => {
    const draft = recoverableDraft;
    if (!draft) return;
    const { restore: restoreFn, setValue: setter } = latestRef.current;
    if (restoreFn) restoreFn(draft.snapshot);
    else if (setter) setter(draft.snapshot);
    clearDraftFromStorage(storage(), id);
    setRecoverableDraft(null);
  }, [id, recoverableDraft]);

  const discardDraft = useCallback(() => {
    clearDraftFromStorage(storage(), id);
    setRecoverableDraft(null);
  }, [id]);

  const entry = useMemo(
    () => ({
      id,
      label,
      enabled,
      isDirty: () => isDirtyRef.current,
      getSnapshot: () => {
        const raw = latestRef.current.getSnapshot
          ? latestRef.current.getSnapshot()
          : latestRef.current.value;
        return latestRef.current.snapshotFilter
          ? latestRef.current.snapshotFilter(raw)
          : raw;
      },
      // Custom saveDraft (e.g. server held draft) wins; a falsy return
      // falls back to the local snapshot so work is never lost because
      // the server draft needs a product row etc. Returning false only
      // when both fail keeps the popup open with an error.
      saveDraft: async () => {
        const custom = latestRef.current.saveDraft;
        if (custom) {
          const ok = await custom();
          if (ok) {
            // Also keep the local snapshot so the recovery banner can
            // offer it on return (server held draft remains available
            // in the Held Drafts list as well).
            saveDraftToStorage(storage(), id, {
              label: latestRef.current.label,
              path: window.location.pathname + window.location.search,
              snapshot: latestRef.current.getSnapshot
                ? latestRef.current.getSnapshot()
                : latestRef.current.value,
            });
            return true;
          }
        }
        return saveDraftToStorage(storage(), id, {
          label: latestRef.current.label,
          path: window.location.pathname + window.location.search,
          snapshot: (() => {
            const raw = latestRef.current.getSnapshot
              ? latestRef.current.getSnapshot()
              : latestRef.current.value;
            return latestRef.current.snapshotFilter
              ? latestRef.current.snapshotFilter(raw)
              : raw;
          })(),
        });
      },
      onDiscard: () => latestRef.current.onDiscard?.(),
    }),
    [id, label, enabled]
  );
  const isDirtyRef = useRef(false);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    if (!ctx || !id) return undefined;
    return ctx.register(entry);
  }, [ctx, entry, id]);

  // Notify provider when dirtiness flips so it can arm the Back sentinel.
  useEffect(() => {
    if (ctx && id) ctx.update(entry);
  }, [ctx, entry, id, isDirty]);

  return { isDirty, markClean, allowLeave, recoverableDraft, restoreDraft, discardDraft };
}
