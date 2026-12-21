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
// getTarget: () => element | null. It may also perform the focus
// itself (e.g. focusCell) and return the element it focused; if that
// element is already the active element we are done.
// Returns true when focus landed synchronously.

export function focusSoon(getTarget, { select = false, retries = 3 } = {}) {
  const tryFocus = () => {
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
      if (select) active.select?.();
      return true;
    }
    if (typeof el.focus !== "function") return false;
    el.focus();
    if (select) el.select?.();
    const nowActive = doc?.activeElement;
    // Without a document (tests/SSR) a focus() call is the best proof.
    if (!doc) return true;
    return Boolean(
      nowActive && (nowActive === el || (typeof el.contains === "function" && el.contains(nowActive)))
    );
  };

  if (tryFocus()) return true;

  let left = retries;
  const schedule =
    typeof requestAnimationFrame === "function"
      ? (fn) => requestAnimationFrame(fn)
      : (fn) => setTimeout(fn, 0);
  const retry = () => {
    if (tryFocus()) return;
    if (--left > 0) schedule(retry);
  };
  if (left > 0) schedule(retry);
  return false;
}
