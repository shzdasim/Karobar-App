import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const index = read("resources/js/pages/PurchaseInvoice/index.jsx");
const create = read("resources/js/pages/PurchaseInvoice/Create.jsx");
const panel = read("resources/js/components/PurchaseOcrPanel.jsx");

test("Purchase Invoices index has a Scan Invoice button gated by OCR setting + create permission", () => {
  assert.match(index, /data-scan-invoice-index/);
  assert.match(index, /<span>Scan Invoice<\/span>/);
  assert.match(index, /\{purchaseOcrEnabled && \(/);
  assert.match(index, /scanOpen && purchaseOcrEnabled && can\.create/);
});

test("index scan opens the OCR panel in place; Import navigates to Create with the prefill", () => {
  assert.match(index, /<PurchaseOcrPanel\s+autoOpen/);
  assert.match(index, /applyLabel="Import — open Purchase Invoice"/);
  assert.match(index, /navigate\("\/purchase-invoices\/create", \{ state: \{ ocrInitialData: data \} \}\)/);
});

test("Create picks up the index-scan prefill from router state (nothing auto-saved)", () => {
  assert.match(create, /useState\(\(\) => location\.state\?\.ocrInitialData \|\| null\)/);
  // Create-page scan panel behaviour is unchanged (collapsed launcher).
  assert.match(create, /<PurchaseOcrPanel onApply=\{\(data\) => \{ setInitialData\(data\);/);
});

test("panel supports autoOpen/onClose/applyLabel with old defaults intact", () => {
  assert.match(panel, /autoOpen = false, onClose = null, applyLabel = "Apply to purchase form"/);
  assert.match(panel, /useState\(autoOpen \|\| Boolean\(initialResult\)\)/); // hub inbox can open review directly
  assert.match(panel, /onClick=\{\(\) => \(onClose \? onClose\(\) : setOpen\(false\)\)\}/);
});
