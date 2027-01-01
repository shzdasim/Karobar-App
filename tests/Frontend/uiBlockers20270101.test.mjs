// UI blockers (2027-01-01): Urdu A4/thermal clipping, About/version
// + update control in Settings → Help, truthful "Live Store" label,
// Alt+K Recovery/Distribution search when the add-on is enabled.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { urduInvoiceHtml, urduStockHtml } from "../../resources/js/utils/urduPrint.js";
import { NAV_SECTIONS } from "../../resources/js/utils/navigation.js";
import {
  distributionNavSections, parseDistributionContext,
} from "../../resources/js/utils/distribution.js";
import { assignDepartments, searchBloom } from "../../resources/js/utils/focusPanel.js";
import {
  buildSettingsSearchIndex, searchSettings,
} from "../../resources/js/components/settings/settingsCatalog.js";

const require = createRequire(import.meta.url);
const { urduInvoicePrintHtml } = require("../../server/src/services/urduPrintHtml.js");
const readSrc = (rel) => fs.readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

const longSample = {
  shop: { name: "سٹی فارمیسی اینڈ ڈسٹری بیوشن سینٹر", address: "مین بازار، سلانوالی" },
  customer: { urdu_name: "محمد احمد فارمیسی اینڈ جنرل سٹور", town: "بھلوال" },
  invoice: {
    number: "INV-2027-000123", date: "2027-01-01",
    items: [{
      name: "Augmentin 625mg Tablets 2x7s (Co-Amoxiclav) Extra Long Pack",
      batch: "B12345", expiry: "12/2027",
      qty: 120, bonus: 12, rate: 1234.5, discount: 12345, amount: 135795,
    }],
    subtotal: 148140, discount: 12345, total: 135795,
    previous_balance: 125000, paid: 200000, to_collect: 60795,
  },
};

test("urdu invoice: content inside printable width on A4 + thermal, no clip geometry", () => {
  const a4 = urduInvoiceHtml({ ...longSample, paper: "a4", language: "both" });
  const t80 = urduInvoiceHtml({ ...longSample, paper: "thermal80", language: "both" });
  const t58 = urduInvoiceHtml({ ...longSample, paper: "thermal58", language: "both" });
  // Printable content widths (printGeometry contract), never paper-4mm.
  assert.ok(a4.includes(".sheet { width: 190mm"), "A4 sheet 190mm");
  assert.ok(t80.includes(".sheet { width: 68mm"), "thermal80 sheet 68mm");
  assert.ok(t58.includes(".sheet { width: 48mm"), "thermal58 sheet 48mm");
  for (const [label, html] of [["a4", a4], ["t80", t80], ["t58", t58]]) {
    assert.ok(!html.includes("width: 76mm") && !html.includes("width: 54mm"),
      `${label} no past-the-head sheet`);
    assert.ok(html.includes("table-layout: fixed"), `${label} fixed table`);
    assert.ok(html.includes("box-sizing: border-box"), `${label} border-box`);
    assert.ok(html.includes("max-width: 100%"), `${label} capped width`);
    assert.ok(html.includes("overflow-wrap: anywhere"), `${label} long names wrap`);
    // Nastaliq vertical room: tall line boxes, no 1.6 header squeeze.
    assert.ok(html.includes("line-height: 2.05"), `${label} body line-height`);
    assert.ok(html.includes("line-height: 1.9"), `${label} header line-height`);
    assert.ok(!html.includes("line-height: 1.6"), `${label} no clipped header`);
    // Fixed column shares sum to 100% so amounts keep their column.
    const cols = [...html.matchAll(/<col style="width:(\d+)%">/g)].map((m) => Number(m[1]));
    assert.equal(cols.length, 7, `${label} 7 invoice columns`);
    assert.equal(cols.reduce((a, b) => a + b, 0), 100, `${label} columns sum 100`);
    assert.ok(html.includes("Rs 135,795.00"), `${label} total unchanged`);
  }
  const stock = urduStockHtml({ shop: longSample.shop, rows: [{ name: "X".repeat(60), qty: 1, value: 5 }] });
  const stockCols = [...stock.matchAll(/<col style="width:(\d+)%">/g)].map((m) => Number(m[1]));
  assert.equal(stockCols.reduce((a, b) => a + b, 0), 100, "stock columns sum 100");
});

test("urdu server print mirror: same anti-clip geometry, totals unchanged", () => {
  const payload = {
    shop: { name: "City Pharmacy" },
    customer: { urdu_name: "گاہک", town_name: "Town" },
    invoice: { posted_number: "WS-1", date: "2027-01-01" },
    items: [{ product_name: "Augmentin 625mg Tablets Extra Long Pack Name", batch_number: "B1", quantity: 120, bonus: 12, price: 1234.5, sub_total: 135795 }],
    totals: { gross_amount: 148140, discount: 12345, tax_amount: 0, total: 135795, received: 200000, to_collect: 60795 },
  };
  const a4 = urduInvoicePrintHtml(payload, { language: "both", paper: "a4" });
  const thermal = urduInvoicePrintHtml(payload, { language: "both", paper: "thermal" });
  assert.ok(a4.includes(".sheet { width: 190mm"), "server A4 190mm");
  assert.ok(thermal.includes(".sheet { width: 68mm"), "server thermal 68mm");
  assert.ok(!thermal.includes("width: 76mm"), "server no 76mm sheet");
  for (const html of [a4, thermal]) {
    assert.ok(html.includes("table-layout: fixed"));
    assert.ok(html.includes("line-height: 2.05"));
    assert.ok(html.includes("Rs 135,795.00"), "total unchanged");
  }
});

