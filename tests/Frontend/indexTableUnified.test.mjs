import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const css = read("resources/css/app.css");

test("one plain index-table scheme: white light, readable dark, same header/row/hover", () => {
  assert.match(css, /table\.index-table \{[^}]*--it-bg: #FFFFFF; --it-head-bg: #F8FAFC; --it-hover: #F1F5F9;/);
  assert.match(css, /\.dark table\.index-table \{[^}]*--it-bg: #131B24;[^}]*--it-ink: #F1F5F9;/);
  assert.match(css, /table\.index-table thead th \{[^}]*background: var\(--it-head-bg\) !important;/);
  assert.match(css, /table\.index-table tbody td[^{]*\{[^}]*background: var\(--it-bg\) !important;/);
  assert.match(css, /table\.index-table tbody tr:hover td \{ background: var\(--it-hover\) !important; \}/);
  assert.match(css, /table\.index-table \.products-row-action \{[^}]*width: 32px; height: 32px;/);
});

test("no debit/credit row tints or left bars remain", () => {
  assert.doesNotMatch(css, /tr\.row-(debit|credit) > td \{ background: color-mix/);
  assert.doesNotMatch(css, /box-shadow: inset 3px 0 0 var\(--color-(success|warning)/);
  assert.match(css, /table\.index-table tr:is\(\.row-debit, \.row-credit, \.row-reversed/);
});

test("every index/list/report/ledger table carries index-table; forms do not", () => {
  const pages = path.join(root, "resources/js/pages");
  const extra = new Set(["BatchExpiry/BatchExpiryTracking.jsx","Batches/ProductBatchWorkbench.jsx","Bookers/OrderRequests.jsx","Bookers/OutForDelivery.jsx","Bookers/ShopApprovals.jsx","Categories.jsx","FieldForce/BookerAssignments.jsx","FieldForce/VisitHistory.jsx","HrPayroll/HrPayrollCenter.jsx","HrPayroll/HrEmployeesTab.jsx","HrPayroll/HrAttendanceTab.jsx","HrPayroll/HrSalaryTab.jsx","HrPayroll/HrAdvanceMoneyTab.jsx","HrPayroll/HrCommissionTab.jsx","Ledger/CustomerLedgerPage.jsx","Ledger/SupplierLedgerPage.jsx","Payments/PartyCredits.jsx","PurchaseOrders.jsx","CustomerApp/OnlineOrders.jsx","Distribution/DistributionMaster.jsx","Distribution/Module2.jsx","Distribution/Reports47.jsx"]);
  let tagged = 0;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(pages).filter((f) => f.endsWith(".jsx"))) {
    const rel = path.relative(pages, f);
    const name = path.basename(rel);
    const isList = name.toLowerCase() === "index.jsx" || extra.has(rel) || (rel.startsWith("Reports/") && !name.includes("Form"));
    const tables = [...fs.readFileSync(f, "utf8").matchAll(/<table\b[^>]*>/g)].map((m) => m[0]);
    if (isList) for (const t of tables) { assert.match(t, /index-table/, `${rel}: ${t}`); tagged++; }
    else for (const t of tables) assert.doesNotMatch(t, /index-table/, `${rel} must stay unscoped`);
  }
  assert.ok(tagged >= 100, `expected >=100 index tables, got ${tagged}`);
});
