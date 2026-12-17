// Tab contrast contract (2026-12-17, Malik readable-text iron rule).
// Regression: theme sheets recoloured [role="tab"][aria-selected="true"]
// with ordinary page ink while components kept a filled blue/brand
// background inline — black text on blue, unreadable (Sale Invoices hub).
// A tab's background and ink are now one inseparable pair (.karobar-tab).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");
const css = read("resources/css/app.css");
const contract = css.slice(css.indexOf("Shared tab contrast contract"));

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("filled active tab pairs background and ink from the same tokens", () => {
  assert.match(contract, /\.karobar-tab:is\(\.is-active, \[aria-selected="true"\]\) \{[^}]*background-color: var\(--btn-primary-bg\);[^}]*color: var\(--btn-primary-ink\);/s);
  assert.match(contract, /html\[data-theme="glass"\] \.karobar-tab:is\(\.is-active, \[aria-selected="true"\]\) \{[^}]*background: var\(--glass-gradient\);[^}]*color: #FFFFFF;/s);
  assert.match(contract, /\.karobar-tab \{[^}]*color: var\(--color-text-secondary\);/s, "inactive ink token");
  assert.match(contract, /\.karobar-tab-underline:is\(\.is-active, \[aria-selected="true"\]\) \{[^}]*background: transparent;[^}]*color: var\(--color-brand-primary-ink\);/s);
  assert.match(contract, /\.karobar-tab-surface:is\(\.is-active, \[aria-selected="true"\]\) \{[^}]*background: var\(--color-surface\);[^}]*color: var\(--color-text-primary\);/s);
});

test("no tab component sets a filled background without its ink", () => {
  for (const rel of [
    "resources/js/components/TabbedHub.jsx",
    "resources/js/pages/Reports/NarcoticsReport.jsx",
    "resources/js/pages/Bookers/index.jsx",
    "resources/js/pages/FieldForce/LiveTracking.jsx",
    "resources/js/pages/FieldForce/ShopLocations.jsx",
  ]) {
    const src = read(rel);
    assert.ok(!/backgroundColor: ["']var\(--color-brand-primary\)["']/.test(src), `${rel}: no inline brand fill splitting the pair`);
    assert.ok(src.includes("karobar-tab"), `${rel}: uses shared tab contract`);
  }
});

test("every hub/page tab bar uses the shared contract", () => {
  for (const rel of [
    "resources/js/components/TabbedHub.jsx",
    "resources/js/pages/Finance/index.jsx",
    "resources/js/pages/FieldForce/index.jsx",
    "resources/js/pages/CashDrawer/index.jsx",
    "resources/js/pages/Accounting/index.jsx",
    "resources/js/pages/BackgroundTasks/Index.jsx",
    "resources/js/pages/HrPayroll/HrPayrollCenter.jsx",
    "resources/js/pages/HomeUse/index.jsx",
    "resources/js/pages/Refills/index.jsx",
    "resources/js/pages/Products/index.jsx",
    "resources/js/pages/ImageFinder/index.jsx",
    "resources/js/pages/Insurance/index.jsx",
    "resources/js/pages/Dashboard.jsx",
    "resources/js/pages/LiveBilling.jsx",
    "resources/js/pages/Bookers/index.jsx",
    "resources/js/pages/Barcodes/Index.jsx",
    "resources/js/pages/Backups/Index.jsx",
    "resources/js/pages/Setting.jsx",
    "resources/js/pages/WhatsApp.jsx",
    "resources/js/pages/StockDisposals/index.jsx",
    "resources/js/pages/Payments/PartyCredits.jsx",
    "resources/js/components/AccountsModal.jsx",
    "resources/js/components/CashDrawerModal.jsx",
    "resources/js/components/NotificationCenter.jsx",
    "resources/js/components/FeatureGuideBot.jsx",
    "resources/js/pages/BatchExpiry/BatchExpiryTracking.jsx",
    "resources/js/pages/PurchaseOrders.jsx",
    "resources/js/pages/PurchaseOrder.jsx",
    "resources/js/pages/UserManual.jsx",
    "resources/js/pages/UserDemand/index.jsx",
    "resources/js/pages/Reports/MissingReports.jsx",
    "resources/js/pages/Reports/NetProfitReport.jsx",
    "resources/js/components/PrintPopup.jsx",
    "resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx",
    "resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx",
    "resources/js/pages/PurchaseInvoice/PurchaseInvoiceForm.jsx",
  ]) {
    assert.ok(read(rel).includes("karobar-tab"), `${rel} migrated`);
  }
});

test("representative active pairs clear WCAG AA 4.5:1 in every theme family", () => {
  const pairs = [
    ["#FFFFFF", "#0F766E", "default teal fill"],
    ["#FFFFFF", "#0067C0", "windows light accent"],
    ["#000000", "#4CC2FF", "windows dark accent (dark ink, not white)"],
    ["#FFFFFF", "#2D4CC8", "neumorphism light brand"],
    ["#0B1020", "#7B96FF", "neumorphism dark brand ink pair"],
    ["#1B1B1B", "#FFFFFF", "windows light selected surface"],
    ["#FFFFFF", "#3A3A3A", "windows dark selected surface"],
  ];
  for (const [ink, bg, label] of pairs) {
    assert.ok(ratio(ink, bg) >= 4.5, `${label}: ${ratio(ink, bg).toFixed(2)}:1`);
  }
});

test("white ink clears AA on both gradient stops of every Glass gem", () => {
  const gems = read("resources/js/utils/glassWorkspaces.js");
  const bases = [...gems.matchAll(/accentBase:\s*'(#[0-9A-Fa-f]{6})'/g)].map((m) => m[1]);
  const deeps = [...gems.matchAll(/accentDeep:\s*'(#[0-9A-Fa-f]{6})'/g)].map((m) => m[1]);
  assert.ok(bases.length >= 10 && deeps.length >= 10, `10 gems parsed (${bases.length}/${deeps.length})`);
  for (const hex of [...bases, ...deeps]) {
    assert.ok(ratio("#FFFFFF", hex) >= 4.5, `white on ${hex} = ${ratio("#FFFFFF", hex).toFixed(2)}:1`);
  }
});

test("dashboard Make a Bill opens the standard retail invoice, not barcode POS", () => {
  const dash = read("resources/js/pages/Dashboard.jsx");
  const cards = dash.slice(dash.indexOf("const counterCards = ["));
  const makeBill = cards.slice(cards.indexOf('label: "Make a Bill"'), cards.indexOf("},", cards.indexOf('label: "Make a Bill"')));
  assert.ok(makeBill.includes('to: "/sale-invoices/create/retail"'), "retail form route");
  assert.ok(!makeBill.includes("/sale-invoices/pos"), "not barcode POS");
  assert.ok(!/Barcode POS|QR/.test(makeBill), "no POS/QR wording");
});
