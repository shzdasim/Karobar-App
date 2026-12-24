// resources/js/pages/LiveBilling.jsx
// Live Billing (multi-terminal Phase 1E) — the server/main-PC window
// where the owner watches bills land in real time: which terminal,
// which cashier, invoice number, amount. Per-terminal day totals are
// pinned on top; the stream below is newest-first.
//
// Backend contract (parent-built, permission live-billing.view, Admin
// bypasses server-side):
//   GET /api/live-billing/recent?since=<seq>&limit=<n>
//     -> { events: [...ascending by seq], latest_seq, server_mode }
//   GET /api/live-billing/totals
//     -> { date, server_mode, terminals: [...], shop: {...} }
//   WS  /ws/live-billing?token=<bearer>&since=<seq>
//     -> {event:'connected'|'billing'|'pong', payload}
//        replays events > since on connect, then live ones.
// Events can therefore arrive twice (WS replay + HTTP backfill on
// reconnect); dedupe is by seq (utils/liveBilling.js + seenSeqsRef).
// All GETs pass { cache: false } — axiosSetup caches plain GETs for
// 5s, which would serve stale totals/recent on a live page.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import { useNavigate } from "react-router-dom";
import { IconReceiptTax as ReceiptPercentIcon, IconPlayerPause as PauseIcon, IconPlayerPlay as PlayIcon, IconVolume as SpeakerWaveIcon, IconVolumeOff as SpeakerXMarkIcon, IconBan as NoSymbolIcon, IconRefresh as ArrowPathIcon } from "@tabler/icons-react";
import { GlassCard, GlassSectionHeader, GlassBtn } from "@/components/Glass";
import { usePermissions } from "@/api/usePermissions";
import {
  MAX_EVENTS,
  mergeEvents,
  filterEvents,
  collectTerminalOptions,
  collectCashierOptions,
  terminalLabel,
  cashierLabel,
  typeLabel,
  signedAmount,
  isNegativeType,
  discountLabel,
  paymentLabel,
  formatMoney,
  formatEventTime,
  eventHref,
  nextBackoffMs,
} from "@/utils/liveBilling.js";

const SOUND_STORAGE_KEY = "live_billing_sound";
const TYPE_FILTERS = [
  { key: "all", label: "All" },
  { key: "sales", label: "Sales" },
  { key: "returns", label: "Returns" },
  { key: "voids", label: "Voids & cancels" },
];

const TYPE_BADGE = {
  sale_created:
    "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800",
  sale_return_created:
    "bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-800",
  sale_void:
    "bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border-rose-200 dark:border-rose-800",
  sale_cancelled:
    "bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border-rose-200 dark:border-rose-800",
  sale_return_cancelled:
    "bg-sky-50 dark:bg-sky-950/40 text-sky-600 dark:text-sky-400 border-sky-200 dark:border-sky-800",
};

const STATUS_PILL = {
  live: {
    label: "Live",
    classes:
      "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800",
    dot: "bg-emerald-500 motion-safe:animate-pulse",
  },
  connecting: {
    label: "Connecting…",
    classes:
      "bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-800",
    dot: "bg-amber-500 motion-safe:animate-pulse",
  },
  reconnecting: {
    label: "Reconnecting",
    classes:
      "bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-800",
    dot: "bg-amber-500 motion-safe:animate-pulse",
  },
  paused: {
    label: "Paused",
    classes:
      "bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-800",
    dot: "bg-amber-500",
  },
  offline: {
    label: "Offline",
    classes:
      "bg-gray-50 dark:bg-slate-800 text-gray-500 dark:text-slate-400 border-gray-200 dark:border-slate-700",
    dot: "bg-gray-400",
  },
};

const SELECT_CLASSES =
  "px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-gray-900 dark:text-white";

function formatTotalsDate(value) {
  if (!value) return null;
  const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  const d = m
    ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
    : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}

