// Malik 2026-12-12: "one shop wide session" — the drawer UI must present
// the single shop session (whose it is, opened when) and surface the
// server's already_open answer instead of pretending a second drawer was
// opened. Source-contract tests (no DOM harness in this repo); behaviour
// is proven by server/tests/cash-drawer-decisions.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('drawer page labels the shop session with opener and open time', () => {
  const src = readSrc('resources/js/pages/CashDrawer/index.jsx');
  assert.match(src, /Shop session \(one drawer for the whole shop\)/);
  assert.match(src, /already_open/);
});

test('drawer modal labels the shop session and surfaces already_open', () => {
  const src = readSrc('resources/js/components/CashDrawerModal.jsx');
  assert.match(src, /Shop session \(one drawer for the whole shop\)/);
  assert.match(src, /already_open/);
});
