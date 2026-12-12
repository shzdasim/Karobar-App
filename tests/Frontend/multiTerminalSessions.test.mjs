// Multi-terminal Phase 0.2 session UI pins: login presents a device label,
// the Server Dashboard sessions list shows device/IP/terminal with a
// per-user "Log out everywhere" action, and the Topbar user menu offers
// self log-out-everywhere. Source-contract tests (no DOM harness in this
// repo); behaviour is proven by server/tests/multi-terminal-phase0.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readSrc = (rel) =>
  fs.readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('login presents a device label for the per-device session', () => {
  const src = readSrc('resources/js/pages/Login.jsx');
  assert.match(src, /device_label/);
});

test('server dashboard sessions show device, IP, terminal and log-out-everywhere', () => {
  const src = readSrc('resources/js/pages/ServerDashboard.jsx');
  assert.match(src, /device_label/);
  assert.match(src, /last_ip/);
  assert.match(src, /terminal_id/);
  assert.match(src, /Log out everywhere/);
  assert.match(src, /\/api\/server\/users\/\$\{userId\}\/logout-everywhere/);
});

test('topbar user menu offers self log-out-everywhere', () => {
  const src = readSrc('resources/js/components/Topbar.jsx');
  assert.match(src, /Log out everywhere/);
  assert.match(src, /\/api\/logout-everywhere/);
});
