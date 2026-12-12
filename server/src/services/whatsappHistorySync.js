// WhatsApp old-history sync orchestrator (2026-12-12, Malik bug report:
// "our whatsapp does not synching old messages and chats").
//
// WHY OLD HISTORY DOES NOT ARRIVE ON ITS OWN
// -------------------------------------------
// WhatsApp only hands a linked device its chat history ONCE, at link
// time: Baileys fires `messaging-history.set` while the device
// registers, and `syncFullHistory: true` only shapes that registration
// payload. The shop number linked on 2026-12-08 — before the
// 2026-12-11 sync-completeness work — and reconnects never re-push
// history (Baileys: accountSyncCounter > 0 skips straight to Online).
// There is no whole-account re-sync API in WhatsApp multi-device; the
// only per-chat pull is sock.fetchMessageHistory (sidecar
// POST /fetch-older), which needs the oldest stored message of that
// chat as its anchor and answers asynchronously through the normal
// history merge (source='history', deduped by provider_message_id,
// never toasts).
//
// WHAT THIS DOES (server + frontend only — patchable, no sidecar change)
// ----------------------------------------------------------------------
// A staff-triggered, paced sweep over every chat we already know:
//   1. Re-sync chat states first (existing sidecar endpoint) so chat
//      rows/states the phone knows about are discovered/refreshed.
//   2. For each known chat with at least one stored message, page
//      backwards through /fetch-older (50 messages a page), round-robin
//      across chats so the sidecar's limits (one request in flight,
//      3s global pacing, 15s per chat) are respected without hammering
//      the phone.
//   3. After each request, watch the DB for the phone's answer: new
//      rows for that chat mean progress (page again); nothing new
//      within the wait window means that chat is exhausted — the phone
//      has nothing older it will hand over, or the phone is offline.
//      If the first several chats all answer with silence, the run
//      stops early and says the phone is probably offline instead of
//      grinding through every chat.
//   4. Progress is kept in memory and polled by the Settings tab;
//      a cooperative stop is supported. A server restart loses the
//      progress record (messages already stored stay stored — the
//      sweep is idempotent, re-running it is safe).
//
// HONEST LIMITS (also in the UI copy)
// -----------------------------------
// - A chat with ZERO stored messages has no anchor message, so
//   fetchMessageHistory cannot page it. Such chats are counted and
//   reported (`chats_without_anchor`); only unlink + re-link (fresh
//   link-time history) or a new message in that chat creates an anchor.
//   Discovering brand-new chats with messages would need a sidecar
//   endpoint exposing the phone's chat list — Baileys keeps no such
//   store here, so that is a full-installer change, not a patch.
// - Linked devices only ever receive the history the phone chooses to
//   hand over (WhatsApp Web has the same ceiling). Groups/broadcasts
//   stay skipped, exactly like link-time history.

const { pool } = require('../db');
const whatsappAgent = require('./whatsappAgent');

const DEFAULTS = {
  maxChats: 200, // most recently active known chats per run
  maxChatsCap: 500,
  pagesPerChat: 4, // 4 x 50 = up to 200 older messages per chat per run
  pagesPerChatCap: 10,
  pageSize: 50, // sidecar clamps on-demand count to 1..50
  globalPaceMs: 3500, // sidecar: one in flight + 3s pacing after send
  perChatPaceMs: 15500, // sidecar: one request per chat per 15s
  answerWaitMs: 20000, // how long to wait for the phone's async answer
  answerPollMs: 1500,
  silentChatsBeforeOfflineStop: 5,
};