export default function LiveBilling() {
  const navigate = useNavigate();
  const { loading: permsLoading, has } = usePermissions();
  const allowed = has("live-billing.view");

  const [events, setEvents] = useState([]);
  const [totals, setTotals] = useState(null);
  const [totalsError, setTotalsError] = useState(false);
  const [serverMode, setServerMode] = useState(null);
  const [status, setStatus] = useState("connecting");
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [forbidden, setForbidden] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const [paused, setPaused] = useState(false);
  const [bufferedCount, setBufferedCount] = useState(0);
  const [soundOn, setSoundOn] = useState(
    () => typeof window !== "undefined" && localStorage.getItem(SOUND_STORAGE_KEY) === "1"
  );
  const [flashSeqs, setFlashSeqs] = useState(() => new Set());

  const [terminalFilter, setTerminalFilter] = useState({ key: "all", label: "All terminals" });
  const [cashierFilter, setCashierFilter] = useState({ key: "all", label: "All cashiers" });
  const [typeFilter, setTypeFilter] = useState("all");
  const [discountedOnly, setDiscountedOnly] = useState(false);

  const seenSeqsRef = useRef(new Set());
  const lastSeqRef = useRef(0);
  const bufferedRef = useRef([]);
  const pausedRef = useRef(false);
  const soundRef = useRef(soundOn);
  const forbiddenRef = useRef(false);
  const wsRef = useRef(null);
  const totalsDebounceRef = useRef(null);
  const flashTimersRef = useRef([]);
  const audioCtxRef = useRef(null);

  const markForbidden = useCallback(() => {
    forbiddenRef.current = true;
    setForbidden(true);
    setStatus("offline");
    try { wsRef.current?.close(); } catch { /* already closed */ }
  }, []);

  const fetchTotals = useCallback(async () => {
    if (forbiddenRef.current) return;
    try {
      const { data } = await axios.get("/api/live-billing/totals", { cache: false });
      setTotals(data);
      setTotalsError(false);
      if (typeof data?.server_mode === "boolean") setServerMode(data.server_mode);
    } catch (e) {
      if (e?.response?.status === 403) markForbidden();
      else setTotalsError(true);
    }
  }, [markForbidden]);

  const scheduleTotalsRefresh = useCallback(() => {
    if (totalsDebounceRef.current) clearTimeout(totalsDebounceRef.current);
    totalsDebounceRef.current = setTimeout(fetchTotals, 1000);
  }, [fetchTotals]);

  const beep = useCallback((force = false) => {
    if (!force && !soundRef.current) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtxRef.current) audioCtxRef.current = new Ctx();
      const ctx = audioCtxRef.current;
      if (ctx.state === "suspended") ctx.resume();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = 880;
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.18);
    } catch { /* sound is best-effort, never break the stream */ }
  }, []);

  const flash = useCallback((seqs) => {
    if (!seqs.length) return;
    setFlashSeqs((prev) => new Set([...prev, ...seqs]));
    const timer = setTimeout(() => {
      setFlashSeqs((prev) => {
        const next = new Set(prev);
        seqs.forEach((s) => next.delete(s));
        return next;
      });
    }, 2600);
    flashTimersRef.current.push(timer);
  }, []);

  const applyAdded = useCallback(
    (added, { flashNew = false, beepFresh = false } = {}) => {
      setEvents((prev) => mergeEvents(prev, added, MAX_EVENTS).merged);
      if (flashNew) flash(added.map((e) => Number(e.seq)));
      if (beepFresh) {
        // Only beep for bills issued just now — a reconnect replay of
        // older bills must not set off a burst of beeps.
        const fresh = added.some((e) => {
          const t = new Date(e.created_at).getTime();
          return Number.isFinite(t) && Date.now() - t < 20000;
        });
        if (fresh) beep();
      }
      scheduleTotalsRefresh();
    },
    [beep, flash, scheduleTotalsRefresh]
  );

  // Single entry point for every event source (initial recent, WS live,
  // WS replay, HTTP backfill). Dedupes by seq before anything else, so
  // overlap between sources is harmless. While paused, new events are
  // buffered (but still marked seen / counted) until resume.
  const ingest = useCallback(
    (incoming, options = {}) => {
      const batch = Array.isArray(incoming) ? incoming : [];
      const added = [];
      for (const event of batch) {
        const seq = Number(event?.seq);
        if (!Number.isFinite(seq) || seenSeqsRef.current.has(seq)) continue;
        seenSeqsRef.current.add(seq);
        if (seq > lastSeqRef.current) lastSeqRef.current = seq;
        added.push(event);
      }
      if (!added.length) return;
      added.sort((a, b) => Number(a.seq) - Number(b.seq));
      if (pausedRef.current) {
        bufferedRef.current.push(...added);
        setBufferedCount(bufferedRef.current.length);
        scheduleTotalsRefresh();
        return;
      }
      applyAdded(added, options);
    },
    [applyAdded, scheduleTotalsRefresh]
  );

  useEffect(() => {
    if (!allowed || forbiddenRef.current) return undefined;
    let cancelled = false;
    let ws = null;
    let reconnectTimer = null;
    let pingTimer = null;
    let attempt = 0;
    let everConnected = false;

    const connect = () => {
      if (cancelled || forbiddenRef.current) return;
      const token = (localStorage.getItem("token") || "").trim();
      if (!token) {
        setStatus("offline");
        return;
      }
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const url =
        `${proto}//${window.location.host}/ws/live-billing` +
        `?token=${encodeURIComponent(token)}&since=${lastSeqRef.current}`;
      setStatus(everConnected ? "reconnecting" : "connecting");
      try {
        ws = new WebSocket(url);
      } catch {
        scheduleReconnect();
        return;
      }
      wsRef.current = ws;

      ws.onopen = () => {
        if (cancelled) return;
        attempt = 0;
        everConnected = true;
        setStatus("live");
        pingTimer = setInterval(() => {
          try {
            if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
          } catch { /* onclose will handle reconnect */ }
        }, 25000);
        // Belt-and-braces backfill alongside the WS replay; seq dedupe
        // makes the overlap a no-op.
        axios
          .get("/api/live-billing/recent", {
            cache: false,
            params: { since: lastSeqRef.current, limit: MAX_EVENTS },
          })
          .then(({ data }) => {
            if (!cancelled) ingest(data?.events, { flashNew: true });
          })
          .catch((e) => {
            if (e?.response?.status === 403) markForbidden();
          });
      };

      ws.onmessage = (evt) => {
        if (cancelled || forbiddenRef.current) return;
        let msg;
        try { msg = JSON.parse(evt.data); } catch { return; }
        if (msg?.event === "billing" && msg.payload) {
          ingest([msg.payload], { flashNew: true, beepFresh: true });
        } else if (msg?.event === "connected") {
          // Do NOT advance lastSeq from payload.latest_seq: replayed
          // events may still be in flight, and skipping past them
          // would lose bills if the socket drops mid-replay. lastSeq
          // only moves when an event is actually received.
          setStatus("live");
        }
        // 'pong' needs no handling.
      };

      ws.onclose = () => {
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = null;
        if (cancelled || forbiddenRef.current) return;
        setStatus("reconnecting");
        scheduleReconnect();
      };

      ws.onerror = () => {
        try { ws?.close(); } catch { /* onclose follows */ }
      };
    };

    const scheduleReconnect = () => {
      if (cancelled || forbiddenRef.current) return;
      const delay = nextBackoffMs(attempt);
      attempt += 1;
      reconnectTimer = setTimeout(connect, delay);
    };

    (async () => {
      setInitialLoading(true);
      setLoadError(null);
      const [recentRes, totalsRes] = await Promise.allSettled([
        axios.get("/api/live-billing/recent", { cache: false, params: { limit: 100 } }),
        axios.get("/api/live-billing/totals", { cache: false }),
      ]);
      if (cancelled) return;

      if (totalsRes.status === "fulfilled") {
        setTotals(totalsRes.value.data);
        setTotalsError(false);
        if (typeof totalsRes.value.data?.server_mode === "boolean") {
          setServerMode(totalsRes.value.data.server_mode);
        }
      } else if (totalsRes.reason?.response?.status === 403) {
        markForbidden();
        setInitialLoading(false);
        return;
      } else {
        setTotalsError(true);
      }

      if (recentRes.status !== "fulfilled") {
        if (recentRes.reason?.response?.status === 403) {
          markForbidden();
        } else {
          // Without the recent window we don't know where the stream
          // starts; connecting with since=0 would replay all history.
          // Show the error and let the owner retry instead.
          setLoadError("Could not load recent bills. Check the connection and try again.");
          setStatus("offline");
        }
        setInitialLoading(false);
        return;
      }

      const data = recentRes.value.data;
      if (typeof data?.server_mode === "boolean") setServerMode(data.server_mode);
      const recentEvents = Array.isArray(data?.events) ? data.events : [];
      ingest(recentEvents);
      if (!recentEvents.length && Number.isFinite(Number(data?.latest_seq))) {
        lastSeqRef.current = Math.max(lastSeqRef.current, Number(data.latest_seq));
      }
      setInitialLoading(false);
      connect();
    })();

    const totalsInterval = setInterval(fetchTotals, 60000);

    return () => {
      cancelled = true;
      clearInterval(totalsInterval);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (pingTimer) clearInterval(pingTimer);
      try { ws?.close(); } catch { /* already closed */ }
      if (wsRef.current === ws) wsRef.current = null;
    };
  }, [allowed, retryNonce, ingest, fetchTotals, markForbidden]);

  useEffect(
    () => () => {
      if (totalsDebounceRef.current) clearTimeout(totalsDebounceRef.current);
      flashTimersRef.current.forEach(clearTimeout);
      try { audioCtxRef.current?.close(); } catch { /* ignore */ }
    },
    []
  );

  const togglePause = () => {
    if (paused) {
      pausedRef.current = false;
      setPaused(false);
      const buffered = bufferedRef.current;
      bufferedRef.current = [];
      setBufferedCount(0);
      if (buffered.length) applyAdded(buffered, { flashNew: true });
    } else {
      pausedRef.current = true;
      setPaused(true);
    }
  };

  const toggleSound = () => {
    const next = !soundOn;
    setSoundOn(next);
    soundRef.current = next;
    try { localStorage.setItem(SOUND_STORAGE_KEY, next ? "1" : "0"); } catch { /* ignore */ }
    if (next) beep(true);
  };

  const terminalOptions = useMemo(
    () => collectTerminalOptions(events, totals?.terminals),
    [events, totals]
  );
  const cashierOptions = useMemo(() => collectCashierOptions(events), [events]);
  const filtered = useMemo(
    () =>
      filterEvents(events, {
        terminal: terminalFilter.key,
        cashier: cashierFilter.key,
        type: typeFilter,
        discountedOnly,
      }),
    [events, terminalFilter, cashierFilter, typeFilter, discountedOnly]
  );
  const filtersActive =
    terminalFilter.key !== "all" ||
    cashierFilter.key !== "all" ||
    typeFilter !== "all" ||
    discountedOnly;

  const clearFilters = () => {
    setTerminalFilter({ key: "all", label: "All terminals" });
    setCashierFilter({ key: "all", label: "All cashiers" });
    setTypeFilter("all");
    setDiscountedOnly(false);
  };

  const pickOption = (options, key, allLabel, setter) => {
    if (key === "all") setter({ key: "all", label: allLabel });
    else setter(options.find((o) => o.key === key) || { key, label: key });
  };

  if (permsLoading) {
    return (
      <div className="p-4 sm:p-6 max-w-7xl mx-auto">
        <GlassCard className="p-6 text-center text-sm text-gray-500 dark:text-slate-400">
          Checking permission…
        </GlassCard>
      </div>
    );
  }

  if (!allowed || forbidden) {
    return (
      <div className="p-4 sm:p-6 max-w-7xl mx-auto">
        <GlassCard className="p-6 text-center">
          <NoSymbolIcon className="w-8 h-8 mx-auto text-gray-400 dark:text-slate-500" />
          <h1 className="mt-2 text-base font-bold text-gray-900 dark:text-white">Live Billing</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-slate-400">
            You do not have permission to view live billing. Ask an admin to grant the
            live-billing.view permission to your role.
          </p>
        </GlassCard>
      </div>
    );
  }

  const pill = paused ? STATUS_PILL.paused : STATUS_PILL[status] || STATUS_PILL.offline;
  const subtitle =
    serverMode === false
      ? "Live sales ticker (standalone)"
      : serverMode === true
        ? "Every counter, as bills are issued."
        : "Bills as they are issued, in real time.";
  const totalsDate = formatTotalsDate(totals?.date);
  const shop = totals?.shop;
  const terminalTotals = Array.isArray(totals?.terminals) ? totals.terminals : [];

  const totalsCard = (key, name, kind, figures, highlight = false) => (
    <div
      key={key}
      className={`rounded-2xl border p-3.5 ${
        highlight
          ? "border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40"
          : "border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800/60"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="font-semibold text-xs text-gray-900 dark:text-white truncate" title={name}>
          {name}
        </div>
        {kind && (
          <span className="shrink-0 text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-slate-400">
            {kind}
          </span>
        )}
      </div>
      <div className="mt-1 text-lg font-extrabold text-gray-900 dark:text-white">
        {formatMoney(figures?.net ?? 0)}
      </div>
      <div className="text-[11px] text-gray-500 dark:text-slate-400">
        {figures?.bills ?? 0} bill{(figures?.bills ?? 0) === 1 ? "" : "s"} today
      </div>
      <div className="mt-1.5 space-y-0.5 text-[11px] text-gray-500 dark:text-slate-400">
        <div className="flex justify-between"><span>Gross</span><span>{formatMoney(figures?.gross ?? 0)}</span></div>
        <div className="flex justify-between"><span>Returns</span><span>{formatMoney(figures?.returns ?? 0)}</span></div>
        <div className="flex justify-between"><span>Collected</span><span>{formatMoney(figures?.collected ?? 0)}</span></div>
      </div>
    </div>
  );

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-5">
      <style>{`
        @keyframes live-billing-flash {
          0% { background-color: rgba(16, 185, 129, 0.28); }
          100% { background-color: transparent; }
        }
        .live-billing-flash { animation: live-billing-flash 2.4s ease-out; }
        @media (prefers-reduced-motion: reduce) {
          .live-billing-flash { animation: none; }
        }
      `}</style>

      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-2xl bg-blue-600 text-white shadow-sm">
            <ReceiptPercentIcon className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-lg sm:text-xl font-extrabold text-gray-900 dark:text-white">
              Live Billing
            </h1>
            <p className="text-xs text-gray-500 dark:text-slate-400">{subtitle}</p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border ${pill.classes}`}
            aria-live="polite"
          >
            <span className={`w-2 h-2 rounded-full ${pill.dot}`} />
            {pill.label}
          </span>
          <button
            type="button"
            onClick={togglePause}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
          >
            {paused ? <PlayIcon className="w-4 h-4" /> : <PauseIcon className="w-4 h-4" />}
            {paused ? "Resume" : "Pause"}
            {paused && bufferedCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-blue-600 text-white text-[10px] font-bold">
                {bufferedCount}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={toggleSound}
            aria-pressed={soundOn}
            title={soundOn ? "Turn new-bill sound off" : "Turn new-bill sound on"}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
          >
            {soundOn ? <SpeakerWaveIcon className="w-4 h-4" /> : <SpeakerXMarkIcon className="w-4 h-4" />}
            Sound {soundOn ? "on" : "off"}
          </button>
        </div>
      </div>

      {/* Per-terminal day totals, pinned on top */}
      <GlassCard className="p-4 sm:p-5">
        <GlassSectionHeader
          title="Today by terminal"
          right={
            totalsDate ? (
              <span className="text-xs text-gray-500 dark:text-slate-400">{totalsDate}</span>
            ) : null
          }
        />
        {totals ? (
          <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
            {totalsCard("shop", "Whole shop", null, shop, true)}
            {terminalTotals.map((t, i) =>
              totalsCard(
                `terminal-${t.terminal_id ?? "none"}-${i}`,
                t.terminal_name || (t.terminal_id == null ? "This PC / unattributed" : "Terminal"),
                t.kind === "server" ? "Server" : t.kind === "counter" ? "Counter" : null,
                t
              )
            )}
          </div>
        ) : (
          <p className="mt-3 text-sm text-gray-500 dark:text-slate-400">
            {totalsError
              ? "Today's totals are unavailable right now — retrying automatically."
              : "Loading today's totals…"}
          </p>
        )}
      </GlassCard>

      {/* Live stream */}
      <GlassCard className="p-4 sm:p-5">
        <GlassSectionHeader
          title="Bills as they happen"
          right={
            <span className="text-xs text-gray-500 dark:text-slate-400">
              Showing {filtered.length} of {events.length}
            </span>
          }
        />

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-slate-400">
            Terminal
            <select
              className={SELECT_CLASSES}
              value={terminalFilter.key}
              onChange={(e) =>
                pickOption(terminalOptions, e.target.value, "All terminals", setTerminalFilter)
              }
            >
              <option value="all">All terminals</option>
              {terminalFilter.key !== "all" &&
                !terminalOptions.some((o) => o.key === terminalFilter.key) && (
                  <option value={terminalFilter.key}>{terminalFilter.label}</option>
                )}
              {terminalOptions.map((o) => (
                <option key={o.key} value={o.key}>{o.label}</option>
              ))}
            </select>
          </label>

          <label className="flex items-center gap-1.5 text-xs text-gray-500 dark:text-slate-400">
            Cashier
            <select
              className={SELECT_CLASSES}
              value={cashierFilter.key}
              onChange={(e) =>
                pickOption(cashierOptions, e.target.value, "All cashiers", setCashierFilter)
              }
            >
              <option value="all">All cashiers</option>
              {cashierFilter.key !== "all" &&
                !cashierOptions.some((o) => o.key === cashierFilter.key) && (
                  <option value={cashierFilter.key}>{cashierFilter.label}</option>
                )}
              {cashierOptions.map((o) => (
                <option key={o.key} value={o.key}>{o.label}</option>
              ))}
            </select>
          </label>

          <div className="flex rounded-xl border border-gray-200 dark:border-slate-700 overflow-hidden">
            {TYPE_FILTERS.map((f) => (
              <button
                key={f.key}
                type="button"
                onClick={() => setTypeFilter(f.key)}
                aria-pressed={typeFilter === f.key}
                className={`karobar-tab px-3 py-2 text-xs font-semibold ${
                  typeFilter === f.key
                    ? "is-active"
                    : "bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => setDiscountedOnly((v) => !v)}
            aria-pressed={discountedOnly}
            className={`karobar-tab px-3 py-2 rounded-xl text-xs font-semibold border ${
              discountedOnly
                ? "is-active"
                : "bg-white dark:bg-slate-800 border-gray-200 dark:border-slate-700 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
            }`}
          >
            Discounted only
          </button>

          {filtersActive && (
            <button
              type="button"
              onClick={clearFilters}
              className="px-3 py-2 rounded-xl text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline"
            >
              Clear filters
            </button>
          )}
        </div>

        {paused && (
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-blue-300 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 px-3 py-2 text-xs text-blue-700 dark:text-blue-300">
            <span>
              Paused — {bufferedCount} new bill{bufferedCount === 1 ? "" : "s"} while paused.
              Totals above keep updating.
            </span>
            <button type="button" onClick={togglePause} className="font-bold hover:underline">
              Resume
            </button>
          </div>
        )}

        {initialLoading ? (
          <p className="mt-4 text-sm text-gray-500 dark:text-slate-400">Loading recent bills…</p>
        ) : loadError ? (
          <div className="mt-4 text-sm text-gray-500 dark:text-slate-400">
            <p>{loadError}</p>
            <GlassBtn
              variant="primary"
              className="mt-2"
              onClick={() => setRetryNonce((n) => n + 1)}
            >
              <ArrowPathIcon className="w-4 h-4" /> Try again
            </GlassBtn>
          </div>
        ) : filtered.length === 0 ? (
          <p className="mt-4 text-sm text-gray-500 dark:text-slate-400">
            {events.length === 0
              ? "No bills yet. New sales will appear here the moment they are issued."
              : "No bills match these filters."}
            {events.length > 0 && filtersActive && (
              <>
                {" "}
                <button
                  type="button"
                  onClick={clearFilters}
                  className="font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                >
                  Clear filters
                </button>
              </>
            )}
          </p>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full text-xs min-w-[760px]">
              <thead>
                <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                  <th className="py-2 pr-3 font-semibold">Time</th>
                  <th className="py-2 pr-3 font-semibold">Bill</th>
                  <th className="py-2 pr-3 font-semibold">Terminal</th>
                  <th className="py-2 pr-3 font-semibold">Cashier</th>
                  <th className="py-2 pr-3 font-semibold">Payment</th>
                  <th className="py-2 pr-3 font-semibold text-right">Items</th>
                  <th className="py-2 font-semibold text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((event) => {
                  const href = eventHref(event);
                  const discount = discountLabel(event);
                  const negative = isNegativeType(event.type);
                  const received = event.detail?.total_receive;
                  const showReceived =
                    received !== null &&
                    received !== undefined &&
                    Math.abs(Number(received) - Number(event.amount || 0)) > 0.005;
                  return (
                    <tr
                      key={event.seq}
                      className={`border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-200 ${
                        flashSeqs.has(Number(event.seq)) ? "live-billing-flash" : ""
                      }`}
                    >
                      <td className="py-2 pr-3 whitespace-nowrap text-gray-500 dark:text-slate-400">
                        {formatEventTime(event.created_at)}
                      </td>
                      <td className="py-2 pr-3">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span
                            className={`inline-flex px-2 py-0.5 rounded-full font-semibold border ${
                              TYPE_BADGE[event.type] ||
                              "bg-gray-50 dark:bg-slate-800 text-gray-500 dark:text-slate-400 border-gray-200 dark:border-slate-700"
                            }`}
                          >
                            {typeLabel(event.type)}
                          </span>
                          {href ? (
                            <button
                              type="button"
                              onClick={() => navigate(href)}
                              className="font-semibold text-blue-600 dark:text-blue-400 hover:underline"
                              title={
                                event.entity_type === "sale_return"
                                  ? "Open sale returns"
                                  : "Open this invoice"
                              }
                            >
                              {event.posted_number || `#${event.entity_id ?? ""}`}
                            </button>
                          ) : (
                            <span className="font-semibold text-gray-900 dark:text-white">
                              {event.posted_number || "—"}
                            </span>
                          )}
                          {discount && (
                            <span className="inline-flex px-2 py-0.5 rounded-full font-semibold border bg-amber-50 dark:bg-amber-950/40 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-800">
                              {discount}
                            </span>
                          )}
                        </div>
                        {(event.detail?.customer_name || event.detail?.reason) && (
                          <div className="mt-0.5 text-gray-500 dark:text-slate-400">
                            {event.detail?.customer_name}
                            {event.detail?.customer_name && event.detail?.reason ? " • " : ""}
                            {event.detail?.reason ? `Reason: ${event.detail.reason}` : ""}
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3 font-medium text-gray-900 dark:text-white">
                        {terminalLabel(event)}
                      </td>
                      <td className="py-2 pr-3">{cashierLabel(event)}</td>
                      <td className="py-2 pr-3">
                        {paymentLabel(event.payment_method)}
                        {showReceived && (
                          <div className="text-gray-500 dark:text-slate-400">
                            Received {formatMoney(received)}
                          </div>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right">{event.item_count ?? "—"}</td>
                      <td
                        className={`py-2 text-right font-bold whitespace-nowrap ${
                          negative
                            ? "text-rose-600 dark:text-rose-400"
                            : "text-emerald-600 dark:text-emerald-400"
                        }`}
                      >
                        {formatMoney(signedAmount(event))}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>
    </div>
  );
}
