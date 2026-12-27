import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const page = read("resources/js/pages/WhatsApp.jsx");
const ios = read("resources/js/components/WhatsAppIos.jsx");
const inbox = read("resources/js/components/WhatsAppInbox.jsx");
const calls = read("resources/js/components/WhatsAppCallsStatus.jsx");
const popup = read("resources/js/components/WhatsAppPopup.jsx");
const css = read("resources/css/app.css");

test("full page is an app-height shell with tab bar pinned at bottom", () => {
  assert.match(page, /wa-page-shell/);
  assert.match(css, /\.wa-page-shell \{[^}]*display:flex; flex-direction:column; height:calc\(100dvh/);
  assert.match(css, /\.wa-page-panel \{ flex:1 1 auto; min-height:0; overflow-y:auto/);
  assert.doesNotMatch(page, /max-h-\[calc\(100vh-190px\)\]/);
  assert.doesNotMatch(ios, /sticky bottom-4/); // floated mid-page on short content
  assert.match(ios, /wa-tabbar shrink-0/);
});

test("non-chats content is a centred column, chats inbox fills height", () => {
  assert.match(css, /\.wa-page-column \{[^}]*max-width:780px;[^}]*margin-inline:auto/);
  assert.equal((page.match(/wa-page-column/g) || []).length, 3); // updates/calls/tools; settings moved to Settings page
  assert.match(page, /whatsapp-page-chats" className="wa-page-panel overflow-hidden/);
  assert.match(inbox, /"min-h-0 h-full"/);
  assert.doesNotMatch(calls, /-mx-3/); // negative-margin full-bleed hack
});

test("popup keeps phone proportions", () => {
  assert.match(popup, /PANEL_WIDTH = 380/);
  assert.match(popup, /PANEL_MAX_HEIGHT = 640/);
});
