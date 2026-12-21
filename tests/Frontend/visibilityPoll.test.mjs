// Perf Batch 2: visibility-aware polling cadence (audit Q9).
import test from 'node:test';
import assert from 'node:assert/strict';
import { pollDue, startVisibilityPoll } from '../../resources/js/utils/visibilityPoll.js';

test('pollDue: visible cadence unchanged', () => {
  assert.equal(pollDue({ now: 10000, lastRunAt: 0, hidden: false, intervalMs: 10000 }), true);
  assert.equal(pollDue({ now: 9999, lastRunAt: 0, hidden: false, intervalMs: 10000 }), false);
  assert.equal(pollDue({ now: 0, lastRunAt: null, hidden: false, intervalMs: 10000 }), true);
});

test('pollDue: hidden pauses when no heartbeat, slows when given one', () => {
  assert.equal(pollDue({ now: 999999, lastRunAt: 0, hidden: true, intervalMs: 30000 }), false);
  assert.equal(pollDue({
    now: 29999, lastRunAt: 0, hidden: true, intervalMs: 10000, hiddenIntervalMs: 30000,
  }), false);
  assert.equal(pollDue({
    now: 30000, lastRunAt: 0, hidden: true, intervalMs: 10000, hiddenIntervalMs: 30000,
  }), true);
});

test('startVisibilityPoll: hidden ticks make no calls, visible return refreshes at once', () => {
  let now = 0;
  let tick = null;
  const listeners = {};
  const doc = {
    hidden: false,
    addEventListener: (name, fn) => { listeners[name] = fn; },
    removeEventListener: (name) => { delete listeners[name]; },
  };
  let calls = 0;
  const stop = startVisibilityPoll(() => { calls++; }, 30000, {
    doc,
    nowFn: () => now,
    setIntervalFn: (cb) => { tick = cb; return 1; },
    clearIntervalFn: () => {},
  });

  now = 30000; tick();
  assert.equal(calls, 1, 'visible interval runs');

  doc.hidden = true;
  now = 60000; tick();
  now = 90000; tick();
  now = 3600000; tick();
  assert.equal(calls, 1, 'hidden: zero requests however long');

  doc.hidden = false;
  listeners.visibilitychange();
  assert.equal(calls, 2, 'return to visible refreshes immediately');

  listeners.visibilitychange();
  assert.equal(calls, 2, 'duplicate visibility event does not double-run');

  stop();
  now += 30000; tick();
  assert.equal(calls, 2, 'stopped poll never runs');
});

test('startVisibilityPoll: hidden heartbeat keeps alerts arriving, slower', () => {
  let now = 0;
  let tick = null;
  const doc = {
    hidden: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  let calls = 0;
  const stop = startVisibilityPoll(() => { calls++; }, 10000, {
    hiddenIntervalMs: 30000,
    doc,
    nowFn: () => now,
    setIntervalFn: (cb) => { tick = cb; return 1; },
    clearIntervalFn: () => {},
  });
  now = 10000; tick();
  assert.equal(calls, 0, 'not at visible cadence while hidden');
  now = 30000; tick();
  assert.equal(calls, 1, 'heartbeat at 30s while hidden');
  now = 60000; tick();
  assert.equal(calls, 2);
  stop();
});
