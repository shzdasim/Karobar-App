import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  detectActiveModalKey,
  observeActiveModalContext,
} from "../../resources/js/utils/guideBotModalObserver.js";

test("detectActiveModalKey prefers O(1) data-modal attributes and never reads document.body.innerText", () => {
  let innerTextRead = false;
  const mockDoc = {
    body: {
      get innerText() {
        innerTextRead = true;
        return "Cash Register Detailed Report";
      },
    },
    querySelector(selector) {
      if (selector === "[data-modal='cash-drawer']") return { tagName: "DIV" };
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  assert.equal(detectActiveModalKey(mockDoc), "cash_drawer");
  assert.equal(innerTextRead, false);

  const accountsDoc = {
    body: {
      get innerText() {
        innerTextRead = true;
        return "";
      },
    },
    querySelector(selector) {
      if (selector === "[data-modal='accounts']") return { tagName: "DIV" };
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  assert.equal(detectActiveModalKey(accountsDoc), "accounts");
  assert.equal(innerTextRead, false);
});

test("detectActiveModalKey falls back to open dialog textContent without layout reflow", () => {
  const mockDoc = {
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [{ textContent: "Cash Register Summary and Detailed Report" }];
    },
  };
  assert.equal(detectActiveModalKey(mockDoc), "cash_drawer");

  const emptyDoc = {
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  assert.equal(detectActiveModalKey(emptyDoc), null);
});

test("observeActiveModalContext debounces mutations, suppresses unchanged emissions, and cleans up observer", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let currentModal = null;
  let observerCallback = null;
  let disconnected = false;
  const observedTargets = [];
  const emitted = [];

  class MockMutationObserver {
    constructor(cb) {
      observerCallback = cb;
    }
    observe(target, options) {
      observedTargets.push({ target, options });
    }
    disconnect() {
      disconnected = true;
    }
  }

  const mockDoc = {
    body: { nodeName: "BODY" },
    querySelector(selector) {
      if (currentModal === "cash_drawer" && selector === "[data-modal='cash-drawer']") {
        return { nodeName: "DIV" };
      }
      if (currentModal === "accounts" && selector === "[data-modal='accounts']") {
        return { nodeName: "DIV" };
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  const stop = observeActiveModalContext({
    doc: mockDoc,
    MutationObserverCtor: MockMutationObserver,
    debounceMs: 120,
    onChange: (key) => emitted.push(key),
  });

  // Initial synchronous evaluation
  assert.deepEqual(emitted, [null]);
  assert.equal(observedTargets.length, 1);

  // Unchanged mutation burst should not emit duplicate null
  observerCallback();
  observerCallback();
  t.mock.timers.tick(120);
  assert.deepEqual(emitted, [null]);

  // Modal opens -> debounced single emission
  currentModal = "cash_drawer";
  observerCallback();
  observerCallback();
  t.mock.timers.tick(119);
  assert.deepEqual(emitted, [null]);
  t.mock.timers.tick(1);
  assert.deepEqual(emitted, [null, "cash_drawer"]);

  // Cleanup disconnects observer and cancels pending timer
  currentModal = "accounts";
  observerCallback();
  stop();
  assert.equal(disconnected, true);
  t.mock.timers.tick(200);
  assert.deepEqual(emitted, [null, "cash_drawer"]);
});

test("Phase 6 lazy-mount & ErrorBoundary structural invariants are in place", () => {
  const root = path.resolve(process.cwd());
  const topbar = fs.readFileSync(path.join(root, "resources/js/components/Topbar.jsx"), "utf8");
  const barcodePos = fs.readFileSync(path.join(root, "resources/js/pages/SaleInvoice/BarcodePos.jsx"), "utf8");
  const routes = fs.readFileSync(path.join(root, "resources/js/routes/index.jsx"), "utf8");
  const guideBot = fs.readFileSync(path.join(root, "resources/js/components/FeatureGuideBot.jsx"), "utf8");

  // PageSearchModal is lazy-loaded in Topbar
  assert.match(topbar, /const PageSearchModal = lazy\(\(\) => import\("@\/components\/PageSearchModal\.jsx"\)\)/);

  // FeatureGuideBot is gated on hasOpenedGuideBot in both Topbar and BarcodePos
  assert.match(topbar, /hasOpenedGuideBot && !window\.karobarDesktop\?\.isNative/);
  assert.match(barcodePos, /hasOpenedGuideBot && !window\.karobarDesktop\?\.isNative/);

  // AppRoutes wraps Suspense with LazyErrorBoundary
  assert.match(routes, /<LazyErrorBoundary>\s*<Suspense fallback=\{<RouteFallback \/>\}>/);

  // FeatureGuideBot no longer polls document.body.innerText on a 1200ms interval
  assert.doesNotMatch(guideBot, /setInterval\(checkModals/);
  assert.doesNotMatch(guideBot, /document\.body\?\.innerText/);
  assert.match(guideBot, /observeActiveModalContext/);
});
