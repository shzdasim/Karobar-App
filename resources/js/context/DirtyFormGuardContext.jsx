// DirtyFormGuardContext.jsx — unsaved-changes guard for the whole app.
//
// Any form registers itself through hooks/useDirtyFormGuard.js. While a
// registered form is dirty, EVERY way of leaving it is intercepted:
//
//   * sidebar / dock / topbar links      (capture-phase anchor clicks)
//   * quick-create buttons, Alt+N, page-search, in-form Cancel/Back
//     and any other navigate()           (history.pushState wrap —
//     React Router reads the location from window.location, so holding
//     the pushState keeps the router on the form; confirming replays
//     the push and dispatches popstate so the router follows)
//   * browser/Electron Back & Forward    (sentinel history entry +
//     popstate; the sentinel has the form's URL so the router never
//     unmounts the form while the popup is up)
//   * reload / tab close / window close  (beforeunload: draft is
//     autosaved locally first, then the native prompt; in Electron the
//     main process asks this provider first so the custom popup with
//     Save-draft shows instead — see electron/main.cjs)
//   * Ctrl/Cmd+N in the Electron shell   (keydown; in a plain browser
//     Ctrl+N opens a new window and the form survives in its tab)
//
// The popup offers Stay / Discard / Save draft & leave. Drafts are
// stored per form in localStorage (invoice forms may override with
// their server-side held draft) and offered for recovery when the form
// is opened again (components/DraftRecoveryBanner.jsx).
//
// Post-save navigation must call allowLeave() from the hook first —
// that is what tells the guard "this leave is the save itself".
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useNavigate } from "react-router-dom";
import toast from "react-hot-toast";
import {
  clearDraftFromStorage,
  createDirtyRegistry,
  isLeavingNavigation,
  isNewWindowCombo,
  saveDraftToStorage,
  shouldGuardAnchorClick,
} from "@/utils/dirtyFormGuardCore.js";
import useModalFocusTrap from "@/hooks/useModalFocusTrap.js";

const DirtyFormGuardContext = createContext(null);

