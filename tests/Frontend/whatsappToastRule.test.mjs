// Phase 1D sub-task B — WhatsApp toast rule + POS freshness cache rules.
//
// Toast rule: badge on every terminal; toast/desktop default ON on the
// server PC / standalone / browser, OFF on a paired counter terminal;
// per-device localStorage toggle overrides either way.
// Freshness: product/stock/price GETs are never served from the axios
// in-memory cache (TTL 0 = pass straight through, no in-flight sharing).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  WHATSAPP_TOAST_STORAGE_KEY,
  isCounterTerminal,
  decideWhatsAppNotification,
  resolveWhatsAppToastEnabled,
  readStoredWhatsAppToastToggle,
  writeStoredWhatsAppToastToggle,
  currentWhatsAppToastEnabled,
} from '../../resources/js/utils/whatsappToastRule.js';
import {
  getCacheTtlForUrl,
  isFreshnessCriticalUrl,
} from '../../resources/js/context/axiosSetup.js';

const fakeStorage = (initial = {}) => {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    map,
  };
};

test('toast default: server/standalone/browser ON, counter terminal OFF', () => {
  assert.equal(resolveWhatsAppToastEnabled({ counterTerminal: false }), true);
  assert.equal(resolveWhatsAppToastEnabled({ counterTerminal: true }), false);
  assert.equal(decideWhatsAppNotification({ counterTerminal: false }).source, 'default-server-on');
  assert.equal(
    decideWhatsAppNotification({ counterTerminal: true }).source,
    'default-counter-terminal-off'
  );
});

test('badge is unconditional in every combination', () => {
  for (const counterTerminal of [false, true]) {
    for (const stored of [null, 'on', 'off', 'garbage']) {
      assert.equal(decideWhatsAppNotification({ counterTerminal, stored }).badge, true);
    }
  }
});

test('per-device toggle overrides the default both ways', () => {
  // Counter opts in.
  const counterOn = decideWhatsAppNotification({ counterTerminal: true, stored: 'on' });
  assert.equal(counterOn.toast, true);
  assert.equal(counterOn.desktop, true);
  assert.equal(counterOn.source, 'per-device-toggle');
  // Server PC opts out.
  const serverOff = decideWhatsAppNotification({ counterTerminal: false, stored: 'off' });
  assert.equal(serverOff.toast, false);
  assert.equal(serverOff.desktop, false);
  // Garbage stored value = no override.
  assert.equal(resolveWhatsAppToastEnabled({ counterTerminal: true, stored: 'yes' }), false);
  assert.equal(resolveWhatsAppToastEnabled({ counterTerminal: false, stored: '' }), true);
});

test('counter detection reads only the boolean bridge flag', () => {
  assert.equal(isCounterTerminal({ karobarTerminalInfo: { isCounterTerminal: true } }), true);
  assert.equal(isCounterTerminal({ karobarTerminalInfo: { isCounterTerminal: false } }), false);
  assert.equal(isCounterTerminal({}), false);
  assert.equal(isCounterTerminal(undefined), false);
  // Truthy-but-not-true must not flip a server PC into counter mode.
  assert.equal(isCounterTerminal({ karobarTerminalInfo: { isCounterTerminal: 'true' } }), false);
});

test('toggle persists in localStorage and is read back fresh', () => {
  const storage = fakeStorage();
  const counterWin = { karobarTerminalInfo: { isCounterTerminal: true } };
  assert.equal(currentWhatsAppToastEnabled({ win: counterWin, storage }), false);
  assert.equal(writeStoredWhatsAppToastToggle(true, storage), true);
  assert.equal(storage.map.get(WHATSAPP_TOAST_STORAGE_KEY), 'on');
  assert.equal(readStoredWhatsAppToastToggle(storage), 'on');
  assert.equal(currentWhatsAppToastEnabled({ win: counterWin, storage }), true);
  writeStoredWhatsAppToastToggle(false, storage);
  assert.equal(currentWhatsAppToastEnabled({ win: {}, storage }), false);
});

test('Topbar wiring: toast gated by the rule, badge count untouched', () => {
  const topbar = fs.readFileSync(
    new URL('../../resources/js/components/Topbar.jsx', import.meta.url),
    'utf8'
  );
  assert.match(topbar, /if \(!currentWhatsAppToastEnabled\(\)\) return;/);
  // Badge still renders straight from the shared unread count.
  assert.match(topbar, /whatsappUnreadCount > 0/);
  assert.match(topbar, /useWhatsAppUnread\(\{\s*onNewInbound: handleNewWhatsApp/);
  // Real toggle control in the user dropdown.
  assert.match(topbar, /WhatsApp alerts on this PC:/);
  assert.match(topbar, /aria-pressed=\{whatsappAlertsOn\}/);
});

test('freshness: stock/price GETs are never cached (TTL 0)', () => {
  const neverCached = [
    '/api/products/search?q=panadol&limit=30',
    '/api/products/search',
    '/api/products/123',
    '/api/products/123/batches?include_unbatched=1',
    '/api/products/available-quantity?product_id=123',
    '/api/products/by-ids',
    '/api/products',
    '/api/products?per_page=50',
    '/api/barcodes/scan?code=8964001234567',
    '/api/customers/7/whole-sale-prices',
    '/api/payments/available-credits?customer_id=7',
  ];
  for (const url of neverCached) {
    assert.equal(isFreshnessCriticalUrl(url), true, url);
    assert.equal(getCacheTtlForUrl(url), 0, url);
  }
});

test('freshness: session config keeps 60s, other GETs keep 5s burst cache', () => {
  assert.equal(getCacheTtlForUrl('/api/settings'), 60_000);
  assert.equal(getCacheTtlForUrl('/api/me'), 60_000);
  assert.equal(getCacheTtlForUrl('/api/license/status'), 60_000);
  assert.equal(getCacheTtlForUrl('/api/customers/search?limit=50'), 5_000);
  assert.equal(getCacheTtlForUrl('/api/accounts?active_only=1'), 5_000);
  // Non-API / malformed inputs never cache.
  assert.equal(getCacheTtlForUrl('/print/invoice/1'), 0);
  assert.equal(getCacheTtlForUrl(null), 0);
  assert.equal(isFreshnessCriticalUrl('/api/products-search'), false);
});

test('Inbox wiring: in-inbox arrival toast gated by the same rule', () => {
  const inbox = fs.readFileSync(
    new URL('../../resources/js/components/WhatsAppInbox.jsx', import.meta.url),
    'utf8'
  );
  assert.match(
    inbox,
    /import \{ currentWhatsAppToastEnabled \} from "@\/utils\/whatsappToastRule\.js";/
  );
  assert.match(inbox, /if \(toastOnArrival && currentWhatsAppToastEnabled\(\)\) \{/);
  // Watermarks advance before the gate, so a silenced counter never
  // re-toasts the same arrivals after toggling alerts back on.
  const watermarkAt = inbox.indexOf('watermarkRef.current = maxId;');
  const gateAt = inbox.indexOf('if (toastOnArrival && currentWhatsAppToastEnabled())');
  assert.ok(watermarkAt > -1 && gateAt > watermarkAt);
});
