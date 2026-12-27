import { useCallback, useEffect, useRef, useState } from "react";
import { computeWindow, windowForIndex, indexInWindow, VIRTUAL_ROW_THRESHOLD } from "@/utils/virtualRows.js";

// Windowed rendering for large invoice grids. The scroll container
// may be the grid's own overflow div (sale/purchase) or the page
// (purchase order / returns on small screens): both scroll sources
// are listened to and geometry is derived from the tbody position.
//
// Contract for forms:
//  - render items.slice(win.start, win.end) with real indexes
//  - spacer <tr> top/bottom with win.topSpacer/bottomSpacer heights
//  - tbody onFocusCapture -> noteFocus(index) keeps tab/arrow focus
//    inside the mounted window (shifts window near edges)
//  - ensureIndex(index) before focusing a far row (add row, jump)
//  - data-vrow on each rendered row for height measurement
export default function useVirtualRows({ count, containerRef, tbodyRef, estimatedRowHeight = 44 }) {
  const [win, setWin] = useState(() => computeWindow({ count, scrollTop: 0, viewportHeight: 600, rowHeight: estimatedRowHeight }));
  const rowHeightRef = useRef(estimatedRowHeight);
  const winRef = useRef(win);
  winRef.current = win;
  const countRef = useRef(count);
  countRef.current = count;
  const rafRef = useRef(0);
  const focusedRef = useRef(-1);

  const measureRowHeight = useCallback(() => {
    const tbody = tbodyRef?.current;
    if (!tbody) return rowHeightRef.current;
    const rows = tbody.querySelectorAll("tr[data-vrow]");
    if (!rows.length) return rowHeightRef.current;
    const heights = [];
    for (let i = 0; i < Math.min(rows.length, 12); i++) {
      const h = rows[i].getBoundingClientRect().height;
      if (h > 8) heights.push(h);
    }
    if (heights.length) {
      heights.sort((a, b) => a - b);
      const median = heights[Math.floor(heights.length / 2)];
      if (Math.abs(median - rowHeightRef.current) > 2) rowHeightRef.current = median;
    }
    return rowHeightRef.current;
  }, [tbodyRef]);

  const recompute = useCallback(() => {
    const n = countRef.current;
    if (n <= VIRTUAL_ROW_THRESHOLD) {
      setWin((prev) => (prev.virtualized || prev.end !== n ? { start: 0, end: n, topSpacer: 0, bottomSpacer: 0, virtualized: false } : prev));
      return;
    }
    const rh = measureRowHeight();
    const container = containerRef?.current;
    const tbody = tbodyRef?.current;
    let scrollTop = 0;
    let viewportHeight = window.innerHeight;
    if (container && container.scrollHeight > container.clientHeight + 4) {
      // Inner scroll grid: tbody offset within scrolled content.
      const tbodyOffset = tbody ? tbody.offsetTop : 0;
      scrollTop = container.scrollTop - tbodyOffset;
      viewportHeight = container.clientHeight;
    } else if (tbody) {
      // Page scroll: how far the tbody top is above the viewport top.
      scrollTop = -tbody.getBoundingClientRect().top;
      viewportHeight = window.innerHeight;
    }
    let next = computeWindow({ count: n, scrollTop, viewportHeight, rowHeight: rh });
    // Never unmount the focused row (or its tab neighbours) just
    // because scroll geometry moved: expand to cover focus +- 4.
    const f = focusedRef.current;
    const nearWindow = f >= next.start - 60 && f <= next.end + 60;
    if (f >= 0 && f < n && nearWindow && (f - 4 < next.start || f + 5 > next.end)) {
      const start = Math.max(0, Math.min(next.start, f - 4));
      const end = Math.min(n, Math.max(next.end, f + 5));
      next = { ...next, start, end, topSpacer: start * rh, bottomSpacer: (n - end) * rh };
    }
    setWin((prev) => (prev.start === next.start && prev.end === next.end ? prev : next));
  }, [containerRef, tbodyRef, measureRowHeight]);

  useEffect(() => {
    recompute();
  }, [count, recompute]);

  useEffect(() => {
    const onScroll = () => {
      if (countRef.current <= VIRTUAL_ROW_THRESHOLD) return;
      if (rafRef.current) return;
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        recompute();
      });
    };
    const container = containerRef?.current;
    container?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", onScroll);
    return () => {
      container?.removeEventListener("scroll", onScroll);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onScroll);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
    };
  }, [containerRef, recompute]);

  const ensureIndex = useCallback((index, { scroll = true } = {}) => {
    // index may equal count when called from addRow before the new
    // row has rendered (countRef still holds the old length).
    const n = Math.max(countRef.current, index + 1);
    if (n <= VIRTUAL_ROW_THRESHOLD || index < 0) return false;
    if (indexInWindow(winRef.current, index, 2)) return false;
    const rh = measureRowHeight();
    const container = containerRef?.current;
    const viewportHeight = container && container.scrollHeight > container.clientHeight + 4
      ? container.clientHeight
      : window.innerHeight;
    const next = windowForIndex({ count: n, index, rowHeight: rh, viewportHeight });
    setWin(next);
    if (!scroll) return true;
    // Scroll so the row is actually visible once mounted.
    requestAnimationFrame(() => {
      const tbody = tbodyRef?.current;
      if (container && container.scrollHeight > container.clientHeight + 4) {
        const tbodyOffset = tbody ? tbody.offsetTop : 0;
        container.scrollTop = Math.max(0, tbodyOffset + index * rh - viewportHeight / 3);
      } else if (tbody) {
        const top = window.scrollY + tbody.getBoundingClientRect().top + index * rh - window.innerHeight / 3;
        window.scrollTo({ top: Math.max(0, top) });
      }
    });
    return true;
  }, [containerRef, tbodyRef, measureRowHeight]);

  const noteFocus = useCallback((index) => {
    focusedRef.current = index;
    if (countRef.current <= VIRTUAL_ROW_THRESHOLD) return;
    const w = winRef.current;
    // Shift the window before tab/arrow focus reaches the edge, so
    // the next row is always mounted when focus moves to it.
    if (index >= w.end - 4 && index < countRef.current - 1) ensureIndex(Math.min(countRef.current - 1, index + 12), { scroll: false });
    else if (index <= w.start + 3 && index > 0) ensureIndex(Math.max(0, index - 12), { scroll: false });
  }, [ensureIndex]);

  return { win, ensureIndex, noteFocus, recompute };
}
