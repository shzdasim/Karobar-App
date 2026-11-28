/**
 * Lightweight, dependency-free polling lifecycle manager for background UI tasks.
 * Provides: single-flight overlap prevention, AbortController cancellation,
 * visibility-aware pausing/resuming, stale-sequence protection, and bounded backoff.
 */
export function createManagedPoller({
  baseIntervalMs,
  maxBackoffMs = baseIntervalMs * 4,
  pauseWhenHidden = true,
  doc = typeof document !== "undefined" ? document : null,
  task,
}) {
  let timerId = null;
  let inFlight = false;
  let disposed = false;
  let failureCount = 0;
  let lastRunAt = 0;
  let activeController = null;
  let latestSeq = 0;

  const isHidden = () => Boolean(pauseWhenHidden && doc && doc.hidden);

  const getNextDelayMs = () => {
    if (failureCount <= 0) return baseIntervalMs;
    const mult = Math.pow(2, Math.min(failureCount, 4));
    return Math.min(maxBackoffMs, baseIntervalMs * mult);
  };

  const clearScheduled = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const scheduleNext = () => {
    clearScheduled();
    if (disposed || isHidden()) return;
    timerId = setTimeout(() => {
      timerId = null;
      run({ isManual: false, isInitial: false });
    }, getNextDelayMs());
  };

  const run = async ({ isManual = false, isInitial = false } = {}) => {
    if (disposed) return false;
    if (!isManual && isHidden()) return false;
    if (inFlight && !isManual) return false;

    if (isManual && activeController) {
      activeController.abort();
    }

    const seq = ++latestSeq;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    activeController = controller;
    inFlight = true;
    lastRunAt = Date.now();

    let ok = true;
    try {
      const result = await task({
        signal: controller?.signal,
        isManual,
        isInitial,
        isCurrent: () => !disposed && seq === latestSeq && !controller?.signal?.aborted,
      });
      if (result === false) ok = false;
    } catch (err) {
      if (err?.name === "CanceledError" || err?.name === "AbortError" || err?.code === "ERR_CANCELED") {
        // Cancellation is not a transient failure; do not increment backoff
        if (seq === latestSeq) {
          inFlight = false;
          activeController = null;
        }
        return false;
      }
      ok = false;
    }

    if (seq === latestSeq) {
      inFlight = false;
      activeController = null;
      if (!disposed) {
        failureCount = ok ? 0 : failureCount + 1;
        scheduleNext();
      }
    }
    return ok;
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (isHidden()) {
      clearScheduled();
      return;
    }
    const elapsed = Date.now() - lastRunAt;
    if (elapsed >= baseIntervalMs && !inFlight) {
      run({ isManual: false, isInitial: false });
    } else {
      scheduleNext();
    }
  };

  const start = ({ immediate = true } = {}) => {
    if (disposed) return;
    if (doc && pauseWhenHidden) {
      doc.addEventListener("visibilitychange", onVisibilityChange);
    }
    if (immediate && !isHidden()) {
      run({ isManual: false, isInitial: true });
    } else {
      scheduleNext();
    }
  };

  const triggerNow = () => run({ isManual: true, isInitial: false });

  const stop = () => {
    disposed = true;
    clearScheduled();
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    inFlight = false;
    if (doc && pauseWhenHidden) {
      doc.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };

  const getState = () => ({
    inFlight,
    disposed,
    failureCount,
    nextDelayMs: getNextDelayMs(),
  });

  return { start, stop, triggerNow, getState };
}
