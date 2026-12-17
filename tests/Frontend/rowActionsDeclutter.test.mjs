// Table-actions declutter + debit/credit row colours.
// Source-level contract tests (no jsdom in this harness): the shared
// RowActionsMenu keeps primary actions inline and folds the rest into a
// keyboard-accessible More menu; debit/credit/reversed rows carry the
// shared CSS classes in every table that has a Dr/Cr side.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

const menu = read("resources/js/components/RowActionsMenu.jsx");
const css = read("resources/css/app.css");

test("RowActionsMenu is a keyboard-accessible menu button", () => {
  assert.match(menu, /aria-haspopup="menu"/);
  assert.match(menu, /aria-expanded=\{open\}/);
  assert.match(menu, /role="menu"/);
  assert.match(menu, /role="menuitem"/);
  for (const key of ["ArrowDown", "ArrowUp", "Home", "End", "Escape", "Tab"]) {
    assert.ok(menu.includes(`"${key}"`), `handles ${key}`);
  }
  // Escape refocuses the trigger; disabled items are skipped by roving focus.
  assert.match(menu, /closeMenu\(true\)/);
  assert.match(menu, /a\.disabled \? -1 : i/);
  assert.match(menu, /aria-disabled=\{action\.disabled/);
  // Portalled + fixed so overflow:auto table containers cannot clip it,
  // and it closes on outside pointer-down / scroll / resize.
  assert.match(menu, /createPortal\(/);
  assert.match(menu, /document\.body/);
  assert.match(menu, /pointerdown/);
  assert.match(menu, /addEventListener\("scroll"/);
  // Falsy action entries (permission/status gates) are dropped.
  assert.match(menu, /filter\(Boolean\)/);
});

test("row colour CSS: debit, credit, reversed, hover, left bar, print reset", () => {
  for (const cls of ["row-debit", "row-credit", "row-reversed"]) {
    assert.match(css, new RegExp(`tr\\.${cls} > td \\{`), `${cls} tint`);
    assert.match(css, new RegExp(`tr\\.${cls}:hover > td`), `${cls} hover`);
    assert.match(css, new RegExp(`tr\\.${cls} > td:first-child \\{ box-shadow: inset 3px`), `${cls} left bar`);
  }
  // Colours derive from themed tokens (light/dark/glass all re-skin).
  assert.match(css, /tr\.row-debit > td \{ background: color-mix\(in srgb, var\(--color-success-fg\)/);
  assert.match(css, /tr\.row-credit > td \{ background: color-mix\(in srgb, var\(--color-warning-fg\)/);
  // Reversed rules come after debit/credit so muted wins.
  assert.ok(css.indexOf("tr.row-reversed > td") > css.indexOf("tr.row-credit > td"));
  assert.match(css, /@media print \{[^}]*tr\.row-debit > td, tr\.row-credit > td, tr\.row-reversed > td \{ background: transparent/);
  // Menu surface uses themed tokens, danger + disabled states styled.
  assert.match(css, /\.row-actions-menu \{[^}]*background: var\(--color-surface-elevated/);
  assert.match(css, /\.row-actions-item-danger \{ color: var\(--color-danger-fg\)/);
  assert.match(css, /\.row-actions-item-disabled \{ opacity: \.45/);
});

const PAGES = {
  sale: read("resources/js/pages/SaleInvoice/Index.jsx"),
  purchase: read("resources/js/pages/PurchaseInvoice/index.jsx"),
  saleReturn: read("resources/js/pages/SaleReturn/Index.jsx"),
  purchaseReturn: read("resources/js/pages/PurchaseReturn/index.jsx"),
  payments: read("resources/js/pages/Payments/index.jsx"),
  products: read("resources/js/pages/Products/index.jsx"),
  purchaseOrders: read("resources/js/pages/PurchaseOrders.jsx"),
  customerLedger: read("resources/js/pages/Ledger/CustomerLedgerPage.jsx"),
  supplierLedger: read("resources/js/pages/Ledger/SupplierLedgerPage.jsx"),
};

test("sale invoices: View/Edit/Share primary, Print/History/Void/Delete in More", () => {
  const s = PAGES.sale;
  assert.match(s, /import RowActionsMenu/);
  const primary = s.slice(s.indexOf("primary={"), s.indexOf("actions={["));
  for (const label of ['title="View"', 'title="Edit"', 'aria-label="Share sale invoice"']) {
    assert.ok(primary.includes(label), `primary has ${label}`);
  }
  assert.ok(!primary.includes('title="Print"'), "Print is not primary");
  const actions = s.slice(s.indexOf("actions={["));
  for (const key of ['key: "print"', 'key: "history"', 'key: "void"', 'key: "delete"']) {
    assert.ok(actions.includes(key), `menu has ${key}`);
  }
  assert.ok(!actions.includes('key: "edit"'), "Edit is not in More");
  // Permission + reversed gates preserved on the primary Edit.
  assert.match(primary, /can\.update && \(invoice\.status !== 'reversed'/);
  assert.match(primary, /title="Reversed invoices cannot be edited"/);
  assert.match(actions, /can\.delete && invoice\.status !== 'reversed'/);
  // Row colours follow invoice_type, reversed muted.
  assert.match(s, /invoice\.status === 'reversed' \? 'row-reversed' : isCredit \? 'row-credit' : 'row-debit'/);
});

test("purchase invoices: View/Edit/Share primary, rest in More, Dr/Cr rows", () => {
  const s = PAGES.purchase;
  assert.match(s, /import RowActionsMenu/);
  const primary = s.slice(s.indexOf("primary={"), s.indexOf("actions={["));
  assert.match(primary, /title="Edit"/);
  assert.match(primary, /Share invoice/);
  const actions = s.slice(s.indexOf("actions={["));
  for (const key of ['key: "history"', 'key: "void"', 'key: "delete"']) {
    assert.ok(actions.includes(key), `menu has ${key}`);
  }
  assert.ok(!actions.includes('key: "edit"'), "Edit is not in More");
  assert.match(s, /inv\.status === 'reversed' \? 'row-reversed' : inv\.invoice_type === 'credit' \? 'row-credit' : 'row-debit'/);
});

test("returns: View/Edit/Share primary, Print/Delete in More, credit/debit rows", () => {
  assert.match(PAGES.saleReturn, /import RowActionsMenu/);
  assert.match(PAGES.saleReturn, /className="transition-colors row-credit /);
  assert.match(PAGES.purchaseReturn, /import RowActionsMenu/);
  assert.match(PAGES.purchaseReturn, /className="transition-colors row-debit /);
  for (const s of [PAGES.saleReturn, PAGES.purchaseReturn]) {
    const primary = s.slice(s.indexOf("primary={"), s.indexOf("actions={["));
    assert.match(primary, /title="View"/);
    assert.match(primary, /title="Edit"/);
    assert.match(primary, /Share via WhatsApp or Email PDF/);
    assert.match(s, /key: "print"/);
    assert.match(s, /key: "delete"/);
    assert.match(s, /can\.delete && \{/);
  }
});

test("payments: View/Share primary, Print/Allocate/Reverse in More, Dr/Cr rows", () => {
  const s = PAGES.payments;
  assert.match(s, /import RowActionsMenu/);
  const primary = s.slice(s.indexOf("primary={"), s.indexOf("actions={["));
  assert.match(primary, /title="View receipt"/);
  assert.match(primary, /aria-label="Share payment receipt"/);
  assert.ok(!primary.includes('title="Print receipt"'), "Print is not primary");
  const actions = s.slice(s.indexOf("actions={["));
  assert.match(actions, /key: "print"/);
  assert.match(actions, /key: "allocate"/);
  assert.match(actions, /key: "reverse"/);
  assert.match(actions, /payment\.payment_method !== "credit_note"/);
  assert.match(s, /isReversed \? "row-reversed opacity-60" : isCustomer \? "row-debit" : "row-credit"/);
});

test("products: Edit primary, Print barcode/Home issue/Delete in More", () => {
  const s = PAGES.products;
  assert.match(s, /import RowActionsMenu/);
  const primary = s.slice(s.indexOf("primary={"), s.indexOf("actions={["));
  assert.match(primary, /title="Edit"/);
  assert.ok(!primary.includes("Print Barcode"), "Print barcode is not primary");
  const actions = s.slice(s.indexOf("actions={["));
  assert.match(actions, /key: "print-barcode"/);
  assert.match(actions, /key: "home"/);
  assert.match(actions, /key: "delete"/);
  // Stock/batches delete guard survives as a disabled menu item with reason.
  assert.match(actions, /disabled: deleteDisabled/);
  assert.match(actions, /title: deleteTitle/);
});

test("ledgers: invoice/payment rows coloured by Dr/Cr side, mirrored per party", () => {
  // Customer: invoice/manual debit the customer, payments credit them.
  assert.match(PAGES.customerLedger, /!isPayment \? "row-debit" : "row-credit"/);
  // Supplier: invoice/manual credit the supplier, payments debit them.
  assert.match(PAGES.supplierLedger, /isPayment \? "row-debit" : "row-credit"/);
  // Unsaved rows keep amber pending treatment over Dr/Cr.
  assert.match(css, /tr\[data-pending="true"\] > td/);
});

test("purchase orders: View/Edit/Share primary, Receive/Receipts/Print barcodes/Delete in More", () => {
  const s = PAGES.purchaseOrders;
  assert.match(s, /import RowActionsMenu/);
  const primary = s.slice(s.indexOf("primary={"), s.indexOf("actions={["));
  assert.match(primary, /View Purchase Order/);
  assert.match(primary, /Edit Purchase Order/);
  assert.match(primary, /Share Purchase Order/);
  assert.ok(!primary.includes("Print Barcodes"), "Print barcodes is not primary");
  const actions = s.slice(s.indexOf("actions={["));
  for (const key of ['key: "receive"', 'key: "receipts"', 'key: "print-barcodes"', 'key: "delete"']) {
    assert.ok(actions.includes(key), `menu has ${key}`);
  }
});

test("primary actions are icon-only like before, with tooltip + aria-label", () => {
  for (const [name, s] of Object.entries(PAGES)) {
    if (!s.includes("primary={")) continue;
    const primary = s.slice(s.indexOf("primary={"), s.indexOf("actions={[", s.indexOf("primary={")));
    // No visible text label inside a primary button/link: icons only.
    assert.ok(!/>\s*(View|Edit|Share|Print)\s*</.test(primary), `${name}: no text primary buttons`);
    assert.match(primary, /products-row-action/, `${name}: shared icon-button class`);
    assert.match(primary, /title=/, `${name}: tooltip`);
    assert.match(primary, /aria-label=/, `${name}: aria-label`);
    for (const icon of primary.match(/<(?:ViewIcon|EditIcon|ShareIcon)\b[^>]*\/>/g) || []) {
      assert.match(icon, /className="w-4 h-4"/, `${name}: uniform icon size`);
      assert.match(icon, /aria-hidden="true"/, `${name}: icon hidden from AT`);
    }
    // Every More item carries an icon next to its label.
    const actions = s.slice(s.indexOf("actions={[", s.indexOf("primary={")));
    const keys = [...actions.matchAll(/key: "([^"]+)"/g)].map((m) => m[1]);
    const icons = [...actions.matchAll(/icon: <\w+Icon className="w-4 h-4" aria-hidden="true" \/>/g)];
    assert.ok(icons.length >= keys.length, `${name}: More items have icons (${icons.length}/${keys.length})`);
  }
  assert.match(css, /\.row-actions \.products-row-action:focus-visible/);
  assert.match(menu, /title=\{label\}/);
  assert.match(menu, /aria-label=\{label\}/);
});

test("same existing app icons everywhere: one canonical solid ActionIcons module", () => {
  const icons = read("resources/js/components/ActionIcons.jsx");
  // Existing app set only: Heroicons 24 solid, no outline/emoji/unicode/hand-drawn.
  assert.match(icons, /from "@heroicons\/react\/24\/solid"/);
  assert.ok(!icons.includes("24/outline"), "no outline set");
  for (const pair of ["EyeIcon as ViewIcon", "PencilSquareIcon as EditIcon", "ShareIcon", "PrinterIcon as PrintIcon", "TrashIcon as DeleteIcon", "EllipsisVerticalIcon as MoreIcon"]) {
    assert.ok(icons.includes(pair), `canonical ${pair}`);
  }
  // Every primary/More table page imports actions from the one module and
  // never pulls action icons straight from an icon set again.
  const audited = [
    "resources/js/components/RowActionsMenu.jsx",
    "resources/js/pages/SaleInvoice/Index.jsx",
    "resources/js/pages/PurchaseInvoice/index.jsx",
    "resources/js/pages/SaleReturn/Index.jsx",
    "resources/js/pages/PurchaseReturn/index.jsx",
    "resources/js/pages/Payments/index.jsx",
    "resources/js/pages/Products/index.jsx",
    "resources/js/pages/PurchaseOrders.jsx",
    "resources/js/pages/Brands/index.jsx",
    "resources/js/pages/Categories.jsx",
    "resources/js/pages/Customers/index.jsx",
    "resources/js/pages/Doctors/index.jsx",
    "resources/js/pages/Suppliers/index.jsx",
    "resources/js/pages/roles/index.jsx",
    "resources/js/pages/users/index.jsx",
    "resources/js/pages/Expenses/index.jsx",
    "resources/js/pages/TradeSchemes/index.jsx",
    "resources/js/pages/Bookers/index.jsx",
    "resources/js/pages/Insurance/index.jsx",
    "resources/js/pages/HomeUse/index.jsx",
  ];
  for (const rel of audited) {
    const src = read(rel);
    assert.match(src, /from "@\/components\/ActionIcons\.jsx"/, `${rel} uses ActionIcons`);
    assert.ok(!/<(?:EyeIcon|PencilSquareIcon|PencilIcon|PrinterIcon|TrashIcon|EllipsisVerticalIcon)\b/.test(src), `${rel}: no direct/alias action icons`);
  }
  // More trigger is the canonical MoreIcon, uniform size.
  assert.match(menu, /<MoreIcon className="w-4 h-4" aria-hidden="true" \/>/);
});
