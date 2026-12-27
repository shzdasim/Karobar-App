// virtualRows — pure window math for large invoice grids (300-row
// distributor invoices). Rendering 300 rows x 15-28 inputs makes
// layout/paint the bottleneck (profiled: JS ~10ms, native paint
// 300-600ms in headless). Above the threshold only a window of rows
// is mounted, with spacer rows keeping scrollbar geometry honest.
// Small invoices (<= threshold) render exactly as before.

export const VIRTUAL_ROW_THRESHOLD = 70;
export const VIRTUAL_OVERSCAN = 14;

export function computeWindow({ count, scrollTop, viewportHeight, rowHeight, headerHeight = 0, overscan = VIRTUAL_OVERSCAN }) {
  const rh = Math.max(1, rowHeight || 44);
  if (count <= VIRTUAL_ROW_THRESHOLD) return { start: 0, end: count, topSpacer: 0, bottomSpacer: 0, virtualized: false };
  const firstVisible = Math.max(0, Math.floor((scrollTop - headerHeight) / rh));
  const visibleCount = Math.max(1, Math.ceil((viewportHeight || 600) / rh));
  let start = Math.max(0, firstVisible - overscan);
  let end = Math.min(count, firstVisible + visibleCount + overscan);
  // Keep window size stable near the end so focus/tab near the last
  // rows does not shrink the mounted set under the user.
  const windowSize = visibleCount + overscan * 2;
  if (end - start < windowSize) start = Math.max(0, end - windowSize);
  return {
    start,
    end,
    topSpacer: start * rh,
    bottomSpacer: (count - end) * rh,
    virtualized: true,
  };
}

export function windowForIndex({ count, index, rowHeight, viewportHeight, overscan = VIRTUAL_OVERSCAN }) {
  const rh = Math.max(1, rowHeight || 44);
  if (count <= VIRTUAL_ROW_THRESHOLD) return { start: 0, end: count, topSpacer: 0, bottomSpacer: 0, virtualized: false };
  const visibleCount = Math.max(1, Math.ceil((viewportHeight || 600) / rh));
  const windowSize = visibleCount + overscan * 2;
  let start = Math.max(0, Math.min(index - overscan, count - windowSize));
  if (index < start + 2) start = Math.max(0, index - 2);
  let end = Math.min(count, start + windowSize);
  if (index >= end - 2) { end = Math.min(count, index + 3); start = Math.max(0, end - windowSize); }
  return { start, end, topSpacer: start * rh, bottomSpacer: (count - end) * rh, virtualized: true };
}

export function indexInWindow(win, index, margin = 0) {
  return index >= win.start + margin && index < win.end - margin;
}
