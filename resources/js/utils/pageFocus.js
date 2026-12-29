// After choosing a page from the sidebar search bloom, keyboard
// focus must land on the page itself — not stay in the search box,
// where page shortcuts (F2, Alt+…, single keys) are swallowed as
// typing. Focus the <main> landmark (tabindex=-1) once the route
// has rendered.
//
// Two things this must never do:
//  - Steal focus from a page that autofocuses its own first field
//    (invoice customer/product): if focus is already inside <main>
//    on a real control, leave it exactly there.
//  - Steal focus back if the user already moved on during the
//    short render wait (clicked elsewhere, reopened the bloom):
//    only take focus while it is still on the search input, the
//    sidebar, <body>, or <main> itself.

export function focusMainPage({ doc = document, searchInput = null } = {}) {
  const main = doc.querySelector("main.workspace-content");
  if (!main) return false;
  const active = doc.activeElement;
  if (active && active !== main && main.contains(active)) {
    return true; // page autofocused its own field — do not steal
  }
  const inSidebar = active?.closest?.(".workspace-sidebar");
  if (
    active &&
    active !== doc.body &&
    active !== searchInput &&
    active !== main &&
    !inSidebar
  ) {
    return false; // user already moved focus somewhere else
  }
  if (!main.hasAttribute("tabindex")) main.setAttribute("tabindex", "-1");
  main.focus({ preventScroll: true });
  return doc.activeElement === main;
}

// Schedule the focus shift after navigation: double rAF lets the
// new route paint first; one short retry covers lazy chunks that
// mount a beat later (the guards above keep it from stealing an
// autofocused invoice field or a reopened bloom). Returns a
// cancel function for when the bloom reopens first.
export function schedulePageFocus({
  doc = document,
  win = window,
  searchInput = null,
} = {}) {
  let cancelled = false;
  let retry = null;
  const attempt = () => {
    if (!cancelled) focusMainPage({ doc, searchInput });
  };
  if (typeof win.requestAnimationFrame === "function") {
    win.requestAnimationFrame(() => win.requestAnimationFrame(attempt));
  } else {
    win.setTimeout(attempt, 0);
  }
  retry = win.setTimeout(attempt, 180);
  return () => {
    cancelled = true;
    if (retry) win.clearTimeout(retry);
  };
}
