import test from "node:test";
import assert from "node:assert/strict";
import { createManagedPoller } from "../../resources/js/utils/pollingLifecycle.js";

function createMockDocument(initialHidden = false) {
  const listeners = new Map();
  return {
    hidden: initialHidden,
    addEventListener(event, handler) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(handler);
    },
    removeEventListener(event, handler) {
      listeners.get(event)?.delete(handler);
    },
    dispatchVisibilityChange(nextHidden) {
      this.hidden = nextHidden;
      for (const handler of listeners.get("visibilitychange") || []) {
        handler();
      }
    },
    listenerCount(event) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("single-flight overlap prevention blocks duplicate background runs while inFlight", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const doc = createMockDocument(false);
  let calls = 0;
  const firstRun = deferred();

  const poller = createManagedPoller({
    baseIntervalMs: 1000,
    doc,
    task: async () => {
      calls += 1;
      if (calls === 1) await firstRun.promise;
      return true;
    },
  });

  poller.start();
  assert.equal(calls, 1);
  assert.equal(poller.getState().inFlight, true);

  // Advance past baseIntervalMs and toggle visibility; still must not overlap
  t.mock.timers.tick(1500);
  doc.dispatchVisibilityChange(true);
  doc.dispatchVisibilityChange(false);
  assert.equal(calls, 1);

  firstRun.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.getState().inFlight, false);

  poller.stop();
});

test("failure releases inFlight and polling recovers on subsequent run", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const doc = createMockDocument(false);
  let attempt = 0;

  const poller = createManagedPoller({
    baseIntervalMs: 1000,
    maxBackoffMs: 4000,
    doc,
    task: async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("Transient failure");
      }
      return true;
    },
  });

  poller.start();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(poller.getState().inFlight, false);
  assert.equal(poller.getState().failureCount, 1);
  assert.equal(poller.getState().nextDelayMs, 2000);

  // Should not fire at 1000ms due to backoff
  t.mock.timers.tick(1000);
  assert.equal(attempt, 1);

  // Fires at 2000ms
  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(attempt, 2);
  assert.equal(poller.getState().failureCount, 0);
  assert.equal(poller.getState().nextDelayMs, 1000);

  poller.stop();
});

test("stop() aborts in-flight controller, removes listener, and invalidates isCurrent", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const doc = createMockDocument(false);
  const pending = deferred();
  let capturedSignal = null;
  let capturedIsCurrent = null;

  const poller = createManagedPoller({
    baseIntervalMs: 1000,
    doc,
    task: async ({ signal, isCurrent }) => {
      capturedSignal = signal;
      capturedIsCurrent = isCurrent;
      await pending.promise;
      return true;
    },
  });

  poller.start();
  assert.equal(doc.listenerCount("visibilitychange"), 1);
  assert.equal(capturedSignal.aborted, false);
  assert.equal(capturedIsCurrent(), true);

  poller.stop();

  assert.equal(poller.getState().disposed, true);
  assert.equal(doc.listenerCount("visibilitychange"), 0);
  assert.equal(capturedSignal.aborted, true);
  assert.equal(capturedIsCurrent(), false);

  pending.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(capturedIsCurrent(), false);
});

test("out-of-order manual triggerNow aborts older request and prevents stale overwrite", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const doc = createMockDocument(false);
  const run1 = deferred();
  const run2 = deferred();
  const contexts = [];

  const poller = createManagedPoller({
    baseIntervalMs: 5000,
    doc,
    task: async (ctx) => {
      contexts.push(ctx);
      if (contexts.length === 1) {
        await run1.promise;
      } else {
        await run2.promise;
      }
      return true;
    },
  });

  poller.start();
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].isCurrent(), true);

  const manualPromise = poller.triggerNow();
  assert.equal(contexts.length, 2);
  assert.equal(contexts[0].signal.aborted, true);
  assert.equal(contexts[0].isCurrent(), false);
  assert.equal(contexts[1].isManual, true);
  assert.equal(contexts[1].isCurrent(), true);

  // Newer request finishes first
  run2.resolve();
  await manualPromise;
  assert.equal(poller.getState().inFlight, false);

  // Older request resolves later — must still be stale
  run1.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(contexts[0].isCurrent(), false);
  assert.equal(poller.getState().inFlight, false);

  poller.stop();
});

test("hidden tab pauses polling and returning to visible resumes without duplicate loops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const doc = createMockDocument(true);
  let calls = 0;

  const poller = createManagedPoller({
    baseIntervalMs: 1000,
    pauseWhenHidden: true,
    doc,
    task: async () => {
      calls += 1;
      return true;
    },
  });

  // Started while hidden -> no immediate run
  poller.start();
  assert.equal(calls, 0);

  t.mock.timers.tick(5000);
  assert.equal(calls, 0);

  // Tab becomes visible -> runs once and schedules next
  doc.dispatchVisibilityChange(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);

  // Hide again before next interval fires -> cancels scheduled timer
  t.mock.timers.tick(400);
  doc.dispatchVisibilityChange(true);
  t.mock.timers.tick(3000);
  assert.equal(calls, 1);

  // Return after > baseIntervalMs -> runs once immediately, no duplicate loop
  doc.dispatchVisibilityChange(false);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 2);

  t.mock.timers.tick(1000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 3);

  poller.stop();
});

test("bounded exponential backoff scales by 2^failureCount up to maxBackoffMs and resets on success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const doc = createMockDocument(false);
  let failNext = true;

  const poller = createManagedPoller({
    baseIntervalMs: 1000,
    maxBackoffMs: 4000,
    doc,
    task: async () => !failNext,
  });

  poller.start();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.getState().failureCount, 1);
  assert.equal(poller.getState().nextDelayMs, 2000);

  t.mock.timers.tick(2000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.getState().failureCount, 2);
  assert.equal(poller.getState().nextDelayMs, 4000);

  t.mock.timers.tick(4000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.getState().failureCount, 3);
  assert.equal(poller.getState().nextDelayMs, 4000); // capped at maxBackoffMs

  failNext = false;
  t.mock.timers.tick(4000);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.getState().failureCount, 0);
  assert.equal(poller.getState().nextDelayMs, 1000);

  poller.stop();
});

test("manual triggerNow is not blocked by backoff or background inFlight", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const doc = createMockDocument(false);
  let calls = 0;
  let blockSecond = deferred();

  const poller = createManagedPoller({
    baseIntervalMs: 1000,
    maxBackoffMs: 8000,
    doc,
    task: async ({ isManual }) => {
      calls += 1;
      if (calls === 1) return false; // trigger backoff
      if (calls === 2 && !isManual) {
        await blockSecond.promise;
      }
      return true;
    },
  });

  poller.start();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(poller.getState().failureCount, 1);
  assert.equal(poller.getState().nextDelayMs, 2000);

  // Trigger second (background) run at 2000ms which stays inFlight
  t.mock.timers.tick(2000);
  assert.equal(calls, 2);
  assert.equal(poller.getState().inFlight, true);

  // Manual triggerNow bypasses inFlight and backoff immediately
  await poller.triggerNow();
  assert.equal(calls, 3);
  assert.equal(poller.getState().failureCount, 0);
  assert.equal(poller.getState().nextDelayMs, 1000);

  blockSecond.resolve();
  poller.stop();
});
