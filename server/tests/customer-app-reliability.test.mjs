// Always-on reliability (2026-12-19): Firebase probe health,
// UNAUTHENTICATED teardown/reconnect/restart, stale-error clearing,
// catalogue auto-republish before the stale pause. Mock relay only —
// no live Firebase, no shop credentials.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.env.CUSTOMER_APP_RELAY = 'file';
const watcher = require('../src/services/customerAppWatcher.js');
const bookerFirebase = require('../src/services/bookerFirebase.js');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label) {
  for (let i = 0; i < 100; i += 1) {
    if (fn()) return;
    await wait(20);
  }
  throw new Error(`timed out: ${label}`);
}

function mockRelay(probeImpl) {
  return {
    kind: 'firebase',
    probeCalls: 0,
    async probeConnection() { this.probeCalls += 1; return probeImpl(this.probeCalls); },
    async watchPendingOrders() { return () => {}; },
    async watchPendingFeedback() { return () => {}; },
    async readOrderQueue() { return []; },
    async readFeedbackQueue() { return []; },
  };
}
const otpDeps = {
  db: { collection: () => ({ where: () => ({ onSnapshot: () => () => {} }) }) },
  auth: {},
  sendWhatsAppMessage: async () => ({ ok: true, status: 'sent' }),
};

after(() => watcher.stopCustomerAppWatcher());

test('probe: failure stamps degraded, success clears stale error + contact time', async () => {
  let fail = true;
  const relay = mockRelay(() => {
    if (fail) throw new Error('network down');
    return { ok: true };
  });
  await watcher.startCustomerAppWatcher({ relay, deps: { otp: otpDeps } });
  assert.equal(await watcher.probeFirebase(), false);
  let health = watcher.getWatcherHealth();
  assert.equal(health.firebase_state, 'degraded');
  assert.match(health.last_error, /health probe failed/);
  fail = false;
  assert.equal(await watcher.probeFirebase(), true);
  health = watcher.getWatcherHealth();
  assert.equal(health.firebase_state, 'healthy');
  assert.equal(health.last_error, null, 'stale error cleared on proven contact');
  assert.ok(health.last_successful_contact_at);
  assert.equal(health.otp.started, true, 'OTP health reported separately');
  watcher.stopCustomerAppWatcher({ keepSupervisor: true });
});

test('UNAUTHENTICATED: reconnect (re-read key) + restart listeners + probe healthy', async () => {
  let reconnects = 0;
  const relay = mockRelay((call) => {
    if (call === 1) {
      const e = new Error('16 UNAUTHENTICATED: Request had invalid authentication credentials');
      e.code = 16;
      throw e;
    }
    return { ok: true };
  });
  await watcher.startCustomerAppWatcher({
    relay,
    deps: {
      otp: otpDeps,
      authRecoveryDelayMs: 10,
      reconnectFirebase: async () => { reconnects += 1; },
    },
  });
  assert.equal(await watcher.probeFirebase(), false);
  assert.equal(watcher.getWatcherHealth().firebase_state, 'auth_failed');
  assert.match(watcher.getWatcherHealth().last_error, /Google rejected this computer's Firebase key/);
  await waitFor(() => reconnects === 1
    && watcher.getWatcherHealth().firebase_state === 'healthy',
  'auth recovery');
  assert.equal(watcher.isWatcherStarted(), true);
  assert.equal(watcher.getWatcherHealth().last_error, null);
  watcher.stopCustomerAppWatcher({ keepSupervisor: true });
});

test('catalogue auto-republish: stale + ordering on publishes; fresh/off does not', async () => {
  let publishes = 0;
  const publishCatalogue = async () => {
    publishes += 1;
    return { manifest: { product_count: 4895 } };
  };
  const stale = {
    ordering_enabled: true, stale_pause_hours: 12,
    last_published_at: '2026-12-18 09:14:00',
  };
  const now = Date.parse('2026-12-19T02:55:00Z');
  let r = await watcher.checkCatalogueFreshness({
    getSettings: async () => stale, publishCatalogue, now: () => now,
  });
  assert.equal(r.outcome, 'published');
  assert.equal(publishes, 1);
  assert.ok(watcher.getWatcherHealth().last_auto_publish_at);

  r = await watcher.checkCatalogueFreshness({
    getSettings: async () => ({ ...stale, last_published_at: '2026-12-19 02:00:00' }),
    publishCatalogue, now: () => now,
  });
  assert.equal(r.outcome, 'fresh');
  r = await watcher.checkCatalogueFreshness({
    getSettings: async () => ({ ...stale, ordering_enabled: false }),
    publishCatalogue, now: () => now,
  });
  assert.equal(r.outcome, 'ordering-off');
  assert.equal(publishes, 1, 'no publish when fresh or ordering off');
});

test('bookerFirebase probe: unauthenticated classified, success stamps contact', async () => {
  const unauthDb = {
    collection: () => ({
      doc: () => ({
        set: async () => {
          const e = new Error('16 UNAUTHENTICATED: invalid authentication credentials');
          e.code = 16;
          throw e;
        },
      }),
    }),
  };
  await assert.rejects(bookerFirebase.probeConnection(unauthDb), /UNAUTHENTICATED/);
  assert.equal(bookerFirebase.getFirebaseHealth().state, 'auth_failed');
  const okDb = {
    collection: () => ({
      doc: () => ({
        set: async () => {},
        get: async () => ({ exists: true }),
      }),
    }),
  };
  const result = await bookerFirebase.probeConnection(okDb);
  assert.equal(result.ok, true);
  const health = bookerFirebase.getFirebaseHealth();
  assert.equal(health.state, 'healthy');
  assert.ok(health.last_successful_contact_at);
  assert.equal(health.last_auth_error, null);
});
