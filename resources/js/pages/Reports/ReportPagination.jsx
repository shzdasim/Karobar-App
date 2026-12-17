// resources/js/pages/Reports/ReportPagination.jsx
// Shared pagination bar for the report pages. Same control style, state shape
// and disabled-state behaviour as the Products list
// (resources/js/pages/Products/index.jsx): first / prev / sliding page-number
// window / next / last, current page highlighted with the theme primary
// colour, prev disabled on page 1, next disabled on the last page, plus a
// "Showing {from} to {to} of {total}" line and a page-size selector
// (25/50/100, default 25 — the Products pattern already has one).
//
// The bar is Tailwind-only on purpose: the `.products-pagination button`
// rule in app.css forces a 30px height (unlayered, beats Tailwind
// utilities), so reusing that class would defeat the 44px touch targets
// below `lg` (buttons are h-11 w-11 below lg, h-8 w-8 on desktop).
//
// 360px FIT (fixed 2026-12-03, found by browser verification): with 44px
// buttons the 9-button row (4 arrows + 5 numbers) is 428px wide, which
// overflows a 360px viewport — the outer bar centres the row, so the First
// button sat 34px off the left edge (x=-34) and the Last button 34px off
// the right edge, both untappable on a real phone (Playwright could not
// click them either). Below `lg` the window is therefore 3 numbers
// (row = 336px, fits 344px with the px-2 bar padding) and the buttons row
// wraps as a safety net for <360px screens. Desktop keeps the 5-number
// window (32px buttons, 320px row).
import { useEffect, useState } from "react";
export default function ReportPagination({
  page,
  pagination,
  rowsCount = 0,
  pageSize,
  onPageChange,
  onPageSizeChange,
  loading = false,
  primaryColor = "#2563eb",
  primaryTextColor = "#ffffff",
}) {
  const total = Number(pagination?.total ?? rowsCount) || 0;
  const totalPages = Math.max(1, Number(pagination?.last_page ?? 1) || 1);
  const current = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const from =
    pagination?.from ?? (total > 0 ? (current - 1) * pageSize + 1 : 0);
  const to = pagination?.to ?? Math.min(current * pageSize, total);

  // 5-number window on desktop (lg+), 3-number window below lg — see the
  // 360px FIT note above: 5 numbers + 4 arrows at 44px does not fit 360px.
  const [isDesktop, setIsDesktop] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia("(min-width: 1024px)").matches
  );
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 1024px)");
    const onChange = (e) => setIsDesktop(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const windowSize = isDesktop ? 5 : 3;

  const pageNumbers = () => {
    const count = Math.min(windowSize, totalPages);
    const half = Math.floor(windowSize / 2);
    return Array.from({ length: count }, (_, i) => {
      let pageNum;
      if (totalPages <= windowSize) {
        pageNum = i + 1;
      } else if (current <= half + 1) {
        pageNum = i + 1;
      } else if (current >= totalPages - half) {
        pageNum = totalPages - windowSize + 1 + i;
      } else {
        pageNum = current - half + i;
      }
      return pageNum;
    });
  };

  const arrowBtn = (disabled) =>
    `flex h-11 w-11 items-center justify-center rounded-lg transition-colors lg:h-8 lg:w-8 ${
      disabled
        ? "cursor-not-allowed text-gray-300 dark:text-slate-600"
        : "text-gray-500 hover:bg-gray-200 hover:text-gray-700 dark:hover:bg-slate-700 dark:hover:text-gray-200"
    }`;

  const numBtn = (active) =>
    `h-11 w-11 rounded-lg text-xs font-medium transition-colors lg:h-8 lg:w-8 ${
      active
        ? "shadow-sm"
        : "text-gray-600 hover:bg-gray-200 dark:text-gray-300 dark:hover:bg-slate-700"
    }`;

  // Truthful footer (2026-12-17 audit): before the first successful
  // load there is no total — "Showing 0 to 0 of 0" claimed an empty
  // report. A loaded empty report says so plainly.
  if (!pagination) {
    return (
      <div className="px-2 py-3 text-center text-xs text-gray-500 dark:text-gray-400 lg:px-4">
        {loading ? "Loading…" : "No results loaded yet."}
      </div>
    );
  }
  if (total === 0) {
    return (
      <div className="px-2 py-3 text-center text-xs text-gray-500 dark:text-gray-400 lg:px-4">
        No records found.
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center justify-center gap-2 px-2 py-3 sm:justify-between lg:px-4">
      <span className="text-xs text-gray-500 dark:text-gray-400">
        Showing{" "}
        <span className="font-medium text-gray-700 dark:text-gray-200">{from}</span>{" "}
        to{" "}
        <span className="font-medium text-gray-700 dark:text-gray-200">{to}</span> of{" "}
        <span className="font-medium text-gray-700 dark:text-gray-200">{total}</span> · Page{" "}
        <span className="font-medium text-gray-700 dark:text-gray-200">{current}</span> of{" "}
        <span className="font-medium text-gray-700 dark:text-gray-200">{totalPages}</span>
      </span>

      <div className="flex items-center gap-2">
        <label
          htmlFor="report-page-size"
          className="text-xs font-medium text-gray-600 dark:text-slate-300"
        >
          Show
        </label>
        <select
          id="report-page-size"
          value={pageSize}
          disabled={loading}
          onChange={(e) => onPageSizeChange(Number(e.target.value) || 25)}
          aria-label="Rows per page"
          className="h-11 rounded-lg border border-gray-300 bg-white px-2 text-xs text-gray-700 dark:border-slate-600 dark:bg-slate-800 dark:text-gray-200 lg:h-9"
        >
          {[25, 50, 100].map((size) => (
            <option key={size} value={size}>
              {size}
            </option>
          ))}
        </select>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-1">
        <button
          type="button"
          onClick={() => onPageChange(1)}
          disabled={current === 1 || loading}
          title="First page"
          aria-label="First page"
          className={arrowBtn(current === 1 || loading)}
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 19l-7-7 7-7m8 14l-7-7 7-7" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => onPageChange(Math.max(1, current - 1))}
          disabled={current === 1 || loading}
          title="Previous page"
          aria-label="Previous page"
          className={arrowBtn(current === 1 || loading)}
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
          </svg>
        </button>

        <div className="mx-1 flex items-center gap-0.5">
          {pageNumbers().map((pageNum) => (
            <button
              key={pageNum}
              type="button"
              onClick={() => onPageChange(pageNum)}
              disabled={loading}
              title={`Page ${pageNum}`}
              aria-label={`Page ${pageNum}`}
              aria-current={pageNum === current ? "page" : undefined}
              className={numBtn(pageNum === current)}
              style={
                pageNum === current
                  ? { backgroundColor: primaryColor, color: primaryTextColor }
                  : undefined
              }
            >
              {pageNum}
            </button>
          ))}
        </div>

        <button
          type="button"
          onClick={() => onPageChange(Math.min(totalPages, current + 1))}
          disabled={current === totalPages || loading}
          title="Next page"
          aria-label="Next page"
          className={arrowBtn(current === totalPages || loading)}
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => onPageChange(totalPages)}
          disabled={current === totalPages || loading}
          title="Last page"
          aria-label="Last page"
          className={arrowBtn(current === totalPages || loading)}
        >
          <svg className="h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 5l7 7-7 7M5 5l7 7-7 7" />
          </svg>
        </button>
      </div>
    </div>
  );
}
