// Watcher service (headless) Settings panel (2026-12-19): lives in
// the Shop PC 24/7 section, status/actions via the desktop-shell IPC
// bridge window.karobarWatcher, absent bridge = plain
// "desktop shell update needed / fallback mode" with disabled
// buttons (no dummy controls).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const card = fs.readFileSync(
  path.join(ROOT, "resources/js/components/settings/CustomerAppSetting.jsx"),
  "utf8",
);

test("panel sits inside the Shop PC 24/7 section, before Fulfilment", () => {
  const section = card.indexOf('title="Shop PC on 24/7"');
  const panel = card.indexOf("<WatcherServicePanel");
  const fulfilment = card.indexOf('title="Fulfilment & money"');
  assert.ok(section > -1 && panel > section && panel < fulfilment);
  assert.match(card, /Watcher service \(headless\)/);
  assert.match(card, /data-watcher-service-panel/);
  // Attached state comes from connect-info, not guessed in the UI.
  assert.match(card, /connectInfo\?\.watcher_service\?\.attached/);
});

test("IPC bridge guarded: absent = desktop shell update needed / fallback mode", () => {
  assert.match(card, /window\.karobarWatcher/);
  assert.match(card, /typeof bridge\.getStatus === "function"/);
  assert.match(card, /Desktop shell update needed \/ fallback mode/);
  // Buttons disabled without a usable bridge — never dummy controls.
  // bridgeUsable also covers the patched-preload/old-shell case where
  // the bridge exists but main has no 'watcher:*' handler.
  assert.match(card, /disabled=\{!bridgeUsable \|\| Boolean\(busy\) \|\| disabled\}/);
  assert.match(card, /No handler registered for 'watcher:/);
});

test("Install/Start/Stop/Restart + logs tail viewer wired to the bridge", () => {
  for (const action of ["install", "start", "stop", "restart"]) {
    assert.match(card, new RegExp(`actionButton\\("${action}"`), action);
  }
  assert.match(card, /Promise\.race\(\[\s*b\[action\]\(\),/);
  assert.match(card, /210000/); // Working… bounded, never stuck
  assert.match(card, /getLogs/);
  assert.match(card, /slice\(-100\)/, "logs tail capped at latest 100 lines");
  assert.match(card, /Watcher logs \(latest/);
});

test("plain wording: Karobar can close, PC must stay on, one UAC prompt", () => {
  assert.match(card, /even when Karobar is closed/);
  assert.match(card, /You can close Karobar/);
  assert.match(card, /this PC must stay on/);
  assert.match(card, /one UAC/);
  assert.match(card, /Windows will ask for permission once/);
  // Stop warns what pauses; install confirms before the UAC prompt.
  assert.match(card, /OTP codes, app orders and order alerts pause/);
});
