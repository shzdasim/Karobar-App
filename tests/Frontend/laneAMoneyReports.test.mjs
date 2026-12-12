// Lane A (2026-12-12) frontend pins (source-contract; no DOM harness):
// 2) /reports/financial blank body — NetProfitReport must auto-load on
//    a plain visit (not only ?from=/?to= deep links) and render
//    loading/error/empty states instead of a silent blank.
// 3) Dashboard Sales vs Purchases single-day chart must show dots
//    (a lone point with dot={false} renders nothing).
// 7) Catalog categories count: list header must not show the page
//    slice length as the total (header 11 vs list 10).
// 1) Only the default cash account is labelled Auto-synced.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('net-profit report auto-loads on plain visit and surfaces states', () => {
  const src = readSrc('resources/js/pages/Reports/NetProfitReport.jsx');
  assert.doesNotMatch(src, /hadUrlParams &&/, 'mount fetch must not be gated on URL params');
  assert.match(src, /autoLoadedRef/, 'auto-loads once permissions resolve');
  assert.match(src, /Loading Profit &amp; Loss report/, 'loading state rendered');
  assert.match(src, /Could not load the Profit &amp; Loss report/, 'error state rendered');
  assert.match(src, /Load Report/, 'explicit load/retry action');
  assert.match(src, /setLoadError/, 'fetch failure recorded, not toast-only');
});

test('dashboard chart shows dots for single/few-point series', () => {
  const src = readSrc('resources/js/pages/Dashboard.jsx');
  assert.match(src, /dataKey="purchases"[^>]*dot=\{masterChartData\.length <= 2/);
  assert.match(src, /dataKey="sales"[^>]*dot=\{masterChartData\.length <= 2/);
  assert.doesNotMatch(src, /dataKey="(sales|purchases)"[^>]*dot=\{false\}/);
});

test('categories list count shows filtered total, not page slice', () => {
  const src = readSrc('resources/js/pages/Categories.jsx');
  assert.doesNotMatch(src, /\{paged\.length\} items/);
  assert.match(src, /Showing \$\{paged\.length\} of \$\{filtered\.length\} items/);
});

test('only default cash account is labelled auto-synced', () => {
  const src = readSrc('resources/js/components/AccountsModal.jsx');
  assert.match(src, /const isCash = acc\.type === "cash" && acc\.is_default;/);
});
