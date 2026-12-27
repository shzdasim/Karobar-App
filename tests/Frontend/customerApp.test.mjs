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
  linePriceWarning, CUSTOMER_APP_DEFAULTS, isPrescriptionHold,
  statusLabel, orderTimeline, lineUnits,
  parseMerchandising, buildMerchandisingPayload, moveListItem,
  parseDeliverySettings, buildDeliverySettingsPayload, orderTotals,
  emptyMerchandisingBanner, CUSTOMER_APP_MAX_BANNERS,
} from "../../resources/js/utils/customerApp.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

test("settings parse: OFF by default, 0/1 bools, effective branding kept", () => {
  const empty = parseCustomerAppSettings({});
  assert.equal(empty.ordering_enabled, false);
  // No hardcoded delivery charges in the frontend: until the API
  // answers, fee/threshold/minimum are undefined (fields show blank).
  for (const f of ["delivery_fee", "free_delivery_above", "min_order"]) {
    assert.equal(empty[f], undefined, `${f} has no hardcoded default`);
    assert.ok(!(f in CUSTOMER_APP_DEFAULTS), `${f} not in defaults`);
  }
  const parsed = parseCustomerAppSettings({
    ordering_enabled: 1, delivery_fee: "200",
    display_name: null,
    // Legacy exclusion fields from an old API row are dropped.
    rx_listed: 0, strict_rx_pickup_only: 1, excluded_category_ids: [3, 4],
    effective: { name: "City Pharmacy" },
  });
  assert.equal(parsed.ordering_enabled, true);
  assert.equal(parsed.delivery_fee, 200);
  assert.equal(parsed.display_name, "");
  for (const legacy of ["rx_listed", "strict_rx_pickup_only", "excluded_category_ids"]) {
    assert.ok(!(legacy in parsed), `${legacy} no longer a setting`);
    assert.ok(!(legacy in CUSTOMER_APP_DEFAULTS));
  }
  assert.equal(parsed.effective.name, "City Pharmacy");
});

