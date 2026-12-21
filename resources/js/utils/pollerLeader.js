// pollerLeader — Perf Batch 5 (audit M11): one tab polls, the rest
// receive. Every Electron tab is a full SPA, so the global badge
// pollers (WhatsApp unread, City Online Orders) ran once per tab:
// with N tabs the hidden heartbeat alone was N-1 duplicate requests
// per cycle against the single synchronous SQLite backend.
//
// Mechanism: Web Locks elects exactly one leader tab per poller key
// (the lock is held until the tab closes or the hook unmounts, then
// the next queued tab takes over automatically and polls at once —
// no heartbeat election to race). BroadcastChannel carries:
//   - result: the leader's poll result, applied by every tab
//     (badge + alert behaviour per tab is unchanged);
//   - presence: each tab's visibility, so a hidden leader still
//     polls at the VISIBLE cadence while any tab is visible, and
//     only drops to the hidden heartbeat when every tab is hidden
//     (Batch 2 alert timing preserved exactly);
//   - poll-request: an event in a follower tab (e.g. inbox marked
//     read) asks the leader to poll now instead of polling itself.
//
// Fallback: no Web Locks / no BroadcastChannel (older browser, LAN
// terminal on a non-secure origin) -> plain per-tab visibility
// polling, exactly the pre-Batch-5 behaviour. A leader that dies
// mid-poll loses at most that cycle; the takeover poll runs
// immediately on lock acquisition.
import { pollDue, startVisibilityPoll } from "./visibilityPoll.js";

let nextInstanceSeq = 1;

export function startLeaderPoll(fn, intervalMs, {
  hiddenIntervalMs = null,
  key,
  apply = null,
  doc = typeof document !== "undefined" ? document : null,
  locks = typeof navigator !== "undefined" ? navigator.locks : null,
  channelFactory = typeof BroadcastChannel !== "undefined"
    ? (name) => new BroadcastChannel(name)
    : null,
  setIntervalFn = (cb, ms) => setInterval(cb, ms),
  clearIntervalFn = (id) => clearInterval(id),
  nowFn = () => Date.now(),
  heartbeatMs = 2000,
  peerStaleMs = 6000,
} = {}) {
  let stopped = false;
  let leader = false;
  let lastRunAt = null;
  let inFlight = false;
  let pendingRequest = null; // payload queued while a poll runs

  const run = async (requestPayload) => {
    if (stopped) return;
    if (inFlight) {
      pendingRequest = requestPayload ?? pendingRequest ?? {};
      return;
    }
    inFlight = true;
    lastRunAt = nowFn();
    try {
      const result = await fn(requestPayload);
      if (!stopped && result !== undefined && result !== null) {
        try { apply?.(result); } catch { /* one tab's apply must not break polling */ }
        channel?.postMessage({ type: "result", id: instanceId, result });
      }
    } catch {
      /* poll is best-effort; a failed cycle keeps the last value */
    } finally {
      inFlight = false;
      if (pendingRequest !== null && !stopped) {
        const payload = pendingRequest;
        pendingRequest = null;
        run(payload);
      }
    }
  };

  // Fallback: per-tab polling (pre-Batch-5 behaviour).
  if (!key || !locks?.request || !channelFactory) {
    const stopPoll = startVisibilityPoll(() => run(), intervalMs, {
      hiddenIntervalMs, doc, setIntervalFn, clearIntervalFn, nowFn,
    });
    run();
    return {
      stop: () => { stopped = true; stopPoll(); },
      requestPoll: (payload) => run(payload),
      isLeader: () => true,
    };
  }

  const instanceId = `${key}-${nextInstanceSeq++}-${Math.random().toString(36).slice(2, 8)}`;
  const channel = channelFactory(`karobar-poller:${key}`);
  const peers = new Map(); // id -> { visible, lastSeen }

  const postPresence = () => {
    try {
      channel.postMessage({
        type: "presence", id: instanceId, visible: !doc?.hidden,
      });
    } catch { /* channel closed */ }
  };

  const effectiveHidden = () => {
    if (!doc?.hidden) return false;
    const now = nowFn();
    for (const peer of peers.values()) {
      if (peer.visible && now - peer.lastSeen <= peerStaleMs) return false;
    }
    return true;
  };

  channel.onmessage = (event) => {
    if (stopped) return;
    const msg = event?.data;
    if (!msg || msg.id === instanceId) return;
    if (msg.type === "presence") {
      peers.set(msg.id, { visible: Boolean(msg.visible), lastSeen: nowFn() });
    } else if (msg.type === "result") {
      if (!leader) {
        try { apply?.(msg.result); } catch { /* keep polling */ }
      }
    } else if (msg.type === "poll-request") {
      if (leader && (lastRunAt === null || nowFn() - lastRunAt >= 1000)) {
        run(msg.payload);
      }
    }
  };

  postPresence();
  const heartbeat = setIntervalFn(postPresence, heartbeatMs);

  const onVisibility = () => {
    postPresence();
    if (stopped || doc?.hidden) return;
    // Back in view: refresh now (Batch 2), via the leader if that
    // is not us, unless a poll literally just ran.
    if (lastRunAt !== null && nowFn() - lastRunAt < 1000 && leader) return;
    if (leader) run();
    else {
      try {
        channel.postMessage({ type: "poll-request", id: instanceId });
      } catch { /* channel closed */ }
    }
  };
  doc?.addEventListener?.("visibilitychange", onVisibility);

  let releaseLock = null;
  const lockHeld = new Promise((resolve) => { releaseLock = resolve; });
  let tickTimer = null;

  // Queue for leadership. The callback runs when this tab becomes
  // leader (immediately for the first tab, on takeover for the
  // rest) and the lock is held until stop() resolves lockHeld or
  // the tab goes away.
  Promise.resolve(locks.request(`karobar-poller-leader:${key}`, async () => {
    if (stopped) return;
    leader = true;
    postPresence();
    run(); // baseline / takeover refresh at once
    const tickMs = Math.max(250, Math.min(1000, intervalMs));
    tickTimer = setIntervalFn(() => {
      if (stopped || !leader) return;
      if (pollDue({
        now: nowFn(),
        lastRunAt,
        hidden: effectiveHidden(),
        intervalMs,
        hiddenIntervalMs,
      })) run();
    }, tickMs);
    await lockHeld;
    leader = false;
    if (tickTimer) clearIntervalFn(tickTimer);
    tickTimer = null;
  })).catch(() => {
    // Lock request failed (should not happen): fall back to
    // per-tab polling rather than never polling.
    if (stopped) return;
    leader = true;
    run();
    tickTimer = setIntervalFn(() => {
      if (pollDue({
        now: nowFn(), lastRunAt, hidden: Boolean(doc?.hidden),
        intervalMs, hiddenIntervalMs,
      })) run();
    }, Math.max(250, Math.min(1000, intervalMs)));
  });

  return {
    stop: () => {
      stopped = true;
      leader = false;
      clearIntervalFn(heartbeat);
      if (tickTimer) clearIntervalFn(tickTimer);
      doc?.removeEventListener?.("visibilitychange", onVisibility);
      try { channel.close(); } catch { /* already closed */ }
      releaseLock?.();
    },
    requestPoll: (payload) => {
      if (stopped) return;
      if (leader) run(payload);
      else {
        try {
          channel.postMessage({ type: "poll-request", id: instanceId, payload });
        } catch { /* channel closed */ }
      }
    },
    isLeader: () => leader,
  };
}
