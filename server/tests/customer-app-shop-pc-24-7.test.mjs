// Shop PC live 24/7 (Malik 2026-12-19, instead of Oracle):
// WhatsApp new-order alert exactly-once + retry, keep-alive
// decisions, settings defaults. Mocks only — no live WhatsApp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const alert = require('../src/services/customerAppOrderAlert.js');
const settingsSvc = require('../src/services/customerAppSettings.js');
const { resolveKeepAlive, nextBackendRestart } = require('../../electron/keepAlive.cjs');

// Minimal order_requests fake honouring the claim/sent/error updates.
function fakePool() {
  const row = {
    id: 7, channel: 'customer_app', reference: 'CP-2026-0007',
    customer_name: 'Test Customer', customer_phone: '+923001234567',
    confirmed_total: 796, fulfilment: 'delivery',
    prescription_status: 'pending_review',
    whatsapp_alert_sent_at: null, whatsapp_alert_claimed_at: null,
    whatsapp_alert_last_attempt_at: null, whatsapp_alert_attempts: 0,
    whatsapp_alert_error: null,
    created_at: '2026-12-19 19:00:00',
  };
  return {
    row,
    async query(sql, params = []) {
      if (sql.includes('SET whatsapp_alert_claimed_at = ?')) {
        const [now, , , cutoff] = params;
        if (row.whatsapp_alert_sent_at) return [{ affectedRows: 0 }];
        if (row.whatsapp_alert_claimed_at
            && row.whatsapp_alert_claimed_at >= cutoff) {
          return [{ affectedRows: 0 }];
        }
        row.whatsapp_alert_claimed_at = now;
        row.whatsapp_alert_last_attempt_at = now;
        row.whatsapp_alert_attempts += 1;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SET whatsapp_alert_sent_at = ?')) {
        row.whatsapp_alert_sent_at = params[0];
        row.whatsapp_alert_error = null;
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SET whatsapp_alert_claimed_at = NULL')) {
        row.whatsapp_alert_claimed_at = null;
        row.whatsapp_alert_error = params[0];
        return [{ affectedRows: 1 }];
      }
      if (sql.includes('SELECT id FROM order_requests')) {
        const [attemptCutoff] = params;
        const eligible = !row.whatsapp_alert_sent_at
          && row.whatsapp_alert_attempts > 0
          && (!row.whatsapp_alert_last_attempt_at
            || row.whatsapp_alert_last_attempt_at < attemptCutoff);
        return [eligible ? [{ id: row.id }] : []];
      }
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

const baseDeps = (pool, sendImpl, nowMs) => ({
  getSettings: async () => ({
    order_alert_whatsapp_enabled: 1,
    order_alert_whatsapp_phone: null,
    effective: { whatsapp_phone: '+923009999999' },
  }),
  loadOrder: async () => ({
    order: pool.row,
    items: [{ product_name: 'LEXOTANIL TABLET 3MG', unit_quantity: 50, is_free: 0 }],
  }),
  sendWhatsAppMessage: sendImpl,
  now: () => nowMs,
});

test('alert: sends once to shop self-chat, replay never double-sends', async () => {
  const pool = fakePool();
  const sent = [];
  const deps = baseDeps(pool, async (args) => {
    sent.push(args); return { ok: true, status: 'sent' };
  }, Date.parse('2026-12-19T19:10:00'));
  const first = await alert.sendOrderAlert(pool, 7, deps);
  assert.equal(first.outcome, 'sent');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].phone, '+923009999999', 'blank phone = shop self-chat');
  assert.match(sent[0].message, /CP-2026-0007/);
  assert.match(sent[0].message, /Rs\. 796/);
  assert.match(sent[0].message, /HELD/);
  const replay = await alert.sendOrderAlert(pool, 7, deps);
  assert.equal(replay.outcome, 'already-sent-or-claimed');
  assert.equal(sent.length, 1, 'exactly once');
});

test('alert: WhatsApp down stamps error, supervisor retry sends after throttle', async () => {
  const pool = fakePool();
  let down = true;
  const t0 = Date.parse('2026-12-19T19:10:00');
  const deps = baseDeps(pool, async () => (down
    ? { ok: false, status: 'failed', message: 'WhatsApp not connected' }
    : { ok: true, status: 'sent' }), t0);
  const failed = await alert.sendOrderAlert(pool, 7, deps);
  assert.equal(failed.outcome, 'failed');
  assert.match(pool.row.whatsapp_alert_error, /not connected/);
  assert.equal(pool.row.whatsapp_alert_claimed_at, null, 'claim released');
  // Too soon: throttled, no retry blast.
  down = false;
  assert.deepEqual(await alert.retryPendingOrderAlerts(pool, deps), []);
  // After 5 minutes the supervisor retry delivers it.
  const later = { ...deps, now: () => t0 + 6 * 60 * 1000 };
  const retried = await alert.retryPendingOrderAlerts(pool, later);
  assert.equal(retried[0].outcome, 'sent');
  assert.ok(pool.row.whatsapp_alert_sent_at);
  assert.equal(pool.row.whatsapp_alert_error, null);
});

test('alert: disabled toggle and configured personal number honoured', async () => {
  const pool = fakePool();
  const off = await alert.sendOrderAlert(pool, 7, {
    ...baseDeps(pool, async () => ({ ok: true }), Date.now()),
    getSettings: async () => ({ order_alert_whatsapp_enabled: 0 }),
  });
  assert.equal(off.outcome, 'disabled');
  assert.equal(alert.resolveAlertPhone({
    order_alert_whatsapp_phone: '0300 1112223',
    effective: { whatsapp_phone: '+923009999999' },
  }), '0300 1112223');
});

test('keep-alive: defaults ON, sleep blocked only while ordering ON', () => {
  assert.deepEqual(resolveKeepAlive(null), {
    keepShopPcOn24_7: true, orderingEnabled: false,
    openAtLogin: true, preventSleep: false,
  });
  assert.equal(resolveKeepAlive(
    { keep_shop_pc_on_24_7: 1, ordering_enabled: 1 }).preventSleep, true);
  const off = resolveKeepAlive(
    { keep_shop_pc_on_24_7: 0, ordering_enabled: 1 });
  assert.equal(off.openAtLogin, false);
  assert.equal(off.preventSleep, false);
});

test('backend crash restart: backoff then circuit breaker', () => {
  assert.deepEqual(nextBackendRestart(0), { restart: true, delayMs: 2000 });
  assert.deepEqual(nextBackendRestart(4), { restart: true, delayMs: 32000 });
  assert.deepEqual(nextBackendRestart(5), { restart: false, delayMs: 0 });
});

test('settings: 24/7 + alert defaults ON, writable, phone nullable', () => {
  const normalized = settingsSvc.normalizeSettings({});
  assert.equal(normalized.keep_shop_pc_on_24_7, 1);
  assert.equal(normalized.order_alert_whatsapp_enabled, 1);
  assert.equal(normalized.order_alert_whatsapp_phone, null);
  const patch = settingsSvc.validatePatch({
    keep_shop_pc_on_24_7: 0, order_alert_whatsapp_phone: '0300 1112223',
  });
  assert.equal(patch.keep_shop_pc_on_24_7, 0);
  assert.equal(patch.order_alert_whatsapp_phone, '0300 1112223');
});
