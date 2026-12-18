import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const ios = read("resources/js/components/WhatsAppIos.jsx");
const page = read("resources/js/pages/WhatsApp.jsx");
const popup = read("resources/js/components/WhatsAppPopup.jsx");
const inbox = read("resources/js/components/WhatsAppInbox.jsx");
const calls = read("resources/js/components/WhatsAppCallsStatus.jsx");
const tools = read("resources/js/components/WhatsAppToolsTab.jsx");
const settings = read("resources/js/components/WhatsAppSettingsTab.jsx");
const css = read("resources/css/app.css");

test("mobile navigation primitives exist", () => {
  for (const name of ["WaNavScreen", "WaTabPanel", "useWaPullRefresh", "useWaLongPress", "WaSheet", "WaActionSheet"]) {
    assert.match(ios, new RegExp(name), name);
  }
  assert.match(ios, /clientX - rect\.left > 28/); // edge swipe-back zone
  assert.match(ios, /onSwipeBack/);
  assert.match(css, /@keyframes waNavPush/);
  assert.match(css, /@keyframes waNavPop/);
  assert.match(css, /prefers-reduced-motion/);
  // A resting transform/will-change would trap fixed sheets inside panels.
  assert.doesNotMatch(css, /\.wa-nav-screen \{ will-change/);
});

test("tabs stay mounted and restore scroll on page and popup", () => {
  assert.match(page, /WaTabPanel/);
  assert.match(page, /visited/);
  assert.match(popup, /WaTabPanel/);
  assert.match(ios, /savedScrollRef\.current = e\.currentTarget\.scrollTop/);
});

test("inbox behaves like mobile: push thread, pull refresh, long press, composer", () => {
  assert.match(inbox, /whatsapp-thread-pane/);
  assert.match(inbox, /useWaPullRefresh\(async/);
  assert.match(inbox, /longPress/);
  assert.match(inbox, /composerRef\.current\.style\.height/);
  assert.match(inbox, /e\.key === "Escape"/);
  assert.match(inbox, /composerRef\.current\?\.focus\(\)/);
});

test("status viewer gestures and calls/tools pull refresh", () => {
  assert.match(calls, /data-paused/);
  assert.match(calls, /g.dx < -56/); // swipe next
  assert.match(calls, /g.dy > 90/); // swipe down close
  assert.match(calls, /useWaPullRefresh/);
  assert.match(tools, /useWaPullRefresh/);
});

test("settings is a navigation stack with subpages", () => {
  for (const id of ["profile", "communities", "account", "privacy", "chats", "notifications", "storage", "help", "linked"]) {
    assert.match(settings, new RegExp(`whatsapp-settings-subpage-\\$\\{id\\}|id: "${id}"`), id);
  }
  assert.match(settings, /whatsapp-settings-back/);
  assert.match(settings, /WaNavScreen/);
});
