// Perf Batch 5: single poller leader across tabs (audit M11).
import test from 'node:test';
import assert from 'node:assert/strict';
import { startLeaderPoll } from '../../resources/js/utils/pollerLeader.js';

// Fake BroadcastChannel bus: every channel hears the others, never itself.
function makeBus() {
  const channels = new Set();
  return (name) => {
    const ch = {
      name, onmessage: null,
      postMessage(msg) {
        for (const other of channels) {
          if (other !== ch && other.name === name) other.onmessage?.({ data: msg });
        }
      },
      close() { channels.delete(ch); },
    };
    channels.add(ch);
    return ch;
  };
}

// Fake Web Locks: exclusive, queued, released when callback returns.
function makeLocks() {
  const queues = new Map();
  return {
    request(name, cb) {
      return new Promise((resolve, reject) => {
        const q = queues.get(name) || [];
        q.push({ cb, resolve, reject });
        queues.set(name, q);
        if (q.length === 1) runNext(name);
      });
    },
  };
  async function runNext(name) {
    const q = queues.get(name);
    if (!q?.length) return;
    const { cb, resolve, reject } = q[0];
    try { resolve(await cb()); } catch (e) { reject(e); }
    q.shift();
    runNext(name);
  }
}

function makeDoc(hidden = false) {
  const listeners = {};
  return {
    hidden, listeners,
    addEventListener: (n, fn) => { listeners[n] = fn; },
    removeEventListener: (n) => { delete listeners[n]; },
    setHidden(v) { this.hidden = v; listeners.visibilitychange?.(); },
  };
}

const flush = () => new Promise((r) => setImmediate(r));

function harness({ tabs = 3, intervalMs = 10000, hiddenIntervalMs = 30000 } = {}) {
  let now = 0;
  const timers = [];
  const bus = makeBus();
  const locks = makeLocks();
  const state = { fetches: 0, applied: [] };
  const pollers = [];
  const docs = [];
  for (let i = 0; i < tabs; i++) {
    const doc = makeDoc(false);
    docs.push(doc);
    const idx = i;
    pollers.push(startLeaderPoll(
      async () => ({ count: ++state.fetches }),
      intervalMs,
      {
        hiddenIntervalMs, key: 'test-badge', doc, locks,
        channelFactory: bus,
        apply: (r) => state.applied.push([idx, r.count]),
        setIntervalFn: (cb, ms) => { const t = { cb, ms, cleared: false }; timers.push(t); return t; },
        clearIntervalFn: (t) => { if (t) t.cleared = true; },
        nowFn: () => now,
      },
    ));
  }
  return {
    state, pollers, docs,
    advance(ms) { now += ms; },
    tickAll() { for (const t of timers) if (!t.cleared) t.cb(); },
    stopAll() { for (const p of pollers) p.stop(); },
  };
}

test('one leader polls, every tab applies the result', async () => {
  const h = harness({ tabs: 3 });
  await flush();
  assert.equal(h.state.fetches, 1); // not 3
  assert.deepEqual(h.state.applied.map((a) => a[0]).sort(), [0, 1, 2]);
  assert.equal(h.pollers.filter((p) => p.isLeader()).length, 1);
  h.advance(10000); h.tickAll(); await flush();
  assert.equal(h.state.fetches, 2);
  h.stopAll();
});

test('hidden leader still polls at visible cadence while a tab is visible', async () => {
  const h = harness({ tabs: 2 });
  await flush();
  assert.equal(h.state.fetches, 1);
  h.docs[0].setHidden(true); // leader hidden, follower visible
  // Two ticks: the first refreshes presence heartbeats (2s in real
  // life, so presence is never stale), the second is the poll tick.
  h.advance(10000); h.tickAll(); h.tickAll(); await flush();
  assert.equal(h.state.fetches, 2); // 10s cadence, not 30s heartbeat
  h.stopAll();
});

test('all tabs hidden: drops to the hidden heartbeat (Batch 2 timing)', async () => {
  const h = harness({ tabs: 2 });
  await flush();
  h.docs[0].setHidden(true);
  h.docs[1].setHidden(true);
  h.advance(10000); h.tickAll(); await flush();
  assert.equal(h.state.fetches, 1); // not due yet
  h.advance(20000); h.tickAll(); await flush();
  assert.equal(h.state.fetches, 2); // 30s heartbeat
  h.stopAll();
});

test('leader death: next tab takes over and polls at once', async () => {
  const h = harness({ tabs: 3 });
  await flush();
  assert.equal(h.state.fetches, 1);
  const leaderIdx = h.pollers.findIndex((p) => p.isLeader());
  h.pollers[leaderIdx].stop();
  await flush(); await flush();
  assert.equal(h.state.fetches, 2); // takeover poll, no interval wait
  assert.equal(h.pollers.filter((p) => p.isLeader()).length, 1);
  h.stopAll();
});

test('follower poll-request reaches the leader (event refresh)', async () => {
  const h = harness({ tabs: 2 });
  await flush();
  h.advance(5000);
  const follower = h.pollers.find((p) => !p.isLeader());
  follower.requestPoll();
  await flush();
  assert.equal(h.state.fetches, 2);
  h.stopAll();
});

test('no Web Locks / BroadcastChannel: per-tab fallback still polls', async () => {
  let fetches = 0;
  const applied = [];
  const doc = makeDoc(false);
  const timers = [];
  const p = startLeaderPoll(async () => ({ n: ++fetches }), 10000, {
    key: 'x', doc, locks: null, channelFactory: null,
    apply: (r) => applied.push(r.n),
    setIntervalFn: (cb, ms) => { const t = { cb, ms }; timers.push(t); return t; },
    clearIntervalFn: () => {},
    nowFn: () => 0,
  });
  await flush();
  assert.equal(fetches, 1);
  assert.deepEqual(applied, [1]);
  p.stop();
});