export function useDirtyFormGuardContext() {
  return useContext(DirtyFormGuardContext);
}

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function DirtyFormGuardProvider({ children }) {
  const navigate = useNavigate();
  const registryRef = useRef(null);
  if (!registryRef.current) registryRef.current = createDirtyRegistry();
  const registry = registryRef.current;

  const [pending, setPending] = useState(null); // { labels, proceed, resolve }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pendingRef = useRef(null);
  const bypassRef = useRef(false); // approved navigation in flight
  const allowUnloadRef = useRef(false); // Electron already asked us
  const sentinelRef = useRef(false); // sentinel entry is on the stack top
  const originalPushRef = useRef(null);

  const blocking = useCallback(() => registry.blocking(), [registry]);

  const closePending = useCallback((result) => {
    const p = pendingRef.current;
    pendingRef.current = null;
    setPending(null);
    setBusy(false);
    setError("");
    if (p?.resolve) p.resolve(result);
    return p;
  }, []);

  // Ask before leaving. proceed() runs the actual navigation.
  // Resolves 'stay' | 'discard' | 'saved' | 'clean'.
  const requestLeave = useCallback(
    (proceed) => {
      const forms = blocking();
      if (forms.length === 0) {
        if (typeof proceed === "function") proceed();
        return Promise.resolve("clean");
      }
      if (pendingRef.current) return Promise.resolve("stay"); // popup already up
      return new Promise((resolve) => {
        const p = {
          labels: forms.map((f) => f.label || "This form"),
          forms,
          proceed: typeof proceed === "function" ? proceed : () => {},
          resolve,
        };
        pendingRef.current = p;
        setError("");
        setPending(p);
      });
    },
    [blocking]
  );

  const runProceed = useCallback((p) => {
    bypassRef.current = true;
    allowUnloadRef.current = true;
    try {
      p.proceed();
    } finally {
      // pushState replay is synchronous; release on the next tick so a
      // chained navigate in the same task is covered too.
      setTimeout(() => {
        bypassRef.current = false;
        allowUnloadRef.current = false;
      }, 0);
    }
  }, []);

  const handleStay = useCallback(() => {
    closePending("stay");
  }, [closePending]);

  const handleDiscard = useCallback(() => {
    const p = pendingRef.current;
    if (!p) return;
    for (const form of p.forms) {
      clearDraftFromStorage(storage(), form.id);
      try {
        form.onDiscard?.();
      } catch {}
    }
    closePending("discard");
    runProceed(p);
  }, [closePending, runProceed]);

  const handleSaveDraft = useCallback(async () => {
    const p = pendingRef.current;
    if (!p || busy) return;
    setBusy(true);
    setError("");
    try {
      for (const form of p.forms) {
        const ok = form.saveDraft
          ? await form.saveDraft()
          : saveDraftToStorage(storage(), form.id, {
              label: form.label,
              path: window.location.pathname + window.location.search,
              snapshot: form.getSnapshot ? form.getSnapshot() : null,
            });
        if (ok === false || ok === null) {
          throw new Error(
            `Could not save the draft for ${form.label || "this form"}. Stay and save it manually, or discard it.`
          );
        }
      }
    } catch (err) {
      setBusy(false);
      setError(err?.message || "Could not save the draft.");
      return;
    }
    toast.success("Draft saved — reopen the form to recover it.");
    closePending("saved");
    runProceed(p);
  }, [busy, closePending, runProceed]);

  // Sentinel: while anything is dirty, keep a same-URL entry on top of
  // the history stack so Back lands on the form itself, not away.
  const syncSentinel = useCallback(() => {
    if (blocking().length > 0 && !sentinelRef.current && originalPushRef.current) {
      sentinelRef.current = true;
      originalPushRef.current.call(
        window.history,
        { ...(window.history.state || {}), __dirtyGuardSentinel: true },
        "",
        window.location.href
      );
    }
  }, [blocking]);

  // Registration surface for useDirtyFormGuard.
  const register = useCallback(
    (entry) => {
      const unregister = registry.register(entry.id, entry);
      syncSentinel();
      return () => {
        unregister();
      };
    },
    [registry, syncSentinel]
  );
  const update = useCallback(
    (entry) => {
      registry.update(entry.id, entry);
      syncSentinel();
    },
    [registry, syncSentinel]
  );

  // A form that just saved calls this before navigating away.
  const allowLeave = useCallback(() => {
    // Covers the async save + the navigation that follows it. Cleared
    // by the first leaving navigation, or after 15s if the save failed
    // and the user stayed (guard re-arms for the still-dirty form).
    bypassRef.current = true;
    allowUnloadRef.current = true;
    setTimeout(() => {
      bypassRef.current = false;
      allowUnloadRef.current = false;
    }, 15000);
  }, []);

  useEffect(() => {
    const originalPush = window.history.pushState.bind(window.history);
    const originalReplace = window.history.replaceState.bind(window.history);
    originalPushRef.current = originalPush;

    // navigate() from anywhere (quick-create, Alt+N, page search,
    // in-form buttons) funnels through pushState.
    window.history.pushState = function (state, title, url) {
      const target = url === undefined || url === null ? window.location.href : String(url);
      if (
        !bypassRef.current &&
        !state?.__dirtyGuardSentinel &&
        blocking().length > 0 &&
        isLeavingNavigation(window.location.href, new URL(target, window.location.href).href)
      ) {
        requestLeave(() => {
          sentinelRef.current = false;
          originalPush(state, title, url);
          window.dispatchEvent(new PopStateEvent("popstate", { state }));
        });
        return undefined;
      }
      const result = originalPush(state, title, url);
      if (bypassRef.current) {
        bypassRef.current = false;
        allowUnloadRef.current = false;
        sentinelRef.current = false;
      }
      return result;
    };
    // replaceState is redirects/tab-sync, not user navigation — but a
    // replace to a different page while dirty is still leaving.
    window.history.replaceState = function (state, title, url) {
      const target = url === undefined || url === null ? window.location.href : String(url);
      if (
        !bypassRef.current &&
        blocking().length > 0 &&
        isLeavingNavigation(window.location.href, new URL(target, window.location.href).href) &&
        new URL(target, window.location.href).pathname !== window.location.pathname
      ) {
        requestLeave(() => {
          sentinelRef.current = false;
          originalReplace(state, title, url);
          window.dispatchEvent(new PopStateEvent("popstate", { state }));
        });
        return undefined;
      }
      return originalReplace(state, title, url);
    };

    const onClick = (event) => {
      if (bypassRef.current || blocking().length === 0) return;
      const anchor = event.target?.closest?.("a[href]");
      if (!anchor || !shouldGuardAnchorClick(event, anchor, window.location.href)) return;
      event.preventDefault();
      event.stopPropagation();
      const url = new URL(anchor.getAttribute("href"), window.location.href);
      requestLeave(() => {
        sentinelRef.current = false;
        navigate(url.pathname + url.search + url.hash);
      });
    };

    const onPopState = (event) => {
      if (bypassRef.current) return;
      if (blocking().length === 0) {
        sentinelRef.current = Boolean(event.state?.__dirtyGuardSentinel);
        return;
      }
      if (event.state?.__dirtyGuardSentinel) return; // forward onto sentinel: same page
      if (!sentinelRef.current) return; // not our sentinel pop
      // Back popped the sentinel and landed on the form entry itself.
      sentinelRef.current = false;
      requestLeave(() => {
        window.history.back();
      }).then((result) => {
        if (result === "stay") syncSentinel();
      });
    };

    const onBeforeUnload = (event) => {
      if (allowUnloadRef.current || blocking().length === 0) return;
      // Autosave first: if the user confirms the native prompt (or the
      // shell kills the tab), the work is recoverable on return.
      for (const form of blocking()) {
        if (!form.saveDraftLocalOnly) {
          saveDraftToStorage(storage(), form.id, {
            label: form.label,
            path: window.location.pathname + window.location.search,
            snapshot: form.getSnapshot ? form.getSnapshot() : null,
          });
        }
      }
      event.preventDefault();
      event.returnValue = "";
    };

    const onKeyDown = (event) => {
      if (!isNewWindowCombo(event) || blocking().length === 0) return;
      // Plain browser: Ctrl+N is reserved, form survives in its tab.
      if (!window.karobarElectron?.isElectron) return;
      event.preventDefault();
      event.stopPropagation();
      requestLeave(() => {
        window.open(window.location.href, "_blank", "noopener");
      });
    };

    document.addEventListener("click", onClick, true);
    window.addEventListener("popstate", onPopState);
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("keydown", onKeyDown, true);

    // Electron main asks here before closing a tab/window or reloading,
    // so the custom popup (with Save draft) shows instead of a native one.
    window.__karobarDirtyGuard = {
      isDirty: () => blocking().length > 0,
      labels: () => blocking().map((f) => f.label || "This form"),
      requestLeave: (action) =>
        requestLeave(() => {
          allowUnloadRef.current = true;
          setTimeout(() => {
            allowUnloadRef.current = false;
          }, 5000);
        }).then((result) => result !== "stay"),
      allowUnloadOnce: () => {
        allowUnloadRef.current = true;
        setTimeout(() => {
          allowUnloadRef.current = false;
        }, 5000);
      },
    };

    return () => {
      window.history.pushState = originalPush;
      window.history.replaceState = originalReplace;
      document.removeEventListener("click", onClick, true);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("keydown", onKeyDown, true);
      if (window.__karobarDirtyGuard) delete window.__karobarDirtyGuard;
    };
  }, [blocking, navigate, requestLeave, syncSentinel]);

  const modalRef = useModalFocusTrap({ isOpen: Boolean(pending), onClose: handleStay });

  const value = useMemo(
    () => ({ register, update, requestLeave, allowLeave, blocking }),
    [register, update, requestLeave, allowLeave, blocking]
  );

  return (
    <DirtyFormGuardContext.Provider value={value}>
      {children}
      {pending && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) handleStay();
          }}
        >
          <div
            ref={modalRef}
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="dirty-guard-title"
            aria-describedby="dirty-guard-desc"
            tabIndex={-1}
            data-testid="dirty-form-guard-modal"
            className="w-full max-w-md rounded-2xl border border-[var(--border-color,#e5e7eb)] bg-[var(--card-bg,#ffffff)] p-6 shadow-2xl text-[var(--text-color,#111827)]"
          >
            <h2 id="dirty-guard-title" className="text-lg font-semibold">
              Unsaved changes
            </h2>
            <p id="dirty-guard-desc" className="mt-2 text-sm opacity-80">
              {pending.labels.join(", ")}{" "}
              {pending.labels.length > 1 ? "have" : "has"} unsaved changes. Leave
              without saving?
            </p>
            {error && (
              <p className="mt-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
                {error}
              </p>
            )}
            <div className="mt-6 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                data-testid="dirty-guard-stay"
                className="theme-btn theme-btn-secondary px-4 py-2 rounded-lg text-sm font-medium"
                onClick={handleStay}
                disabled={busy}
                autoFocus
              >
                Stay
              </button>
              <button
                type="button"
                data-testid="dirty-guard-discard"
                className="theme-btn theme-btn-danger px-4 py-2 rounded-lg text-sm font-medium"
                onClick={handleDiscard}
                disabled={busy}
              >
                Discard
              </button>
              <button
                type="button"
                data-testid="dirty-guard-save-draft"
                className="theme-btn theme-btn-primary px-4 py-2 rounded-lg text-sm font-medium"
                onClick={handleSaveDraft}
                disabled={busy}
              >
                {busy ? "Saving draft…" : "Save draft & leave"}
              </button>
            </div>
          </div>
        </div>
      )}
    </DirtyFormGuardContext.Provider>
  );
}
