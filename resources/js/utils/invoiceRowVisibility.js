// Invoice grid row visibility + batch dropdown placement (Malik
// 2026-12-27: "the last row is not visible at all ... last row always
// visible for all types of invoice" + "batch selection for the last
// row should be upward popup, not downward").
//
// Why the last row hid: each form scrolled its items container by
// comparing the row only with the container box. But the sticky
// totals footer can OVERLAP the container's bottom (OCR scan panel
// above the purchase form, short shop-PC screens, wrapped topbar),
// and the container itself can extend below the viewport. A row
// "inside the container" could still sit under the footer or below
// the screen, and the page scrollbar never moved because focus
// stayed in the grid. The visible window is therefore the
// intersection of: container box, viewport, and the area above any
// overlapping sticky footer — below the sticky table header.

/**
 * Pure placement decision for a dropdown anchored to an input.
 * bounds = visible window {top, bottom} (container ∩ viewport).
 * Opens downward when the menu fits below, upward (drop-up) when it
 * does not fit below but fits above, otherwise the roomier side
 * with maxHeight clamped to the available space (menu scrolls).
 */
export function dropdownPlacement({ inputTop, inputBottom, boundsTop, boundsBottom, menuHeight = 208, gap = 4 }) {
  const spaceBelow = Math.max(0, boundsBottom - inputBottom - gap);
  const spaceAbove = Math.max(0, inputTop - boundsTop - gap);
  const wanted = Math.max(48, menuHeight);
  if (spaceBelow >= Math.min(wanted, 208) || spaceBelow >= spaceAbove) {
    return { direction: "down", maxHeight: Math.max(48, Math.min(208, spaceBelow || 48)) };
  }
  return { direction: "up", maxHeight: Math.max(48, Math.min(208, spaceAbove || 48)) };
}

/**
 * Scroll an invoice items container (and, only if the container
 * itself is off-screen, the page) so `row` is fully visible above
 * the sticky footer and below the sticky header. Instant — this is
 * on the Enter/arrow/add-row path, animation would lag typing.
 * Returns true when the row ends fully inside the visible window.
 */
export function ensureRowVisible(container, row, { footerSelector = null, pad = 8 } = {}) {
  if (!container || !row || typeof container.getBoundingClientRect !== "function") return false;
  const viewH = typeof window !== "undefined" ? window.innerHeight : 0;

  const visibleWindow = () => {
    const cont = container.getBoundingClientRect();
    const head = container.querySelector?.("thead");
    const headH = head ? head.getBoundingClientRect().height : 0;
    let top = Math.max(cont.top + headH, 0);
    let bottom = Math.min(cont.bottom, viewH || cont.bottom);
    if (footerSelector && typeof document !== "undefined") {
      const footer = document.querySelector(footerSelector);
      if (footer) {
        const fr = footer.getBoundingClientRect();
        // Only an OVERLAPPING sticky footer eats grid space; a footer
        // below the container (normal layout) must not shrink it.
        if (fr.top < cont.bottom && fr.bottom > cont.top && fr.top > top) {
          bottom = Math.min(bottom, fr.top);
        }
      }
    }
    return { cont, top, bottom };
  };

  let win = visibleWindow();
  let rect = row.getBoundingClientRect();
  if (rect.bottom > win.bottom - pad) {
    container.scrollTop += rect.bottom - (win.bottom - pad);
  } else if (rect.top < win.top + pad) {
    container.scrollTop -= win.top + pad - rect.top;
  }

  // Container bottom itself below the viewport (form pushed down by
  // a panel/banner): the inner scroll cannot reveal the row, so
  // move the page just enough — never more than the overlap.
  rect = row.getBoundingClientRect();
  win = visibleWindow();
  if (viewH && rect.bottom > viewH - pad && typeof window !== "undefined") {
    window.scrollBy(0, rect.bottom - (viewH - pad));
    rect = row.getBoundingClientRect();
    win = visibleWindow();
    if (rect.bottom > win.bottom - pad) {
      container.scrollTop += rect.bottom - (win.bottom - pad);
      rect = row.getBoundingClientRect();
      win = visibleWindow();
    }
  }
  return rect.bottom <= win.bottom + 1 && rect.top >= win.top - 1;
}

/** Run ensureRowVisible after the new row has actually rendered. */
export function ensureRowVisibleSoon(container, row, opts) {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => requestAnimationFrame(() => ensureRowVisible(container, row, opts)));
  } else {
    ensureRowVisible(container, row, opts);
  }
}