test("about/version + update control lives in Settings → Help and is searchable", () => {
  const setting = readSrc("resources/js/pages/Setting.jsx");
  assert.ok(setting.includes("AboutSetting"), "About wired into Settings");
  assert.match(setting, /user-manual[\s\S]{0,200}<AboutSetting \/>/,
    "About renders on the Help tab");
  const about = readSrc("resources/js/components/settings/AboutSetting.jsx");
  assert.ok(about.includes('"/api/system/version"'), "reads real version");
  assert.ok(about.includes("current_version"), "shows version");
  assert.ok(about.includes("Check for updates"), "update button labelled");
  assert.ok(about.includes("karobar:check-updates"), "browser manual check event");
  assert.ok(about.includes("checkForUpdates"), "desktop shell check");
  // Electron bridge: preload exposes it, main handles it via the
  // same manual path as the app menu (no dead button on shop PC).
  const preload = readSrc("electron/shell/tab-preload.cjs");
  assert.ok(preload.includes("checkForUpdates") && preload.includes("updater:check"));
  const main = readSrc("electron/main.cjs");
  assert.ok(main.includes("ipcMain.handle('updater:check'"));
  assert.match(main, /updater:check', \(\) => triggerUpdateCheck\(true\)/);
  // Settings search finds it by layman words, landing on Help.
  const index = buildSettingsSearchIndex({});
  for (const q of ["about", "version", "check for updates", "update"]) {
    const hits = searchSettings(q, index);
    assert.ok(hits.some((h) => h.tab === "user-manual"),
      `settings search "${q}" -> Help tab`);
  }
});

test("dashboard Live Store label is truthful before load and on failure", () => {
  const src = readSrc("resources/js/pages/Dashboard.jsx");
  assert.ok(src.includes("data-dashboard-live-label"));
  assert.match(src,
    /loadError \? "Connection issue" : booted \? "Live Store" : "Loading store…"/,
    "Live Store only after booted data");
  assert.ok(!src.includes('{loadError ? "Connection issue" : "Live Store"}'),
    "old always-live label gone");
});

test("alt+k bloom: Recovery + Distribution searchable when enabled, absent in Retail", () => {
  const itemsFor = (mode, entitled) => assignDepartments(
    distributionNavSections(NAV_SECTIONS, parseDistributionContext({
      business_mode: mode, distribution_entitled: entitled,
    }))).flatMap((d) => d.items);
  for (const mode of ["both", "distribution"]) {
    const items = itemsFor(mode, true);
    assert.equal(searchBloom(items, "recovery")[0]?.path, "/distribution/recovery",
      `${mode}: recovery top hit`);
    assert.equal(searchBloom(items, "wasooli")[0]?.path, "/distribution/recovery",
      `${mode}: wasooli -> Recovery`);
    const distHits = searchBloom(items, "distribution", 12);
    assert.ok(distHits.some((i) => i.path === "/distribution/recovery"),
      `${mode}: "distribution" finds Recovery`);
    assert.ok(distHits.some((i) => i.path === "/distribution/supply"),
      `${mode}: "distribution" finds Supply/Gatepass`);
  }
  const retail = itemsFor("retail", false);
  assert.ok(!searchBloom(retail, "recovery", 12)
    .some((i) => i.path === "/distribution/recovery"), "retail: no Recovery teaser");
  // Sidebar bloom pool is every permitted item (not just the open
  // department), so Retail-focus in Both mode still finds Recovery.
  const sidebar = readSrc("resources/js/components/sidebar-templates/ClassicSidebar.jsx");
  assert.match(sidebar, /const pool = \[DASHBOARD_PIN, \.\.\.allItems\]/,
    "bloom pool spans departments");
});

test("alt+k page modal: distribution pages gated on hasDistribution, none missing", () => {
  const modal = readSrc("resources/js/components/PageSearchModal.jsx");
  assert.ok(modal.includes("hasDistribution"), "modal reads entitlement");
  assert.match(modal, /\.\.\.\(hasDistribution\s*\n?\s*\? \[/,
    "distribution entries spread only when enabled");
  for (const path of [
    "/distribution/towns", "/distribution/salesmen", "/distribution/companies",
    "/distribution/supply", "/distribution/schemes", "/distribution/recovery",
    "/distribution/claims", "/distribution/reports", "/distribution/excel-pack",
    "/distribution/start-empty", "/distribution/help",
  ]) {
    assert.ok(modal.includes(`path: "${path}"`), `modal has ${path}`);
  }
  assert.ok(modal.includes('name: "About & Updates"'), "modal finds About");
  assert.ok(modal.includes("[hasWholesale, hasDistribution]"), "memo deps include gate");
});
