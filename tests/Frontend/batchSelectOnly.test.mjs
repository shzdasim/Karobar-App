// Sale invoice batch field is a select field only (Malik 2026-12-26):
// the batch must be picked from the product's existing batches, never
// typed. Purchase mode stays editable (receiving can create a new batch).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const src = fs.readFileSync(
  path.join(root, "resources/js/components/BatchSearchInput.jsx"),
  "utf8"
);

test("sale mode is select-only: readOnly field, typing blocked", () => {
  assert.match(src, /const isSelectOnly = !isPurchase;/);
  assert.match(src, /readOnly=\{isSelectOnly\}/);
  assert.match(src, /data-batch-select-only/);
  // Printable keys / Backspace / Delete are swallowed in select-only mode.
  assert.match(src, /e\.key\.length === 1 \|\| e\.key === "Backspace" \|\| e\.key === "Delete"/);
  // onChange never accepts typed text in select-only mode.
  assert.match(src, /onChange=\{\(e\) => \{\s*if \(isSelectOnly\) return;/);
  // No search filtering in sale mode: dropdown always lists every batch.
  assert.match(src, /isSelectOnly \|\| isExistingValue \? "" :/);
});

test("dropdown shows existing batches with expiry and quantity, FEFO marked", () => {
  assert.match(src, /Exp: \{b\.expiry \|\| b\.expiry_date \|\| "N\/A"\}/);
  assert.match(src, /b\.available_units \?\? b\.quantity \?\? 0/);
  assert.match(src, /is_fefo_recommended/);
  assert.match(src, /role=\{isSelectOnly \? "listbox" : undefined\}/);
  assert.match(src, /aria-selected=\{isSelectOnly \? idx === selectedIndex : undefined\}/);
});

test("keyboard: Up/Down opens at selected batch, Enter picks highlighted", () => {
  assert.match(src, /setHighlightIndex\(selectedIndex >= 0 \? selectedIndex : 0\)/);
  assert.match(src, /if \(filtered\[highlightIndex\]\) \{\s*handleSelect\(filtered\[highlightIndex\]\);/);
});

test("no batch and nothing selected is a disabled empty state", () => {
  assert.match(src, /const isEmptyDisabled = isSelectOnly && !hasAnyOption && !value;/); // perf: closed rows skip full filter, existence check is exact in sale mode
  assert.match(src, /disabled=\{isEmptyDisabled\}/);
  assert.match(src, /"No batch"/);
});

test("purchase mode remains editable for new batches", () => {
  assert.match(src, /const isPurchase = mode === "purchase" \|\| allowNew;/);
  assert.match(src, /\+ Add New Batch:/);
});
