// Lane B UI bug regressions (2026-12-12): source-level pins for layout/text
// fixes that have no pure helper to unit-test, plus the Guide Bot resolver.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolveScreenGuide } from "../../resources/js/data/guideBotKnowledge.js";

const src = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

test("Guide Bot resolves /data-management to its own guide, not Dashboard", () => {
  assert.equal(resolveScreenGuide("/data-management").title.en, "Backups & Data Management");
  const imp = resolveScreenGuide("/data-management", "?tab=sqlite-import");
  assert.match(imp.subContextBadge.en, /SQLite Data Import/);
  const bak = resolveScreenGuide("/data-management", "?tab=backups");
  assert.match(bak.subContextBadge.en, /Backups & Storage/);
});

test("Sale Invoices row numbering is 1-based (start already includes +1)", () => {
  const s = src("resources/js/pages/SaleInvoice/Index.jsx");
  assert.match(s, /const start = invoices\.length \? \(page - 1\) \* pageSize \+ 1 : 0;/);
  assert.ok(s.includes("{start + idx}"));
  assert.ok(!s.includes("{start + idx + 1}"));
});

test("Live Billing pill shows Paused while paused", () => {
  const s = src("resources/js/pages/LiveBilling.jsx");
  assert.match(s, /paused \? STATUS_PILL\.paused/);
  assert.match(s, /label: "Paused"/);
});

test("Layout titles cover Trade Schemes / Live Billing / Party Credits", () => {
  const s = src("resources/js/layouts/DashboardLayout.jsx");
  for (const route of ["/trade-schemes", "/live-billing", "/party-credits"]) {
    assert.ok(s.includes(`"${route}":`), route);
  }
});

test("POS does not leak the internal ProductSearchInput name to users", () => {
  const s = src("resources/js/pages/SaleInvoice/BarcodePos.jsx");
  assert.ok(!/search by name with ProductSearchInput/.test(s));
  assert.ok(!/using ProductSearchInput/.test(s));
  // Complete Sale footer is pinned outside the scrolling tender fields
  assert.match(s, /overflow-y-auto p-4 pb-3/);
  assert.match(s, /border-t shrink-0/);
});

test("Barcode label Exp/MRP are separated in preview and print", () => {
  const s = src("resources/js/pages/Barcodes/Index.jsx");
  assert.ok(!s.includes("<span>Exp:${"));
  assert.match(s, /gap: 1\.5mm/);
  assert.match(s, /gap-x-2/);
});

test("Negative expected cash is red, not green/blue", () => {
  const modal = src("resources/js/components/CashDrawerModal.jsx");
  assert.match(modal, /Number\(summary\.expected_balance\) < 0 \? "text-rose-500"/);
  assert.match(modal, /Number\(expectedClosing\) < 0 \? "text-rose-500"/);
  const page = src("resources/js/pages/CashDrawer/index.jsx");
  assert.match(page, /Number\(expectedBalance\) < 0 \? "text-red-600/);
});

test("Right-edge clipping: sticky Actions, wrapping HR/modal tabs", () => {
  assert.match(src("resources/js/pages/UserDemand/index.jsx"), /sticky right-0/);
  assert.match(src("resources/js/pages/Payments/index.jsx"), /sticky right-0/);
  assert.ok(!src("resources/js/pages/HrPayroll/HrPayrollCenter.jsx").includes("xl:flex-nowrap"));
  assert.match(src("resources/js/components/CashDrawerModal.jsx"), /flex flex-wrap items-center gap-1 px-4/);
});

test("Product form clinical grid is a full-width row, not a squeezed flex child", () => {
  const s = src("resources/js/pages/Products/ProductForm.jsx");
  const flexClose = s.indexOf("Pharmacy Clinical Metadata");
  assert.ok(s.slice(0, flexClose).includes("</div>\n      </div>"));
});

test("Zero-flash: list pages start loading / show … instead of 0", () => {
  assert.match(src("resources/js/pages/Products/index.jsx"), /const \[loading, setLoading\] = useState\(true\)/);
  assert.match(src("resources/js/pages/PurchaseInvoice/index.jsx"), /const \[loading, setLoading\] = useState\(true\)/);
  assert.match(src("resources/js/pages/Dashboard.jsx"), /const num = \(v\) => \(booted \? v : "—"\)/);
  for (const rel of [
    "resources/js/pages/Ledger/CustomerLedgerPage.jsx",
    "resources/js/pages/Ledger/SupplierLedgerPage.jsx",
  ]) {
    assert.match(src(rel), /loadingLedger \? "…" : fmt\(/);
  }
});
