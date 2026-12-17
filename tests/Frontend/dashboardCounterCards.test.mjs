// Dashboard quick-action counter cards removed on Malik's order
// 2026-12-18. Pin: section stays gone, rest of dashboard intact.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../../resources/js/pages/Dashboard.jsx", import.meta.url), "utf8");
test("quick-action cards section is removed", () => {
  for (const s of ["counterCards", "Make a Bill", "Daily actions", "Expiry Today", "Receive Payment"])
    assert.ok(!src.includes(s), `${s} gone`);
});
test("rest of dashboard intact", () => {
  for (const s of ["Live Store", "New Sale", "Overview", "Operations & Stock", "Financials & Credit"])
    assert.ok(src.includes(s), `${s} present`);
  assert.ok(src.includes('to="/sale-invoices/create/retail"'), "New Sale retail route");
});
