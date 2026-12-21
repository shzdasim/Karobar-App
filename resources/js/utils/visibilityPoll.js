// visibilityPoll — Perf Batch 2 (2026-12-20 audit Q9): background
// pollers must not burn requests while nobody can see the tab.
//
// Every Electron tab is a full SPA with its own Topbar/sidebar
// pollers, and none of them checked document.hidden: an idle tab
// behind the active one polled exactly like the visible one, and a
// minimized window polled all night. This helper is the one place
// that decides cadence:
//
// - visible: run every intervalMs (unchanged behaviour);
// - hidden: run every hiddenIntervalMs when given (slow heartbeat —
//   WhatsApp/order alerts still arrive, just less often), or not at
//   all when hiddenIntervalMs is null (badge/list freshness nobody
//   can see);
// - becoming visible again: run at once, so the first thing staff
//   see is fresh, never a stale badge waiting out the interval.
//
// Pure decision (pollDue) is unit-tested; startVisibilityPoll wires
// it to timers + visibilitychange with injectable document/timers.

export function pollDue({ now, lastRunAt, hidden, intervalMs, hiddenIntervalMs }) {
  const cadence = hidden ? hiddenIntervalMs : intervalMs;
  if (!cadence || cadence <= 0) return false; // paused while hidden
  if (lastRunAt === null || lastRunAt === undefined) return true;
  return now - lastRunAt >= cadence;
}

export function startVisibilityPoll(fn, intervalMs, {
  hiddenIntervalMs = null,
  runImmediately = false,
  doc = typeof document !== "undefined" ? document : null,
  setIntervalFn = (cb, ms) => setInterval(cb, ms),
  clearIntervalFn = (id) => clearInterval(id),
  nowFn = () => Date.now(),
} = {}) {
  let lastRunAt = null;
  let stopped = false;

  const run = () => {
    if (stopped) return;
    lastRunAt = nowFn();
    fn();
  };

  if (runImmediately) run();
  else lastRunAt = nowFn(); // first tick is one interval out, as before

  // Tick at the finer cadence so a hidden->visible switch (and the
  // hidden heartbeat) is never delayed by a coarse timer. Ticks that
  // are not due are a Date.now() and a comparison — no request.
  const tickMs = Math.max(
    250,
    Math.min(intervalMs, hiddenIntervalMs || intervalMs),
  );
  const timer = setIntervalFn(() => {
    if (stopped) return;
    if (pollDue({
      now: nowFn(),
      lastRunAt,
      hidden: Boolean(doc?.hidden),
      intervalMs,
      hiddenIntervalMs,
    })) run();
  }, tickMs);

  const onVisibility = () => {
    if (stopped || doc?.hidden) return;
    // Back in view: refresh now unless we literally just ran (the
    // tick and the visibility event can land in the same moment).
    if (lastRunAt === null || nowFn() - lastRunAt >= 1000) run();
  };
  doc?.addEventListener?.("visibilitychange", onVisibility);

  return () => {
    stopped = true;
    clearIntervalFn(timer);
    doc?.removeEventListener?.("visibilitychange", onVisibility);
  };
}
