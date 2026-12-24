import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const read = (rel) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

test("product picker is an anchored dropdown, not a whole-page modal", () => {
  const src = read("resources/js/components/ProductSearchInput.jsx");
  assert.match(src, /product-search-dropdown/);
  assert.match(src, /measureAnchor/);
  assert.match(src, /getBoundingClientRect/);
  assert.doesNotMatch(src, /product-search-overlay/);
  assert.doesNotMatch(src, /windowPos|startDrag|startResize/);
  assert.doesNotMatch(src, /document\.body\.style\.overflow/);
  // keyboard contract preserved + extended
  for (const k of ["ArrowDown", "ArrowUp", "Enter", "Escape", "Tab", "PageDown", "PageUp"])
    assert.ok(src.includes(`"${k}"`), k);
  assert.match(src, /aria-expanded=\{isOpen\}/);
});

test("dropdown CSS never forces fullscreen", () => {
  const css = read("resources/css/app.css");
  assert.doesNotMatch(css, /\.product-search-dialog \{ left: 8px !important/);
  assert.match(css, /\.product-search-dropdown/);
});
