// focusSoon — focus without the artificial 40 ms setTimeout tax
// (Perf Batch 3, audit Q8). The old sale-invoice forms waited a fixed
// 40 ms after every product/batch select and every add-row move before
// focusing the next cell; on the counter that delay is felt on every
// single row. The target cell almost always already exists (the row is
// rendered), so focus immediately. Only when the target is not in the
// DOM yet (a just-added row React has not committed) retry on the next
// animation frame — after the commit/paint, typically <16 ms, and
// never a blind fixed wait.
//
// select: also select the field's text so typing replaces it. This
// MUST survive the React commit that fills the field: on product
// select the quantity is preset to "1" in the same tick that focus
// moves, so an immediate select() runs while the input still shows
// "" — the commit then writes "1" and collapses the selection, and
// typing 4 appends to make 14 (Malik, 2026-12-21). So when select is
// requested we select now AND once more after the next frame (post-
// commit), unless the user has already started typing/clicking in
// the field — intentional editing is never overridden.
//
// getTarget: () => element | null. It may also perform the focus
// itself (e.g. focusCell) and return the element it focused; if that
// element is already the active element we are done.
// Returns true when focus landed synchronously.

export function focusSoon(getTarget, { select = false, retries = 3 } = {}) {
  const schedule =
    typeof requestAnimationFrame === "function"
      ? (fn) => requestAnimationFrame(fn)
      : (fn) => setTimeout(fn, 0);

  const selectAfterCommit = (el) => {
    if (!el || typeof el.select !== "function") return;
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      cleanup();
    };
    const cleanup = () => {
      el.removeEventListener?.("keydown", cancel);
      el.removeEventListener?.("mousedown", cancel);
    };
    el.addEventListener?.("keydown", cancel);
    el.addEventListener?.("mousedown", cancel);
    const reselect = (final = false) => {
      if (final) cleanup();
      if (cancelled) return;
      const doc = typeof document !== "undefined" ? document : null;
      // Only if focus is still in this field — never steal it back.
      if (doc && doc.activeElement !== el) return;
      try {
        el.select();
      } catch {
        /* number/date inputs may throw */
      }
    };
    schedule(() => schedule(() => reselect()));
    // Backstop for a commit that lands after two frames; the
    // keydown/mousedown guard above keeps it from fighting the user.
    setTimeout(() => reselect(true), 60);
  };

  const tryFocus = (isRetry = false) => {
    // A modal opened by the first attempt (sale product picker:
    // focusing the row trigger opens the search modal and blurs the
    // trigger) owns focus now. Retrying would re-focus the trigger
    // behind the modal and steal focus from the modal's search
    // field — Malik 2026-12-21, typing went nowhere until he
    // clicked the search box. The modal asserts its own focus, so
    // a retry that finds a modal open is done, not failed.
    if (isRetry && typeof document !== "undefined") {
      if (document.querySelector?.('[role="dialog"][aria-modal="true"]')) return true;
    }
    let el = null;
    try {
      el = typeof getTarget === "function" ? getTarget() : getTarget;
    } catch {
      el = null;
    }
    if (!el) return false;
    const doc = typeof document !== "undefined" ? document : null;
    const active = doc?.activeElement;
    if (active && (active === el || (typeof el.contains === "function" && el.contains(active)))) {
      if (select) {
        active.select?.();
        selectAfterCommit(active);
      }
      return true;
    }
    if (typeof el.focus !== "function") return false;
    el.focus();
    if (select) {
      try {
        el.select?.();
      } catch {
        /* number/date inputs may throw */
      }
      selectAfterCommit(el);
    }
    const nowActive = doc?.activeElement;
    // Without a document (tests/SSR) a focus() call is the best proof.
    if (!doc) return true;
    return Boolean(
      nowActive && (nowActive === el || (typeof el.contains === "function" && el.contains(nowActive)))
    );
  };

  if (tryFocus()) return true;

  let left = retries;
  const retry = () => {
    if (tryFocus(true)) return;
    if (--left > 0) schedule(retry);
  };
  if (left > 0) schedule(retry);
  return false;
}