test("settings payload: bools 0/1, blank branding null, blank number stays blank for 422", () => {
  const payload = buildCustomerAppSettingsPayload({
    ...parseCustomerAppSettings({ ordering_enabled: 1 }),
    display_name: "  City Pharmacy  ", tagline: "", delivery_fee: "",
    min_order: "300",
  });
  assert.equal(payload.ordering_enabled, 1);
  assert.equal(payload.display_name, "City Pharmacy");
  assert.equal(payload.tagline, null);
  // Delivery charges are NOT in the Settings payload (one home:
  // Online Orders -> App Content), like merchandising.
  for (const f of ["delivery_fee", "free_delivery_above", "min_order"]) {
    assert.ok(!(f in payload), `${f} excluded from Settings payload`);
  }
  for (const legacy of ["rx_listed", "strict_rx_pickup_only", "excluded_category_ids"]) {
    assert.ok(!(legacy in payload), `${legacy} never sent`);
  }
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
  // Narcotic hold: review/reject/cancel only, never accept/pack/deliver.
  assert.deepEqual(allowedOrderActions("received", "delivery", true),
    ["under_review", "rejected", "cancelled"]);
  assert.deepEqual(allowedOrderActions("accepted", "delivery", true), ["cancelled"]);
  assert.equal(isPrescriptionHold({ prescription_hold: true }), true);
  assert.equal(isPrescriptionHold({ flags: ["narcotic_prescription_hold"] }), true);
  assert.equal(isPrescriptionHold({ flags: ["first_order"] }), false);
  assert.match(flagLabel("narcotic_prescription_hold"), /HELD/);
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

test("Customer App configuration in Settings tab with permission gate (Malik 2026-12-27)", () => {
  const setting = read("resources/js/pages/Setting.jsx");
  assert.match(setting, /INCLUDE_CITY_CUSTOMER_APP = true/);
  assert.match(setting, /<CustomerAppSetting \/>/);
  const catalog = read("resources/js/components/settings/settingsCatalog.js");
  assert.match(catalog, /id: "customer-app", label: "Customer App"/);
  assert.match(catalog, /perms: \["customer_app\.settings"\]/);
  const online = read("resources/js/pages/CustomerApp/OnlineOrders.jsx");
  assert.doesNotMatch(online, /id: "customer-app", label: "Customer App"/);
  assert.match(online, /<SettingsGearLink tab="customer-app"/);
  assert.match(online, /navigate\("\/settings\?tab=customer-app"/);
  assert.match(online, /has\("customer_app\.settings"\)/);
  const card = read("resources/js/components/settings/CustomerAppSetting.jsx");
  assert.match(card, /Only narcotics require a prescription/);
  assert.match(card, /All medicines are listed/);
  assert.doesNotMatch(card, /never listed|Excluded categories|Strict Rx pickup|rx_listed|strict_rx_pickup_only|excluded_category_ids/);
  assert.match(card, /\/city-pharmacy-logo\.png/);
  assert.match(card, /\/api\/customer-app\/publish/);
  assert.match(card, /\/api\/customer-app\/blocklist/);
  assert.doesNotMatch(card, /TODO\(blocklist\)/);
  // No listing/exclusion toggle exists for any medicine class.
  assert.doesNotMatch(card, /(controlled|narcotic|prescription \(Rx\))[^<]{0,40}ToggleField|ToggleField[^>]{0,80}(controlled|narcotic)/i);
});

test("desk page separates channels; no wholesale conversion path", () => {
  const desk = read("resources/js/pages/CustomerApp/OnlineOrders.jsx");
  assert.match(desk, /\/city-pharmacy-logo\.png/);
  assert.match(desk, /channel=|channel,/);
  assert.match(desk, /Customer App · Retail/);
  assert.match(desk, /Booker · Wholesale/);
  assert.doesNotMatch(desk, /sale-invoices\/create\/wholesale/);
  const detail = read("resources/js/pages/CustomerApp/CustomerOrderDetail.jsx");
  assert.match(detail, /invoice-prefill/);
  assert.match(detail, /Move to Sale Invoice/);
  assert.doesNotMatch(detail, /sale-invoices\/create\/wholesale/);
  assert.match(detail, /prescription-view/);
  assert.match(detail, /Held — narcotic medicine, no prescription/);
  assert.match(detail, /prescription-refs/);
  assert.match(detail, /Narcotic — prescription required/);
  assert.doesNotMatch(detail, /strict_rx|Strict Rx/);
  assert.match(detail, /prescription-accept/);
});

test("nav entry always visible in Sales; badge from hook", () => {
  const nav = read("resources/js/utils/navigation.js");
  assert.match(nav, /name: "Online Orders"/);
  assert.match(nav, /\/online-orders/);
  const sidebar = read("resources/js/components/sidebar-templates/ClassicSidebar.jsx");
  assert.match(sidebar, /NAV_SECTIONS/);
  const hook = read("resources/js/hooks/useCustomerAppOrders.js");
  assert.match(hook, /CUSTOMER_APP_POLL_MS = 30000/);
  assert.match(hook, /currentWhatsAppSoundEnabled/);
  const routes = read("resources/js/routes/index.jsx");
  assert.match(routes, /path="\/online-orders"/);
});

test("desk channel cards: aria labels defined (no undefined ch ReferenceError)", () => {
  const desk = read("resources/js/pages/CustomerApp/OnlineOrders.jsx");
  assert.match(desk, /aria-label="Show Customer App orders awaiting action"/);
  assert.match(desk, /aria-label="Show Booker orders awaiting action"/);
  assert.doesNotMatch(desk, /\$\{ch ===/);
});

test("stage labels + timeline: Received -> Packed -> Dispatched -> Delivered", () => {
  assert.equal(statusLabel("invoiced"), "Invoice Generated / Packed");
  assert.equal(statusLabel("dispatched"), "Dispatched");
  const at = (status, fulfilment = "delivery") =>
    orderTimeline({ status, fulfilment }).map((s) => s.state);
  assert.deepEqual(at("received"), ["current", "upcoming", "upcoming", "upcoming"]);
  assert.deepEqual(at("invoiced"), ["done", "current", "upcoming", "upcoming"]);
  assert.deepEqual(at("dispatched"), ["done", "done", "current", "upcoming"]);
  assert.deepEqual(at("delivered"), ["done", "done", "done", "current"]);
  // Pickup skips Dispatched.
  const pickup = orderTimeline({ status: "invoiced", fulfilment: "pickup" });
  assert.equal(pickup.length, 3);
  assert.match(pickup[1].label, /Ready for Pickup/);
  assert.deepEqual(at("cancelled"), ["done", "upcoming", "upcoming", "upcoming"]);
});

test("lineUnits: pack line shows units + unit price + subtotal", () => {
  const pack = lineUnits({
    sell_kind: "pack", qty: 5, pack_size: 30, price: 395, line_state: "pending",
  });
  assert.equal(pack.units, 150);
  assert.equal(Math.round(pack.unitPrice * 100) / 100, 13.17);
  assert.equal(pack.subtotal, 1975);
  assert.match(pack.packNote, /5 packs × 30/);
  const unit = lineUnits({
    sell_kind: "unit", qty: 20, pack_size: 1, price: 217.71, line_state: "pending",
  });
  assert.equal(unit.units, 20);
  assert.equal(unit.subtotal, 4354.2);
  const reduced = lineUnits({
    sell_kind: "unit", qty: 20, pack_size: 1, price: 100,
    line_state: "reduced", confirmed_qty: 7,
  });
  assert.equal(reduced.units, 7);
  assert.equal(lineUnits({
    sell_kind: "unit", qty: 3, price: 100, line_state: "unavailable",
  }).units, 0);
});

test("order detail is a full page route, not a popup", () => {
  const routes = read("resources/js/routes/index.jsx");
  assert.match(routes, /path="\/online-orders\/:id"/);
  const desk = read("resources/js/pages/CustomerApp/OnlineOrders.jsx");
  assert.match(desk, /navigate\(`\/online-orders\/\$\{id\}`\)/);
  assert.doesNotMatch(desk, /CustomerOrderDetail/);
  const detail = read("resources/js/pages/CustomerApp/CustomerOrderDetail.jsx");
  assert.doesNotMatch(detail, /role="dialog"|aria-modal/);
  assert.match(detail, /Qty \(Units\)/);
  assert.match(detail, /Mark Dispatched/);
  assert.match(detail, /Mark Delivered/);
  const form = read("resources/js/pages/SaleInvoice/SaleInvoiceRetailForm.jsx");
  assert.match(form, /customer_order_id/);
  assert.match(form, /Invoice Generated \/ Packed/);
});

test("merchandising parse: safe defaults, tolerant, unknown keys dropped", () => {
  assert.deepEqual(parseCustomerAppSettings({}).merchandising, { banners: [], promise_text: "", category_order: [],
      google_review_url: "", pharmacist_hours: "" });
  assert.deepEqual(parseMerchandising(null), { banners: [], promise_text: "", category_order: [],
      google_review_url: "", pharmacist_hours: "" });
  assert.deepEqual(parseMerchandising("junk"), { banners: [], promise_text: "", category_order: [],
      google_review_url: "", pharmacist_hours: "" });
  const parsed = parseMerchandising({
    banners: [
      { title: "Sale", subtitle: "Sub", percent_off: 10, category: "Vitamins", active: false, quantity: 5 },
      { title: "No percent", percent_off: null, category: null },
      "junk",
      ...Array.from({ length: 6 }, (_, i) => ({ title: `Extra ${i}` })),
    ],
    promise_text: "Fast delivery",
    category_order: ["Vitamins", "vitamins", " Baby Care ", "", 42],
  });
  assert.equal(parsed.banners.length, CUSTOMER_APP_MAX_BANNERS);
  assert.deepEqual(parsed.banners[0], {
    title: "Sale", subtitle: "Sub", percent_off: 10,
    category: "Vitamins", active: false,
  });
  assert.equal(parsed.banners[1].percent_off, "");
  assert.equal(parsed.banners[1].category, "");
  assert.equal(parsed.banners[1].active, true);
  assert.equal(parsed.promise_text, "Fast delivery");
  assert.deepEqual(parsed.category_order, ["Vitamins", "Baby Care"]);
});

test("merchandising payload: blanks become null, trims; settings payload EXCLUDES it", () => {
  const form = parseCustomerAppSettings({
    merchandising: {
      banners: [{ title: "  Sale ", subtitle: " Sub ", percent_off: "15", category: " Vitamins ", active: true }],
      promise_text: "  Fast  ",
      category_order: ["Vitamins"],
    },
  });
  form.merchandising.banners.push(emptyMerchandisingBanner());
  form.merchandising.banners[1].title = "Plain banner";
  // App Content saves { merchandising } alone from the Online Orders
  // page; the Settings payload must never carry it (stale Settings
  // form overwriting banners edited on the desk).
  assert.equal("merchandising" in buildCustomerAppSettingsPayload(form), false);
  assert.deepEqual(buildMerchandisingPayload(form.merchandising), {
    banners: [
      { title: "Sale", subtitle: "Sub", percent_off: 15, category: "Vitamins", active: true },
      { title: "Plain banner", subtitle: "", percent_off: null, category: null, active: true },
    ],
    promise_text: "Fast",
    category_order: ["Vitamins"],
    google_review_url: "",
    pharmacist_hours: "",
  });
  assert.deepEqual(buildMerchandisingPayload(undefined),
    { banners: [], promise_text: "", category_order: [],
      google_review_url: "", pharmacist_hours: "" });
});

test("moveListItem reorders banners/categories, edges are no-ops", () => {
  assert.deepEqual(moveListItem(["a", "b", "c"], 1, -1), ["b", "a", "c"]);
  assert.deepEqual(moveListItem(["a", "b", "c"], 1, 1), ["a", "c", "b"]);
  assert.deepEqual(moveListItem(["a", "b"], 0, -1), ["a", "b"]);
  assert.deepEqual(moveListItem(["a", "b"], 1, 1), ["a", "b"]);
  assert.deepEqual(moveListItem(null, 0, 1), []);
});

test("deals/coupons/app content live on Online Orders tabs, not Settings", () => {
  // Management sections exist once, in AppManagement.jsx.
  const mgmt = read("resources/js/pages/CustomerApp/AppManagement.jsx");
  assert.match(mgmt, /export function DealsSection/);
  assert.match(mgmt, /export function CouponsSection/);
  assert.match(mgmt, /export function AppContentSection/);
  assert.match(mgmt, /App Content — home screen banners & categories/);
  assert.match(mgmt, /Promise line \(optional\)/);
  assert.match(mgmt, /Add banner/);
  assert.match(mgmt, /Show this banner in the app/);
  assert.match(mgmt, /Category tile order/);
  assert.match(mgmt, /customer-app-category-names/);
  assert.match(mgmt, /aria-label=\{`Move banner/);
  assert.match(mgmt, /Publish catalogue now/);
  // App Content saves ONLY merchandising (server partial-patch).
  assert.match(mgmt, /merchandising: buildMerchandisingPayload\(merchandising\)/);
  assert.match(mgmt, /Save app content/);
  // Settings keeps true settings only + a pointer, no duplicate home.
  const card = read("resources/js/components/settings/CustomerAppSetting.jsx");
  assert.doesNotMatch(card, /DealsSection|CouponsSection|App home screen/);
  assert.doesNotMatch(card, /Add banner|Add a deal|Add a coupon/);
  assert.match(card, /Deals, coupons, app home content and delivery charges now live on the/);
  assert.match(card, /Publish catalogue now/);
  // Online Orders tabs: same gate as Settings had, roving tablist.
  const desk = read("resources/js/pages/CustomerApp/OnlineOrders.jsx");
  assert.match(desk, /label: "Orders"/);
  assert.match(desk, /label: "Deals"/);
  assert.match(desk, /label: "Coupons"/);
  assert.match(desk, /label: "App Content"/);
  assert.match(desk, /canManageApp = !permsLoading && has\("customer_app\.settings"\)/);
  assert.match(desk, /aria-label="Online Orders sections"/);
  assert.match(desk, /activeTab === "orders"/);
  const catalog = read("resources/js/components/settings/settingsCatalog.js");
  assert.match(catalog, /customer app online order ordering catalogue catalog publish delivery pickup/);
});

test("delivery charges: parse/payload round-trip, blanks stay blank, one home", () => {
  assert.deepEqual(parseDeliverySettings(null),
    { delivery_fee: "", free_delivery_above: "", min_order: "" });
  assert.deepEqual(
    parseDeliverySettings({ delivery_fee: "200", free_delivery_above: 0, min_order: null }),
    { delivery_fee: 200, free_delivery_above: 0, min_order: "" });
  assert.deepEqual(
    buildDeliverySettingsPayload({ delivery_fee: "200", free_delivery_above: "", min_order: 300, merchandising: {} }),
    { delivery_fee: 200, free_delivery_above: "", min_order: 300 });
  // Editable in App Content tab with Save + Publish workflow...
  const mgmt = read("resources/js/pages/CustomerApp/AppManagement.jsx");
  assert.match(mgmt, /Delivery charges/);
  assert.match(mgmt, /label="Delivery fee \(Rs\.\)"/);
  assert.match(mgmt, /label="Minimum order \(Rs\.\)"/);
  assert.match(mgmt, /label="Free delivery above \(Rs\.\)"/);
  assert.match(mgmt, /Save delivery charges/);
  assert.match(mgmt, /buildDeliverySettingsPayload\(delivery\)/);
  // ...and removed from Settings, which keeps only a pointer.
  const card = read("resources/js/components/settings/CustomerAppSetting.jsx");
  assert.doesNotMatch(card, /label="Delivery fee|label="Free delivery above|label="Minimum order/);
  assert.match(card, /App Content tab → Delivery charges/);
});

test("orderTotals: invoiced shows invoice_total + discount, else confirmed", () => {
  assert.deepEqual(orderTotals({ confirmed_total: 1000 }),
    { invoiced: false, invoiceTotal: null, discountAmount: 0, displayTotal: 1000 });
  assert.deepEqual(
    orderTotals({ confirmed_total: 1000, invoice_total: 850, discount_amount: 150 }),
    { invoiced: true, invoiceTotal: 850, discountAmount: 150, displayTotal: 850 });
  // Zero/absent discount and garbage invoice_total never invent money.
  assert.equal(orderTotals({ invoice_total: 850, discount_amount: 0 }).discountAmount, 0);
  assert.equal(orderTotals({ confirmed_total: 5, invoice_total: "junk" }).invoiced, false);
  const detail = read("resources/js/pages/CustomerApp/CustomerOrderDetail.jsx");
  assert.match(detail, /Customer confirmed received/);
  assert.match(detail, /customer_received_at/);
  assert.match(detail, /Invoice discount/);
  assert.match(detail, /Invoice Total/);
  assert.equal(
    orderTimeline({ status: "delivered", customer_received_at: "2026-12-19T10:00:00Z" }).at(-1).at,
    "2026-12-19T10:00:00Z");
});

test("shop PC 24/7: defaults ON, payload carries toggles + alert phone, checklist shown", () => {
  const form = parseCustomerAppSettings({});
  assert.equal(form.keep_shop_pc_on_24_7, true);
  assert.equal(form.order_alert_whatsapp_enabled, true);
  assert.equal(form.order_alert_whatsapp_phone, "");
  const payload = buildCustomerAppSettingsPayload({
    ...form, keep_shop_pc_on_24_7: false,
    order_alert_whatsapp_phone: "0300 1112223",
  });
  assert.equal(payload.keep_shop_pc_on_24_7, 0);
  assert.equal(payload.order_alert_whatsapp_enabled, 1);
  assert.equal(payload.order_alert_whatsapp_phone, "0300 1112223");
  const card = read("resources/js/components/settings/CustomerAppSetting.jsx");
  assert.match(card, /Shop PC on 24\/7/);
  assert.match(card, /Sleep: Never/);
  assert.match(card, /Restore on AC power loss/);
  assert.match(card, /WhatsApp alert on new order/);
});
