// searchModalFocus — keep the search field of a just-opened product
// picker modal focused so the cashier can type immediately (Malik,
// 2026-12-21: sale invoice, add product, modal opens but search is
// not focused; he had to click it manually every time).
//
// Why one autoFocus + one 50 ms timer was not enough: opening the
// picker is itself a focus move. The row trigger receives focus,
// its onFocus opens the modal and blurs the trigger. Parent code
// that moved focus to the trigger (focusSoon add-row retries, row
// focus restore) then sees focus "failed" (activeElement is body)
// and retries on later frames — on a busy shop PC those retries can
// land AFTER the modal's 50 ms focus timer, re-focus the trigger
// behind the modal, blur it again, and leave focus on <body> with
// the modal open and typing going nowhere.
//
// So focus is asserted on a short schedule (next frame, 50, 150,
// 300 ms) and each attempt only acts when focus is actually lost:
//   - search already focused  -> select seeded text (only if the
//     user has not typed yet; re-selecting typed text would make
//     the next keystroke replace it);
//   - focus on another element INSIDE the modal (Close button via
//     Tab, a row) -> user intent, never steal it back;
//   - focus anywhere else (body, the trigger behind the modal, a
//     field the parent stole focus to) -> take it back for search,
//     caret at the end when the user has already typed.
//
// Returns a cancel function; call it when the modal closes.

export function scheduleSearchFocus({
  getSearch,
  getModal,
  isStillOpen,
  hasTyped,
  delays = [50, 150, 300],
} = {}) {
  const doc = typeof document !== "undefined" ? document : null;
  if (!doc || typeof getSearch !== "function") return () => {};

  let cancelled = false;
  const timers = [];

  const attempt = () => {
    if (cancelled) return;
    if (typeof isStillOpen === "function" && !isStillOpen()) return;
    const el = getSearch();
    if (!el || typeof el.focus !== "function") return;
    const active = doc.activeElement;
    if (active === el) {
      if (!hasTyped?.()) {
        try {
          el.select?.();
        } catch {
          /* ignore */
        }
      }
      return;
    }
    const modal = typeof getModal === "function" ? getModal() : null;
    if (
      active &&
      active !== doc.body &&
      modal &&
      typeof modal.contains === "function" &&
      modal.contains(active)
    ) {
      return; // deliberate focus inside the modal — leave it alone
    }
    el.focus();
    if (!hasTyped?.()) {
      try {
        el.select?.();
      } catch {
        /* ignore */
      }
    } else if (typeof el.setSelectionRange === "function") {
      try {
        const end = el.value?.length ?? 0;
        el.setSelectionRange(end, end);
      } catch {
        /* ignore */
      }
    }
  };

  const raf =
    typeof requestAnimationFrame === "function"
      ? requestAnimationFrame
      : (fn) => setTimeout(fn, 0);
  raf(attempt);
  for (const delay of delays) timers.push(setTimeout(attempt, delay));

  return () => {
    cancelled = true;
    for (const t of timers) clearTimeout(t);
  };
}
