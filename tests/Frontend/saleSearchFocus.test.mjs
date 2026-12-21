// Malik 2026-12-21: sale invoice, adding a product, the search
// modal opens but the search field is not focused — typing goes
// nowhere until he clicks it manually. Root cause: opening the
// picker blurs the row trigger, so the parent focusSoon add-row
// retry thinks focus failed and re-focuses the trigger behind the
// modal after the modal's single 50 ms focus timer, leaving focus
// on <body>. Fix: idempotent open, scheduled focus assertion that
// only acts when focus is lost, and focusSoon retries that stop
// once a modal owns focus. Quantity preset select must stay intact.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scheduleSearchFocus } from "../../resources/js/utils/searchModalFocus.js";
import { focusSoon } from "../../resources/js/utils/focusSoon.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeEl(value = "") {
  const el = {
    value,
    selectionStart: 0,
    selectionEnd: 0,
    children: new Set(),
    focus() {
      globalThis.document.activeElement = el;
      el.selectionStart = el.selectionEnd = el.value.length;
    },
    blur() {
      if (globalThis.document.activeElement === el) {
        globalThis.document.activeElement = globalThis.document.body;
      }
    },
    select() {
      el.selectionStart = 0;
      el.selectionEnd = el.value.length;
    },
    setSelectionRange(a, b) {
      el.selectionStart = a;
      el.selectionEnd = b;
    },
    contains(other) {
      return other === el || el.children.has(other);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  return el;
}

async function withDom(fn) {
  const raf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
  const body = fakeEl();
  globalThis.document = { body, activeElement: body, querySelector: () => null };
  try {
    await fn(body);
  } finally {
    delete globalThis.document;
    if (raf) globalThis.requestAnimationFrame = raf;
    else delete globalThis.requestAnimationFrame;
  }
}

test("search focused on open, seeded text selected for typing over", async () => {
  await withDom(async () => {
    const search = fakeEl("Panadol");
    const modal = fakeEl();
    modal.children.add(search);
    scheduleSearchFocus({
      getSearch: () => search,
      getModal: () => modal,
      isStillOpen: () => true,
      hasTyped: () => false,
      delays: [10, 30],
    });
    await sleep(50);
    assert.equal(globalThis.document.activeElement, search);
    assert.equal(search.selectionStart, 0);
    assert.equal(search.selectionEnd, 7);
  });
});

test("parent steals focus to trigger after open: schedule takes it back", async () => {
  await withDom(async () => {
    const search = fakeEl("");
    const trigger = fakeEl("");
    const modal = fakeEl();
    modal.children.add(search);
    scheduleSearchFocus({
      getSearch: () => search,
      getModal: () => modal,
      isStillOpen: () => true,
      hasTyped: () => false,
      delays: [20, 60, 120],
    });
    await sleep(35); // first attempts focused search
    assert.equal(globalThis.document.activeElement, search);
    trigger.focus(); // late parent retry re-focuses trigger...
    trigger.blur(); // ...whose onFocus blurs it: focus on body
    await sleep(60);
    assert.equal(globalThis.document.activeElement, search, "focus recovered");
  });
});

test("typed text is never re-selected by a later attempt", async () => {
  await withDom(async () => {
    const search = fakeEl("pan");
    const modal = fakeEl();
    modal.children.add(search);
    let typed = false;
    scheduleSearchFocus({
      getSearch: () => search,
      getModal: () => modal,
      isStillOpen: () => true,
      hasTyped: () => typed,
      delays: [20, 60],
    });
    await sleep(5);
    typed = true; // cashier typed; caret at end
    search.selectionStart = search.selectionEnd = 3;
    await sleep(90);
    assert.equal(search.selectionStart, 3, "no re-select after typing");
    assert.equal(search.selectionEnd, 3);
  });
});

test("deliberate focus inside modal (Tab to Close) is never stolen", async () => {
  await withDom(async () => {
    const search = fakeEl("");
    const closeBtn = fakeEl("");
    const modal = fakeEl();
    modal.children.add(search);
    modal.children.add(closeBtn);
    scheduleSearchFocus({
      getSearch: () => search,
      getModal: () => modal,
      isStillOpen: () => true,
      hasTyped: () => false,
      delays: [20, 60],
    });
    await sleep(5);
    closeBtn.focus();
    await sleep(90);
    assert.equal(globalThis.document.activeElement, closeBtn);
  });
});

test("closed modal: schedule does nothing", async () => {
  await withDom(async (body) => {
    const search = fakeEl("");
    let open = true;
    const cancel = scheduleSearchFocus({
      getSearch: () => search,
      getModal: () => null,
      isStillOpen: () => open,
      hasTyped: () => false,
      delays: [20],
    });
    open = false;
    cancel();
    await sleep(40);
    assert.equal(globalThis.document.activeElement, body);
  });
});

test("focusSoon retry stops once the picker modal is open", async () => {
  await withDom(async () => {
    const trigger = fakeEl("");
    let modalOpen = false;
    globalThis.document.querySelector = () => (modalOpen ? fakeEl() : null);
    let focusCalls = 0;
    const origFocus = trigger.focus.bind(trigger);
    trigger.focus = () => {
      focusCalls += 1;
      origFocus();
      // Trigger onFocus opens modal and blurs itself.
      modalOpen = true;
      trigger.blur();
    };
    focusSoon(() => trigger);
    await sleep(60);
    assert.equal(focusCalls, 1, "no retry re-focusing trigger behind modal");
  });
});

test("picker open is idempotent and uses scheduled focus", () => {
  const src = read("resources/js/components/ProductSearchInput.jsx");
  assert.ok(src.includes("scheduleSearchFocus({"));
  assert.ok(src.includes("if (isOpenRef.current) {"));
  assert.ok(src.includes("typedRef.current = true;"));
  assert.ok(!src.includes("setTimeout(() => {\n        searchRef.current?.focus();"));
});

test("global product search modal uses scheduled focus too", () => {
  const src = read("resources/js/components/ProductSearchModal.jsx");
  assert.ok(src.includes("scheduleSearchFocus({"));
});
