// Prototype 3 counter dashboard (2026-12-17): big daily-action cards at
// the top of Dashboard, below the header and above the tabs/KPIs.
// Source-level pins (same style as uiLaneB.test.mjs): exact prototype
// labels/descriptions/routes, hero first card, responsive 4/2/1 grid,
// real <Link>s with visible keyboard focus, theme tokens only, and no
// fake numbers (expiry count is the real near-expiry metric, shown only
// after the overview loads; WhatsApp shows no invented unread count).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(
  new URL("../../resources/js/pages/Dashboard.jsx", import.meta.url),
  "utf8"
);

// The counterCards definition block only, so label/route order and
// wording are pinned without matching unrelated Dashboard copy.
const cardsStart = src.indexOf("const counterCards = [");
assert.ok(cardsStart >= 0, "counterCards definition exists");
const cardsBlock = src.slice(cardsStart, src.indexOf("\n  ];", cardsStart));

const EXPECTED = [
  ["Make a Bill", "Retail sale invoice — standard bill form.", "/sale-invoices/create/retail"],
  ["Wholesale Bill", "Credit bill for a shop customer.", "/sale-invoices/create/wholesale"],
  ["Receive Payment", "Customer udhar payment, cash/bank.", "/customer-ledger"],
  ["Add Purchase", "Supplier bill entry.", "/purchase-invoices/create"],
  ["Expiry Today", "check before selling.", "/batches"],
  ["Cash Drawer", "Open, count, close drawer.", "/finance?tab=cash-drawer"],
  ["WhatsApp", "Customer messages.", "/whatsapp"],
  ["Today's Profit", "Sale, cost and profit so far.", "/reports/financial?tab=net-profit"],
];

test("counter cards carry exact prototype labels, descriptions and routes, in order", () => {
  let lastIndex = -1;
  for (const [label, description, route] of EXPECTED) {
    assert.ok(cardsBlock.includes(`label: "${label}"`), `label ${label}`);
    assert.ok(cardsBlock.includes(description), `description for ${label}`);
    assert.ok(cardsBlock.includes(`to: "${route}"`), `route for ${label}`);
    const idx = cardsBlock.indexOf(`label: "${label}"`);
    assert.ok(idx > lastIndex, `${label} is in prototype order`);
    lastIndex = idx;
  }
  assert.equal((cardsBlock.match(/label: "/g) || []).length, 8, "exactly 8 cards");
});

test("Make a Bill is the hero first card and the only hero", () => {
  const firstCard = cardsBlock.slice(0, cardsBlock.indexOf("},", cardsBlock.indexOf("Make a Bill")));
  assert.ok(firstCard.includes('label: "Make a Bill"'));
  assert.ok(firstCard.includes("hero: true"));
  assert.equal((cardsBlock.match(/hero: true/g) || []).length, 1);
});

test("expiry count is the real near-expiry metric, gated on load; no fake numbers", () => {
  assert.ok(src.includes("Number(kpiMetrics.near_expiry)"));
  assert.match(cardsBlock, /booted\s*\?\s*`\$\{nearExpiryCount\} item/);
  assert.ok(cardsBlock.includes('"Check before selling."'), "no count before load");
  // Prototype mock numbers must never ship as real figures.
  assert.ok(!src.includes("37 items"), "no prototype 37-items mock");
  assert.ok(!/unread customer messages/.test(cardsBlock), "no invented WhatsApp unread count");
});

test("cards render as real links in a 4/2/1 grid above the tabs, with visible focus", () => {
  const navIdx = src.indexOf('aria-label="Daily actions"');
  const tabsIdx = src.indexOf("Control Bar: Tabs & Period Selector");
  assert.ok(navIdx >= 0 && tabsIdx > navIdx, "cards sit above tabs/KPIs");
  assert.ok(
    src.includes("grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4"),
    "responsive grid 1 / 2 / 4"
  );
  assert.ok(src.includes("to={card.to}"), "real react-router Link per card");
  assert.ok(
    src.includes("focus-visible:outline-2") &&
      src.includes("focus-visible:outline-[var(--workspace-accent)]"),
    "visible keyboard focus ring"
  );
});

test("card colours come from theme tokens, not prototype hex", () => {
  const renderStart = src.indexOf("Prototype 3: Daily-Action Counter Cards");
  const renderBlock = src.slice(renderStart, src.indexOf("Control Bar", renderStart));
  assert.ok(renderBlock.includes("var(--btn-primary-bg"), "hero uses primary pairing");
  assert.ok(renderBlock.includes("var(--btn-primary-ink"), "hero ink pairing");
  assert.ok(renderBlock.includes("text-[var(--workspace-ink)]"), "title token");
  assert.ok(renderBlock.includes("text-[var(--workspace-muted)]"), "description token");
  assert.ok(!/#0f766e|#ecfdf5|#64748b/i.test(renderBlock), "no hard-coded prototype colours");
});