function clampInt(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Candidate chats: known contacts that have at least one stored message
// (the anchor), most recently active first. Also counts contacts with
// no stored message — those cannot be paged (see header).
async function listCandidatesFromDb(limit) {
  const [rows] = await pool.query(
    'SELECT c.phone, c.display_name, ' +
    '(SELECT MAX(m.message_timestamp) FROM whatsapp_messages m WHERE m.phone = c.phone) AS last_ts, ' +
    '(SELECT COUNT(*) FROM whatsapp_messages m WHERE m.phone = c.phone) AS message_count ' +
    'FROM whatsapp_contacts c ' +
    'WHERE EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.phone = c.phone AND m.provider_message_id IS NOT NULL) ' +
    'ORDER BY last_ts DESC, c.phone ASC LIMIT ?',
    [limit],
  );
  const [noAnchor] = await pool.query(
    'SELECT COUNT(*) AS n FROM whatsapp_contacts c ' +
    'WHERE NOT EXISTS (SELECT 1 FROM whatsapp_messages m WHERE m.phone = c.phone AND m.provider_message_id IS NOT NULL)',
  );
  return {
    chats: (rows || []).map((r) => ({
      phone: String(r.phone),
      display_name: r.display_name || null,
      message_count: Number(r.message_count) || 0,
    })),
    chatsWithoutAnchor: Number(noAnchor?.[0]?.n) || 0,
  };
}

// Oldest stored message (the fetch-older anchor) + row count for a chat.
async function chatStatsFromDb(phone) {
  const [rows] = await pool.query(
    'SELECT provider_message_id, remote_jid, direction, message_timestamp FROM whatsapp_messages ' +
    'WHERE phone = ? AND provider_message_id IS NOT NULL ORDER BY message_timestamp ASC, id ASC LIMIT 1',
    [phone],
  );
  const [counts] = await pool.query(
    'SELECT COUNT(*) AS n FROM whatsapp_messages WHERE phone = ?',
    [phone],
  );
  const oldest = rows?.[0] || null;
  return {
    count: Number(counts?.[0]?.n) || 0,
    oldest: oldest
      ? {
          providerMessageId: oldest.provider_message_id,
          remoteJid: oldest.remote_jid,
          fromMe: oldest.direction === 'outbound',
          timestamp: Number(oldest.message_timestamp) || 0,
        }
      : null,
  };
}

function createHistorySyncOrchestrator(deps = {}) {
  const cfg = { ...DEFAULTS, ...(deps.config || {}) };
  const getStatus = deps.getStatus || (() => whatsappAgent.getStatus());
  const fetchOlder = deps.fetchOlder || ((args) => whatsappAgent.fetchOlderMessages(args));
  const resyncChatStates = deps.resyncChatStates || (() => whatsappAgent.resyncChatStates());
  const listCandidates = deps.listCandidates || listCandidatesFromDb;
  const chatStats = deps.chatStats || chatStatsFromDb;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = deps.now || (() => Date.now());

  let state = freshState();
  let stopRequested = false;
  let runPromise = null;

  function freshState() {
    return {
      running: false,
      phase: 'idle', // idle | discovering | syncing | done | stopped | error
      started_at: null,
      finished_at: null,
      chats_total: 0,
      chats_done: 0,
      chats_with_new_messages: 0,
      chats_exhausted: 0,
      chats_without_anchor: 0,
      messages_added: 0,
      requests_sent: 0,
      current_chat: null,
      stop_reason: null,
      message: null,
      error: null,
    };
  }

  function snapshot() {
    return { ...state };
  }

  // Wait for the phone's async answer for one chat: new stored rows
  // (count grew) or an older anchor than before. Returns rows added.
  async function waitForAnswer(phone, before) {
    const deadline = now() + cfg.answerWaitMs;
    while (now() < deadline) {
      if (stopRequested) return 0;
      await sleep(cfg.answerPollMs);
      const after = await chatStats(phone);
      if (after.count > before.count) return after.count - before.count;
      if (after.oldest && before.oldest && after.oldest.timestamp < before.oldest.timestamp) {
        return Math.max(1, after.count - before.count);
      }
    }
    return 0;
  }

  async function run(options) {
    state.phase = 'discovering';
    // 1) Discover/refresh chat rows + states from the phone. Best
    // effort: a 429 (synced <1 min ago) or a refusal must not block
    // the message sweep.
    try {
      await resyncChatStates();
    } catch { /* best-effort discovery */ }
    if (stopRequested) return finish('stopped', 'Stopped before the sweep started.');

    const { chats, chatsWithoutAnchor } = await listCandidates(options.maxChats);
    if (stopRequested) return finish('stopped', 'Stopped before the sweep started.');
    state.chats_total = chats.length;
    state.chats_without_anchor = chatsWithoutAnchor;
    if (!chats.length) {
      return finish('done', chatsWithoutAnchor > 0
        ? 'No chat has a stored message to page back from yet. Chats appear here after their first message arrives, or after unlinking and re-linking the number.'
        : 'No WhatsApp chats are stored yet. Link the shop number and let the first messages arrive, then run this sync.');
    }

    state.phase = 'syncing';
    // Round-robin queue: each chat pages backwards until exhausted or
    // its page budget runs out. Round-robin + pacing respects the
    // sidecar limits (one in flight, 3s global, 15s per chat).
    const queue = chats.map((c) => ({
      ...c,
      pagesLeft: options.pagesPerChat,
      lastRequestAt: 0,
      gotNew: false,
      done: false,
    }));
    let silentChats = 0;
    let anyNew = false;
    let lastRequestAt = 0;

    while (queue.some((c) => !c.done)) {
      if (stopRequested) return finish('stopped', 'Sync stopped. Messages already pulled stay in the inbox; run it again any time to continue.');

      // Pick the least-recently-requested chat whose per-chat pace
      // window has elapsed (true round-robin across chats).
      const t = now();
      let chat = queue
        .filter((c) => !c.done && t - c.lastRequestAt >= cfg.perChatPaceMs)
        .sort((a, b) => a.lastRequestAt - b.lastRequestAt)[0];
      if (!chat) {
        const nextAt = Math.min(...queue.filter((c) => !c.done).map((c) => c.lastRequestAt + cfg.perChatPaceMs));
        await sleep(Math.max(250, nextAt - t));
        continue;
      }
      // Global pacing between sidecar requests.
      const sinceLast = now() - lastRequestAt;
      if (lastRequestAt && sinceLast < cfg.globalPaceMs) {
        await sleep(cfg.globalPaceMs - sinceLast);
        if (stopRequested) continue;
      }

      state.current_chat = chat.display_name || `+${chat.phone}`;
      const before = await chatStats(chat.phone);
      if (!before.oldest) {
        chat.done = true;
        state.chats_done += 1;
        continue;
      }
      chat.lastRequestAt = now();
      lastRequestAt = chat.lastRequestAt;
      const result = await fetchOlder({
        remoteJid: before.oldest.remoteJid,
        oldestMessageId: before.oldest.providerMessageId,
        oldestTimestamp: before.oldest.timestamp,
        oldestFromMe: before.oldest.fromMe,
        count: cfg.pageSize,
      });

      if (!result.ok) {
        if (result.status === 429) {
          // Sidecar pacing (e.g. a manual load-older just ran): wait
          // and retry this chat without burning its page budget.
          chat.lastRequestAt = now();
          await sleep(cfg.globalPaceMs);
          continue;
        }
        // Agent stopped / not connected mid-run: stop cleanly.
        return finish('error', result.message || 'WhatsApp agent stopped answering. Start it and run the sync again.');
      }
      state.requests_sent += 1;

      const added = await waitForAnswer(chat.phone, before);
      if (added > 0) {
        anyNew = true;
        state.messages_added += added;
        if (!chat.gotNew) {
          chat.gotNew = true;
          state.chats_with_new_messages += 1;
        }
        chat.pagesLeft -= 1;
        if (chat.pagesLeft <= 0) {
          chat.done = true;
          state.chats_done += 1;
        }
      } else {
        // Silence: exhausted for this chat (or phone offline).
        chat.done = true;
        state.chats_done += 1;
        state.chats_exhausted += 1;
        if (!anyNew) {
          silentChats += 1;
          if (silentChats >= cfg.silentChatsBeforeOfflineStop && state.chats_done < state.chats_total) {
            return finish('stopped',
              'The phone did not answer for the first chats. Make sure the shop phone is online (WhatsApp open, internet on) and run the sync again — nothing was lost.');
          }
        }
      }
    }

    const parts = [
      `Checked ${state.chats_total} chat(s): ${state.messages_added} older message(s) pulled into the inbox` +
      (state.chats_with_new_messages ? ` across ${state.chats_with_new_messages} chat(s)` : '') + '.',
    ];
    if (state.chats_without_anchor > 0) {
      parts.push(`${state.chats_without_anchor} known contact(s) have no stored message yet, so there is nothing to page back from — they sync when a message arrives, or after unlinking and re-linking the number.`);
    }
    parts.push('Run it again to pull further back; linked devices only receive the history the phone hands over.');
    return finish('done', parts.join(' '));
  }

  function finish(phase, message) {
    state.running = false;
    state.phase = phase;
    state.current_chat = null;
    state.finished_at = new Date(now()).toISOString();
    state.message = message;
    state.stop_reason = phase === 'stopped' ? message : null;
    if (phase === 'error') state.error = message;
    return snapshot();
  }

  async function start(options = {}) {
    if (state.running) {
      return { ok: false, status: 409, message: 'An old-messages sync is already running.', sync: snapshot() };
    }
    const status = await getStatus().catch(() => null);
    if (!status || !status.running) {
      return { ok: false, status: 422, message: 'WhatsApp agent is not running. Start it first, then run the sync.', sync: snapshot() };
    }
    if (!status.connected && status.status !== 'connected') {
      return { ok: false, status: 422, message: 'WhatsApp is not connected. Link the shop number (QR or pairing code) and make sure the phone is online, then run the sync.', sync: snapshot() };
    }
    const opts = {
      maxChats: clampInt(options.max_chats ?? options.maxChats, cfg.maxChats, 1, cfg.maxChatsCap),
      pagesPerChat: clampInt(options.pages_per_chat ?? options.pagesPerChat, cfg.pagesPerChat, 1, cfg.pagesPerChatCap),
    };
    state = freshState();
    state.running = true;
    state.phase = 'discovering';
    state.started_at = new Date(now()).toISOString();
    stopRequested = false;
    runPromise = run(opts).catch((e) => finish('error', `Sync failed: ${e?.message || e}`));
    // Never let a background sweep crash the server.
    runPromise.catch(() => {});
    return { ok: true, message: 'Syncing old messages and chats from the phone…', sync: snapshot() };
  }

  function stop() {
    if (!state.running) return { ok: true, message: 'No sync is running.', sync: snapshot() };
    stopRequested = true;
    return { ok: true, message: 'Stopping after the current chat…', sync: snapshot() };
  }

  return {
    start,
    stop,
    snapshot,
    // Test hook: resolves when the current run finishes.
    whenIdle: () => runPromise || Promise.resolve(snapshot()),
    _config: cfg,
  };
}

const historySyncOrchestrator = createHistorySyncOrchestrator();

module.exports = {
  createHistorySyncOrchestrator,
  historySyncOrchestrator,
  DEFAULTS,
};
