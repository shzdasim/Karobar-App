// Customer App frontend (Phase 1 Slice D): settings parse/payload,
// desk lifecycle guards, channel separation in source.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseCustomerAppSettings, buildCustomerAppSettingsPayload,
  apiErrorMessages, allowedOrderActions, channelMeta, flagLabel,
  linePriceWarning, CUSTOMER_APP_DEFAULTS,
} from "../../resources/js/utils/customerApp.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

test("settings parse: OFF by default, 0/1 bools, effective branding kept", () => {
  const empty = parseCustomerAppSettings({});
  assert.equal(empty.ordering_enabled, false);
  assert.equal(empty.delivery_fee, CUSTOMER_APP_DEFAULTS.delivery_fee);
  const parsed = parseCustomerAppSettings({
    ordering_enabled: 1, rx_listed: 0, delivery_fee: "200",
    display_name: null, excluded_category_ids: [3, "4", -1],
    effective: { name: "City Pharmacy" },
  });
  assert.equal(parsed.ordering_enabled, true);
  assert.equal(parsed.rx_listed, false);
  assert.equal(parsed.delivery_fee, 200);
  assert.equal(parsed.display_name, "");
  assert.deepEqual(parsed.excluded_category_ids, [3, 4]);
  assert.equal(parsed.effective.name, "City Pharmacy");
});

test("settings payload: bools 0/1, blank branding null, blank number stays blank for 422", () => {
  const payload = buildCustomerAppSettingsPayload({
    ...parseCustomerAppSettings({ ordering_enabled: 1 }),
    display_name: "  City Pharmacy  ", tagline: "", delivery_fee: "",
    min_order: "300", excluded_category_ids: [2],
  });
  assert.equal(payload.ordering_enabled, 1);
  assert.equal(payload.display_name, "City Pharmacy");
  assert.equal(payload.tagline, null);
  assert.equal(payload.delivery_fee, "");
  assert.equal(payload.min_order, 300);
  assert.deepEqual(payload.excluded_category_ids, [2]);
  assert.equal("effective" in payload, false);
});

test("api errors flatten 422s plainly", () => {
  const err = { response: { data: { errors: { delivery_fee: ["must be a number"] }, message: "invalid" } } };
  assert.deepEqual(apiErrorMessages(err), ["must be a number"]);
  assert.deepEqual(apiErrorMessages({ response: { data: { message: "Nope" } } }), ["Nope"]);
  assert.equal(apiErrorMessages(null, "fallback")[0], "fallback");
});

test("desk lifecycle mirrors server transitions; pickup never dispatches", () => {
  assert.deepEqual(allowedOrderActions("received", "delivery"),
    ["under_review", "accepted", "rejected", "cancelled"]);
  assert.deepEqual(allowedOrderActions("invoiced", "delivery"), ["dispatched", "delivered"]);
  assert.deepEqual(allowedOrderActions("invoiced", "pickup"), ["delivered"]);
  assert.deepEqual(allowedOrderActions("delivered", "delivery"), []);
  assert.deepEqual(allowedOrderActions("packing", "delivery"), ["cancelled"]);
});

test("channel meta is unmistakable retail vs wholesale", () => {
  assert.match(channelMeta("customer_app").label, /Customer App/);
  assert.equal(channelMeta("customer_app").kind, "Retail");
  assert.equal(channelMeta("booker").kind, "Wholesale");
  assert.equal(flagLabel("confirm_call_required"), "Confirm call required");
});

test("line price warning prefers seen-price diff", () => {
  assert.equal(linePriceWarning({ price_seen_diff: 10, price_diff: 5 }), "seen");
  assert.equal(linePriceWarning({ price_seen_diff: 0, price_diff: -5 }), "current");
  assert.equal(linePriceWarning({ price_seen_diff: null, price_diff: null }), null);
});

test("settings tab wired with permission gate and search keywords", () => {
  const setting = read("resources/js/pages/Setting.jsx");
  assert.match(setting, /id: "customer-app", label: "Customer App"/);
  assert.match(setting, /hasPerm\("customer_app\.settings"\)/);
  assert.match(setting, /<CustomerAppSetting \/>/);
  const card = read("resources/js/components/settings/CustomerAppSetting.jsx");
  assert.match(card, /Controlled medicines are never listed/);
  assert.match(card, /\/api\/customer-app\/publish/);
  assert.match(card, /\/api\/customer-app\/blocklist/);
  assert.doesNotMatch(card, /TODO\(blocklist\)/);
  // No toggle exists for controlled medicines.
  assert.doesNotMatch(card, /controlled[^<]{0,40}ToggleField|ToggleField[^>]{0,80}controlled/i);
});

test("desk page separates channels; no wholesale conversion path", () => {
  const desk = read("resources/js/pages/CustomerApp/OnlineOrders.jsx");
  assert.match(desk, /channel=|channel,/);
  assert.match(desk, /Customer App · Retail/);
  assert.match(desk, /Booker · Wholesale/);
  assert.doesNotMatch(desk, /sale-invoices\/create\/wholesale/);
  const detail = read("resources/js/pages/CustomerApp/CustomerOrderDetail.jsx");
  assert.match(detail, /convert-to-invoice/);
  assert.doesNotMatch(detail, /sale-invoices\/create\/wholesale/);
  assert.match(detail, /prescription-view/);
  assert.match(detail, /arrives with the relay \(Phase 2\)/);
});

test("nav entry hidden while ordering OFF; badge from hook", () => {
  const sidebar = read("resources/js/components/sidebar-templates/ClassicSidebar.jsx");
  assert.match(sidebar, /showOnlineOrders/);
  assert.match(sidebar, /\/online-orders/);
  const hook = read("resources/js/hooks/useCustomerAppOrders.js");
  assert.match(hook, /CUSTOMER_APP_POLL_MS = 30000/);
  assert.match(hook, /currentWhatsAppSoundEnabled/);
  const routes = read("resources/js/routes/index.jsx");
  assert.match(routes, /path="\/online-orders"/);
});
