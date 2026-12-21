// Malik 2026-12-21: sale invoice, select product -> quantity preset
// "1" was NOT selected, typing 4 made 14. Root cause: focus+select
// ran in the same tick as the state update that presets quantity,
// before React committed "1" into the input; the commit collapsed
// the selection. focusSoon({select:true}) must re-select after the
// commit, but never override a user who already started typing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { focusSoon } from "../../resources/js/utils/focusSoon.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Minimal input double with real selection semantics.
function fakeInput(initial = "") {
  const listeners = {};
  const el = {
    value: initial,
    selectionStart: 0,
    selectionEnd: 0,
    focus() {
      globalThis.document.activeElement = el;
      el.selectionStart = el.selectionEnd = el.value.length;
    },
    select() {
      el.selectionStart = 0;
      el.selectionEnd = el.value.length;
    },
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    removeEventListener(type, fn) {
      listeners[type] = (listeners[type] || []).filter((f) => f !== fn);
    },
    dispatch(type) {
      for (const fn of [...(listeners[type] || [])]) fn({ type });
    },
    // Browser typing: replaces the current selection.
    type(text) {
      el.dispatch("keydown");
      el.value =
        el.value.slice(0, el.selectionStart) + text + el.value.slice(el.selectionEnd);
      el.selectionStart = el.selectionEnd = el.selectionStart + text.length;
    },
    // React commit writing a new value collapses the selection.
    commit(value) {
      el.value = value;
      el.selectionStart = el.selectionEnd = value.length;
    },
  };
  return el;
}

async function withDom(fn) {
  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  globalThis.document = { activeElement: null };
  try {
    await fn();
  } finally {
    delete globalThis.document;
    if (raf) globalThis.requestAnimationFrame = raf;
    else delete globalThis.requestAnimationFrame;
  }
}

test("product select preset 1, type 4 -> 4 not 14", async () => {
  await withDom(async () => {
    const qty = fakeInput("");
    focusSoon(() => qty, { select: true });
    qty.commit("1"); // React commit lands after focus+select
    await sleep(90); // deferred re-select (frames + backstop)
    assert.equal(qty.selectionStart, 0);
    assert.equal(qty.selectionEnd, 1, "preset 1 fully selected");
    qty.type("4");
    assert.equal(qty.value, "4");
  });
});

test("typing before the deferred re-select is never overridden", async () => {
  await withDom(async () => {
    const qty = fakeInput("1");
    focusSoon(() => qty, { select: true });
    qty.type("4"); // replaces selected 1 immediately
    qty.type("2"); // intentional second digit
    await sleep(90);
    assert.equal(qty.value, "42", "no re-select stole the second digit");
  });
});

test("focus moved away: deferred re-select does not steal it back", async () => {
  await withDom(async () => {
    const qty = fakeInput("");
    const other = fakeInput("x");
    focusSoon(() => qty, { select: true });
    qty.commit("1");
    other.focus();
    await sleep(90);
    assert.equal(globalThis.document.activeElement, other);
    assert.equal(qty.selectionEnd, 1);
    assert.equal(qty.selectionStart, 1, "not re-selected after blur");
  });
});

const NUMERIC_FORMS = [
  "resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx",
  "resources/js/pages/SaleInvoice/SaleInvoiceWholesaleForm.jsx",
  "resources/js/pages/PurchaseInvoice/PurchaseInvoiceForm.jsx",
  "resources/js/pages/SaleReturn/SaleReturnForm.jsx",
  "resources/js/pages/PurchaseReturn/PurchaseReturnForm.jsx",
];
const NUMERIC_KEYS = [
  "quantity", "discount", "tax_", "cash_given", "total_paid",
  "pack_bonus", "unit_bonus", "price", "advance_tax_amount",
];

for (const form of NUMERIC_FORMS) {
  test(`${path.basename(form)}: every editable numeric field selects on focus`, () => {
    const src = read(form);
    const inputs = src.match(/[ \t]*<input\b.*?(?:\/>|<\/input>)/gs) || [];
    const missing = [];
    for (const block of inputs) {
      if (block.includes("readOnly")) continue;
      if (!NUMERIC_KEYS.some((k) => block.includes(k))) continue;
      if (block.includes("remarks") || block.includes("patient_name")) continue;
      if (block.includes("advance_tax_cpr_no")) continue; // text code, not numeric
      if (!block.includes("select()")) missing.push(block.split("\n")[1]?.trim());
    }
    assert.deepEqual(missing, []);
  });
}

test("retail product/batch select focuses quantity with select", () => {
  const src = read(NUMERIC_FORMS[0]);
  assert.ok(src.includes("{ select: !hasAssignedBatches }"));
  assert.ok(src.includes("focusSoon(() => qtyRefs.current[rowIndex], { select: true })"));
});

test("purchase order packs + PO row numerics select on focus", () => {
  assert.ok(read("resources/js/pages/PurchaseOrder.jsx").includes("e.target.select();\n                            onSelectRow"));
  assert.ok(read("resources/js/pages/PurchaseOrders.jsx").includes("onFocus={e => e.currentTarget.select()}"));
});
