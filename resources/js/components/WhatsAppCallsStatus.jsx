// WhatsApp iPhone Calls + Status tabs (2026-12-18, Malik: message
// section, call section, status view/create/upload, settings).
//
// Calls: honest history from GET /api/whatsapp/calls (sidecar forwards
// Baileys `call` signalling). Baileys has no call-media API, so there
// are NO answer/place-call buttons — a ringing call can be rejected
// (real reject-call action), and the screen says plainly that calls
// themselves happen on the shop phone. No dummy controls: the iPhone
// Call circle opens Chats, Recent/Missed/Favorites (pinned chats)
// filter the real history, and the black + opens Chats compose via
// the "whatsapp-open-chats-compose" event (parent switches tab).
// Status is the iPhone "Updates" tab: Status heading, My status row
// with camera+/pencil circles, plain white Recent updates rows.
//
// Status: GET /api/whatsapp/status-feed (last 24h, grouped by author),
// full-screen viewer with progress segments + tap zones, seen ring kept
// on this device, and create/upload (text with colour, photo, video)
// through the real status-post action. Recipients = known 1:1 contacts
// (WhatsApp requires an explicit statusJidList through Baileys).
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import WhatsAppAvatar from "./WhatsAppAvatar.jsx";
import WhatsAppMedia from "./WhatsAppMedia.jsx";
import { WaIcon, WaMenuDivider, WaMenuItem, WaPullIndicator, WaSheet, useWaPullRefresh, waMenuCls } from "./WhatsAppIos.jsx";
import { fileToBase64, waAction, waErrorMessage } from "./WhatsAppActionMenus.jsx";

const SEEN_KEY = "karobar_whatsapp_status_seen";
function readSeen() {
  try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || "[]")); }
  catch { return new Set(); }
}
function writeSeen(set) {
  try { localStorage.setItem(SEEN_KEY, JSON.stringify([...set].slice(-500))); } catch { /* device-only */ }
}

export function waTimeAgo(ts) {
  const sec = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts || 0));
  if (sec < 60) return "now";
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  return new Date(Number(ts) * 1000).toLocaleDateString([], { day: "numeric", month: "short" });
}
function waClock(ts) {
  return new Date(Number(ts || 0) * 1000).toLocaleString([], {
    day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
  });
}

const titleCls = "pb-1 text-[34px] leading-10 font-bold tracking-tight text-[#111B21] dark:text-white";
// iPhone tabs sit on plain white (black in dark mode), full-bleed over
// the page/popup padding — no grey grouped-card background, no card.
const tabCls = "min-h-full bg-white dark:bg-black pt-1 pb-8";
// Plain white rows with an inset hairline, as in the iPhone lists.
const rowDividerCls = "border-b border-[rgba(60,60,67,.12)] dark:border-[rgba(84,84,88,.35)]";

// iPhone nav row: grey "…" circle + black "+" circle, top-right above
// the large title. Both are real: "…" opens the tab's menu, "+" does
// the tab's create action (Calls: Chats compose, via custom event).
function WaTopButtons({ menuOpen, onMenu, menuLabel, onPlus, plusLabel, plusTestId, children }) {
  return (
    <div className="relative flex items-center justify-end gap-2 pb-1">
      <button type="button" aria-label={menuLabel} title={menuLabel} aria-haspopup="menu" aria-expanded={menuOpen}
        onClick={onMenu}
        className="h-[34px] w-[34px] shrink-0 rounded-full bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] text-[#111B21] dark:text-white inline-flex items-center justify-center cursor-pointer">
        <WaIcon name="more" className="w-[20px] h-[20px]" />
      </button>
      <button type="button" data-testid={plusTestId} aria-label={plusLabel} title={plusLabel}
        onClick={onPlus}
        className="h-[34px] w-[34px] shrink-0 rounded-full bg-black dark:bg-white text-white dark:text-black inline-flex items-center justify-center cursor-pointer">
        <WaIcon name="plus" className="w-[20px] h-[20px]" />
      </button>
      {children}
    </div>
  );
}

// Small iOS popover under the nav row; backdrop tap closes it.
function WaTopMenu({ label, onClose, children }) {
  return (
    <>
      <button type="button" aria-label={`Close ${label}`} onClick={onClose}
        className="fixed inset-0 z-40 cursor-default" />
      <div role="menu" aria-label={label} className={`${waMenuCls} right-0 top-full z-50 mt-1`}>
        {children}
      </div>
    </>
  );
}

// Ask the Chats tab to open (and optionally its compose menu). The
// inbox may be unmounted while Calls is showing (full page), so leave
// a short-lived pending flag it picks up on mount; the parent page /
// popup switches to the Chats tab on the same event.
function openChatsCompose() {
  try { window.__karobarWhatsAppComposeAt = Date.now(); } catch { /* no window */ }
  window.dispatchEvent(new CustomEvent("whatsapp-open-chats-compose"));
}
function openChats() {
  window.dispatchEvent(new CustomEvent("whatsapp-open-chats"));
}

// ---------------------------------------------------------------- Calls
function callLabel(c) {
  if (c.ringing) return "Incoming call…";
  if (c.missed) return "Missed";
  if (c.status === "reject") return "Rejected";
  if (c.status === "accept") return "Answered on phone";
  return c.direction === "outgoing" ? "Outgoing" : "Incoming";
}
// iPhone right-hand date: time today, "Yesterday", else short date.
function callDate(ts) {
  const d = new Date(Number(ts || 0) * 1000);
  const now = new Date();
  const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
  if (sameDay(d, now)) return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (sameDay(d, y)) return "Yesterday";
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "2-digit" });
}

export function WhatsAppCallsTab() {
  const [calls, setCalls] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [filter, setFilter] = useState("all"); // all | missed | favorites
  const [pinnedPhones, setPinnedPhones] = useState(() => new Set());
  const [menuOpen, setMenuOpen] = useState(false);
  const [detail, setDetail] = useState(null);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/whatsapp/calls");
      setCalls(data?.data || []);
      setError("");
    } catch (err) {
      setError(waErrorMessage(err, "Could not load call history."));
      setCalls([]);
    }
    // Favorites = calls from pinned chats (the call rows themselves
    // carry no favorite flag; pinned chats are the real source).
    try {
      const { data } = await axios.get("/api/whatsapp/conversations");
      setPinnedPhones(new Set((data?.data || []).filter((c) => c.pinned_at).map((c) => String(c.phone))));
    } catch { /* favorites just stay empty until the next poll */ }
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 10000);
    return () => clearInterval(t);
  }, [load]);

  const reject = async (c) => {
    setBusy(c.call_id);
    try {
      await waAction("reject-call", { call_id: c.call_id, from_jid: c.from_jid });
      toast.success("Call rejected.");
      setDetail(null);
      load();
    } catch (err) {
      toast.error(waErrorMessage(err, "Could not reject the call — it may have ended."));
    } finally { setBusy(""); }
  };

  const pullRefresh = useWaPullRefresh(load);
  const callLongPressRef = useRef(null);
  const visible = (calls || []).filter((c) =>
    filter === "missed" ? c.missed
      : filter === "favorites" ? pinnedPhones.has(String(c.phone || ""))
        : true);

  // iPhone action circles, only real ones: Call opens Chats (calls
  // themselves happen on the shop phone — no dummy dialler, schedule
  // or keypad), Recent/Missed/Favorites filter the real history.
  const circles = [
    { id: "call", label: "Call", icon: "phone", 
      title: "Choose a chat — voice/video calls can only be made in WhatsApp on the shop phone",
      onClick: openChats },
    { id: "all", label: "Recent", icon: "disappearing", active: filter === "all",
      onClick: () => setFilter("all") },
    { id: "missed", label: "Missed", icon: "phone",  active: filter === "missed",
      onClick: () => setFilter("missed") },
    { id: "favorites", label: "Favorites", icon: "star",  active: filter === "favorites",
      title: "Calls from pinned chats", onClick: () => setFilter("favorites") },
  ];

  return (
    <div data-testid="whatsapp-calls-tab" className={tabCls} {...pullRefresh.handlers}>
      <WaPullIndicator pull={pullRefresh.pull} refreshing={pullRefresh.refreshing} />
      <WaTopButtons menuOpen={menuOpen} onMenu={() => setMenuOpen((v) => !v)} menuLabel="Calls options"
        onPlus={openChatsCompose} plusLabel="New chat" plusTestId="whatsapp-calls-new-chat">
        {menuOpen ? (
          <WaTopMenu label="Calls options" onClose={() => setMenuOpen(false)}>
            <WaMenuItem label="Refresh calls" icon="disappearing"
              onClick={() => { setMenuOpen(false); load(); }} />
            <WaMenuDivider />
            <WaMenuItem label="All calls" icon="calls" hint={filter === "all" ? "✓" : undefined}
              onClick={() => { setMenuOpen(false); setFilter("all"); }} />
            <WaMenuItem label="Missed calls" icon="phone" hint={filter === "missed" ? "✓" : undefined}
              onClick={() => { setMenuOpen(false); setFilter("missed"); }} />
            <WaMenuItem label="Favorites" icon="star" hint={filter === "favorites" ? "✓" : undefined}
              onClick={() => { setMenuOpen(false); setFilter("favorites"); }} />
          </WaTopMenu>
        ) : null}
      </WaTopButtons>
      <h2 className={titleCls}>Calls</h2>

      <div className="mt-2 flex gap-3 wa-no-scrollbar overflow-x-auto pb-1" role="group" aria-label="Call actions">
        {circles.map((a) => (
          <button key={a.id} type="button" title={a.title || a.label} aria-label={a.title || a.label}
            aria-pressed={a.active === undefined ? undefined : a.active} onClick={a.onClick}
            className={`flex h-[68px] w-[68px] shrink-0 flex-col items-center justify-center gap-0.5 rounded-full cursor-pointer ${
              a.active
                ? "bg-[#E5E5EA] dark:bg-[#3A3A3C] text-black dark:text-white"
                : "bg-[rgba(120,120,128,.10)] dark:bg-[rgba(120,120,128,.22)] text-[#111B21] dark:text-white"}`}>
            <WaIcon name={a.icon} className={`h-[24px] w-[24px] ${a.active ? "" : a.iconCls || ""}`} />
            <span className="text-[12px] leading-4">{a.label}</span>
          </button>
        ))}
      </div>

      <h3 className="pb-1 pt-5 text-[20px] font-bold tracking-tight text-[#111B21] dark:text-white">Recent</h3>
      {error ? <p className="text-[15px] text-[#FF3B30]">{error}</p> : null}
      {calls === null ? (
        <p className="text-[15px] text-[#8E8E93]">Loading calls…</p>
      ) : visible.length === 0 ? (
        <div className="py-10 text-center">
          <WaIcon name="calls" className="mx-auto h-10 w-10 text-[#C7C7CC]" />
          <p className="mt-3 text-[16px] font-semibold text-[#111B21] dark:text-white">
            {filter === "missed" ? "No missed calls" : filter === "favorites" ? "No favorite calls yet" : "No calls yet"}
          </p>
          <p className="mx-auto mt-1 max-w-[320px] text-[14px] text-[#8E8E93]">
            {filter === "favorites"
              ? "Pin a chat in Chats and calls from that contact will show here."
              : "Incoming WhatsApp calls to the shop number will appear here."}
          </p>
        </div>
      ) : (
        <div>
          {visible.map((c) => (
            <div key={c.id} data-testid="whatsapp-call-row" className="flex items-center gap-3 py-2 select-none"
              onContextMenu={(e) => { e.preventDefault(); setDetail(c); }}
              onPointerDown={() => { clearTimeout(callLongPressRef.current); callLongPressRef.current = setTimeout(() => setDetail(c), 500); }}
              onPointerMove={() => clearTimeout(callLongPressRef.current)}
              onPointerUp={() => clearTimeout(callLongPressRef.current)}
              onPointerCancel={() => clearTimeout(callLongPressRef.current)}>
              <WhatsAppAvatar photoUrl={c.photo_url} name={c.display_name || ""} phone={c.phone}
                className="h-[46px] w-[46px] text-[16px]"
                fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
              <div className={`flex min-w-0 flex-1 items-center gap-2 self-stretch py-1 ${rowDividerCls}`}>
                <div className="min-w-0 flex-1">
                  <p className={`truncate text-[17px] font-semibold leading-[22px] ${c.missed ? "text-[#FF3B30]" : "text-[#111B21] dark:text-white"}`}>
                    {c.display_name || (c.phone ? `+${c.phone}` : "Unknown")}
                  </p>
                  <p className="flex items-center gap-1.5 truncate text-[15px] leading-5 text-[#8E8E93]">
                    <span aria-hidden="true" className={c.missed ? "text-[#FF3B30]" : "text-[#34C759]"}>
                      {c.direction === "outgoing" ? "↗" : "↙"}
                    </span>
                    <WaIcon name={c.is_video ? "video" : "phone"} className="h-4 w-4 shrink-0" />
                    <span className="truncate">
                      {callLabel(c)}{c.is_video ? " · Video" : ""}{c.is_group ? " · Group" : ""}
                    </span>
                  </p>
                </div>
                {c.ringing ? (
                  <button type="button" data-testid="whatsapp-call-reject" disabled={busy === c.call_id}
                    onClick={() => reject(c)}
                    className="h-[34px] shrink-0 rounded-full bg-[#FF3B30] px-3.5 text-[15px] font-semibold text-white disabled:opacity-50 cursor-pointer">
                    {busy === c.call_id ? "Rejecting…" : "Reject"}
                  </button>
                ) : null}
                <span className="shrink-0 text-[14px] text-[#8E8E93]">{callDate(c.started_at)}</span>
                <button type="button" data-testid="whatsapp-call-info"
                  aria-label={`Call details for ${c.display_name || (c.phone ? `+${c.phone}` : "Unknown")}`}
                  onClick={() => setDetail(c)}
                  className="shrink-0 rounded-full text-black dark:text-white cursor-pointer">
                  <WaIcon name="info" className="h-[24px] w-[24px]" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      <p className="max-w-[560px] pt-5 text-[13px] leading-[18px] text-[#8E8E93]">
        Karobar is a linked device: it records call history and can reject a
        ringing call, but voice/video calls themselves can only be answered
        or made in WhatsApp on the shop phone.
      </p>

      {detail ? (
        <WaSheet title="Call details" onClose={() => setDetail(null)} testId="whatsapp-call-detail">
          <div className="flex flex-col items-center pt-2 text-center">
            <WhatsAppAvatar photoUrl={detail.photo_url} name={detail.display_name || ""} phone={detail.phone}
              className="h-[72px] w-[72px] text-[26px]"
              fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
            <p className={`mt-3 text-[22px] font-bold leading-7 ${detail.missed ? "text-[#FF3B30]" : "text-[#111B21] dark:text-white"}`}>
              {detail.display_name || (detail.phone ? `+${detail.phone}` : "Unknown")}
            </p>
            {detail.phone ? <p className="text-[15px] text-[#8E8E93]">+{detail.phone}</p> : null}
          </div>
          <div className="mt-5 overflow-hidden rounded-[12px] bg-white dark:bg-[#2C2C2E] divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)]">
            {[
              ["Type", `${detail.is_video ? "Video" : "Voice"} call${detail.is_group ? " · Group" : ""}`],
              ["Direction", detail.direction === "outgoing" ? "Outgoing" : "Incoming"],
              ["Status", callLabel(detail)],
              ["Date", waClock(detail.started_at)],
              ...(Number(detail.ended_at) > Number(detail.started_at)
                ? [["Duration", `${Math.max(1, Math.round((Number(detail.ended_at) - Number(detail.started_at)) / 60))} min`]]
                : []),
            ].map(([k, v]) => (
              <div key={k} className="flex items-center justify-between gap-4 px-4 py-3">
                <span className="text-[16px] text-[#111B21] dark:text-[#E9EDEF]">{k}</span>
                <span className="text-right text-[16px] text-[#8E8E93]">{v}</span>
              </div>
            ))}
          </div>
          {detail.ringing ? (
            <button type="button" data-testid="whatsapp-call-detail-reject" disabled={busy === detail.call_id}
              onClick={() => reject(detail)}
              className="mt-5 flex h-[50px] w-full items-center justify-center rounded-[12px] bg-[#FF3B30] text-[17px] font-semibold text-white disabled:opacity-50 cursor-pointer">
              {busy === detail.call_id ? "Rejecting…" : "Reject call"}
            </button>
          ) : (
            <p className="mt-4 text-center text-[13px] leading-[18px] text-[#8E8E93]">
              To call back, use WhatsApp on the shop phone — a linked device
              cannot place or answer calls.
            </p>
          )}
        </WaSheet>
      ) : null}
    </div>
  );
}

// --------------------------------------------------------------- Status
const STATUS_BG = ["#075E54", "#128C7E", "#25D366", "#34B7F1", "#7C4DFF", "#FF5722", "#111B21"];

function StatusViewer({ group, onClose, onSeen }) {
  const [idx, setIdx] = useState(0);
  const [paused, setPaused] = useState(false);
  const [drag, setDrag] = useState({ dx: 0, dy: 0 });
  const gestureRef = useRef(null);
  const swipedAtRef = useRef(0);
  const updates = group.updates;
  const cur = updates[Math.min(idx, updates.length - 1)];
  useEffect(() => { if (cur) onSeen(cur.id); }, [cur, onSeen]);
  // Mobile viewer: auto-advance every 5s, hold to pause.
  useEffect(() => {
    if (paused) return undefined;
    const t = setTimeout(() => {
      if (idx >= updates.length - 1) onClose();
      else setIdx(idx + 1);
    }, 5000);
    return () => clearTimeout(t);
  }, [idx, paused, updates.length, onClose]);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight") setIdx((i) => Math.min(i + 1, updates.length - 1));
      if (e.key === "ArrowLeft") setIdx((i) => Math.max(i - 1, 0));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, updates.length]);
  if (!cur) return null;
  const isMedia = ["image", "video", "gif", "sticker"].includes(cur.message_type) && cur.media_url;
  return (
    <div data-testid="whatsapp-status-viewer" role="dialog" aria-label={`${group.name} status`}
      data-paused={paused ? "true" : "false"} data-drag-dy={Math.round(drag.dy)}
      className="fixed inset-0 z-[140] flex items-center justify-center bg-black touch-none select-none"
      onPointerDown={(e) => { gestureRef.current = { x: e.clientX, y: e.clientY, dx: 0, dy: 0, t: Date.now() }; setPaused(true); }}
      onPointerMove={(e) => { const g = gestureRef.current; if (!g) return; g.dx = e.clientX - g.x; g.dy = Math.max(0, e.clientY - g.y); setDrag({ dx: g.dx, dy: g.dy }); }}
      onPointerUp={() => {
        const g = gestureRef.current; gestureRef.current = null; setPaused(false); setDrag({ dx: 0, dy: 0 });
        if (!g) return;
        if (g.dy > 90) { swipedAtRef.current = Date.now(); onClose(); }
        else if (g.dx < -56) { swipedAtRef.current = Date.now(); if (idx >= updates.length - 1) onClose(); else setIdx(idx + 1); }
        else if (g.dx > 56) { swipedAtRef.current = Date.now(); setIdx(Math.max(0, idx - 1)); }
      }}
      onPointerCancel={() => { gestureRef.current = null; setPaused(false); setDrag({ dx: 0, dy: 0 }); }}>
      <div className="relative flex h-full w-full max-w-[480px] flex-col"
        style={{ transform: `translate(${drag.dx * 0.35}px, ${drag.dy}px) scale(${Math.max(0.86, 1 - drag.dy / 900)})`, opacity: Math.max(0.35, 1 - drag.dy / 520), transition: gestureRef.current ? "none" : "transform .22s ease, opacity .22s ease" }}>
        <div className="absolute inset-x-0 top-0 z-10 px-3 pt-3">
          <div className="flex gap-1">
            {updates.map((u, i) => (
              <span key={u.id} className="h-[3px] flex-1 overflow-hidden rounded-full bg-white/35">
                {i < idx ? <span className="block h-full w-full bg-white" /> : null}
                {i === idx ? (
                  <span key={`${u.id}-${paused}`} data-testid="whatsapp-status-progress"
                    className="wa-status-progress block h-full bg-white"
                    style={{ animationPlayState: paused ? "paused" : "running" }} />
                ) : null}
              </span>
            ))}
          </div>
          <div className="mt-3 flex items-center gap-2.5 text-white">
            <WhatsAppAvatar photoUrl={group.photo_url} name={group.name} phone={group.phone}
              className="h-[38px] w-[38px] text-[15px]" fallbackClassName="bg-[#2A3942] text-white" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-[16px] font-semibold leading-5">{group.name}</p>
              <p className="text-[13px] text-white/75">{waTimeAgo(cur.message_timestamp)}</p>
            </div>
            <button type="button" aria-label="Close status" onClick={onClose}
              className="h-[34px] w-[34px] rounded-full text-white inline-flex items-center justify-center cursor-pointer">
              <WaIcon name="close" className="h-6 w-6" />
            </button>
          </div>
        </div>
        <div className="flex flex-1 items-center justify-center overflow-hidden px-4 py-24">
          {isMedia ? (
            <div className="max-h-full [&_img]:max-h-[70vh] [&_video]:max-h-[70vh] [&_img]:rounded-none">
              <WhatsAppMedia message={{ id: cur.id, message_type: cur.message_type, media_mime: cur.media_mime, media_path: "x" }} />
            </div>
          ) : (
            <p className="max-w-[90%] whitespace-pre-wrap break-words text-center text-[28px] font-medium leading-9 text-white">
              {cur.body || "Status update"}
            </p>
          )}
        </div>
        {isMedia && cur.body ? (
          <p className="absolute inset-x-0 bottom-8 px-6 text-center text-[16px] text-white">{cur.body}</p>
        ) : null}
        <button type="button" aria-label="Previous status" disabled={idx === 0}
          onClick={() => { if (Date.now() - swipedAtRef.current > 350) setIdx((i) => Math.max(i - 1, 0)); }}
          className="absolute inset-y-0 left-0 w-1/3 cursor-pointer disabled:cursor-default" />
        <button type="button" aria-label="Next status"
          onClick={() => { if (Date.now() - swipedAtRef.current <= 350) return; if (idx >= updates.length - 1) onClose(); else setIdx(idx + 1); }}
          className="absolute inset-y-0 right-0 w-1/3 cursor-pointer" />
      </div>
    </div>
  );
}

export function WhatsAppStatusTab() {
  const [groups, setGroups] = useState(null);
  const [error, setError] = useState("");
  const [viewing, setViewing] = useState(null);
  const [seen, setSeen] = useState(readSeen);
  const [compose, setCompose] = useState(null); // 'text' | 'media'
  const [text, setText] = useState("");
  const [bg, setBg] = useState(STATUS_BG[0]);
  const [caption, setCaption] = useState("");
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [topMenu, setTopMenu] = useState(null); // 'more' | 'add'
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/whatsapp/status-feed");
      setGroups(data?.data || []);
      setError("");
    } catch (err) {
      setError(waErrorMessage(err, "Could not load status updates."));
      setGroups([]);
    }
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [load]);

  const markSeen = useCallback((id) => {
    setSeen((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev); next.add(id); writeSeen(next); return next;
    });
  }, []);

  // WhatsApp through Baileys needs an explicit recipient list for status:
  // the sender key is distributed only to these JIDs. Send each chat's
  // real remote_jid (LID-addressed contacts must stay @lid — their phone
  // digits as @s.whatsapp.net reach nobody); fall back to the phone only
  // when it carries a country code (never a local 03xx… number). The
  // sidecar adds the shop's own JID so My Status shows on the phone.
  const recipients = async () => {
    const { data } = await axios.get("/api/whatsapp/conversations");
    const out = [];
    const seen = new Set();
    for (const c of data?.data || []) {
      if (c.is_group || c.is_status || c.blocked) continue;
      const jid = String(c.remote_jid || "");
      const phone = String(c.phone || "");
      const entry = /^\d+@(s\.whatsapp\.net|lid)$/.test(jid) ? jid
        : /^[1-9]\d{9,14}$/.test(phone) ? phone : null;
      if (entry && !seen.has(entry)) { seen.add(entry); out.push(entry); }
    }
    return out;
  };

  const post = async () => {
    setBusy(true);
    try {
      const to = await recipients();
      if (!to.length) throw new Error("No contacts to show status to yet — message a customer first.");
      let result;
      if (compose === "text") {
        result = await waAction("status-post", { text: text.trim(), recipients: to, background_color: bg });
      } else {
        const kind = file.type.startsWith("video/") ? "video" : "image";
        result = await waAction("status-post", {
          kind, media_base64: await fileToBase64(file), mime: file.type,
          caption: caption.trim() || undefined, recipients: to,
        });
      }
      if (result?.data?.warning) toast.error(result.data.warning);
      else toast.success("Status posted — visible for 24 hours.");
      setCompose(null); setText(""); setCaption(""); setFile(null);
      load();
    } catch (err) {
      toast.error(waErrorMessage(err, "Could not post status — is WhatsApp linked?"));
    } finally { setBusy(false); }
  };

  const pullRefresh = useWaPullRefresh(load);
  const mine = (groups || []).find((g) => g.mine);
  const others = (groups || []).filter((g) => !g.mine);
  const ring = (g) => (g.updates.every((u) => seen.has(u.id))
    ? "ring-[#C7C7CC] dark:ring-[#48484A]" : "ring-[#25D366]");

  // Plain white iPhone row: green ring unseen, grey ring seen, inset
  // hairline under the name — no grouped card around the list.
  const row = (g) => (
    <button key={g.key} type="button" data-testid="whatsapp-status-row" onClick={() => setViewing(g)}
      className="flex w-full items-center gap-3 py-2 text-left cursor-pointer hover:bg-[rgba(120,120,128,.06)]">
      <span className={`shrink-0 rounded-full ring-[2.5px] ring-offset-2 ring-offset-white dark:ring-offset-black ${ring(g)}`}>
        <WhatsAppAvatar photoUrl={g.photo_url} name={g.name} phone={g.phone}
          className="h-[52px] w-[52px] text-[18px]"
          fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
      </span>
      <span className={`min-w-0 flex-1 self-stretch py-1 ${rowDividerCls}`}>
        <span className="block truncate text-[17px] font-semibold leading-[22px] text-[#111B21] dark:text-white">{g.name}</span>
        <span className="block text-[15px] leading-5 text-[#8E8E93]">
          {waTimeAgo(g.updates[g.updates.length - 1]?.message_timestamp)}
          {g.updates.length > 1 ? ` · ${g.updates.length} updates` : ""}
        </span>
      </span>
    </button>
  );

  const greyCircleCls = "relative flex h-[42px] w-[42px] shrink-0 items-center justify-center rounded-full bg-[rgba(120,120,128,.10)] dark:bg-[rgba(120,120,128,.22)] text-[#111B21] dark:text-white cursor-pointer";

  return (
    <div data-testid="whatsapp-status-tab" className={tabCls} {...pullRefresh.handlers}>
      <WaPullIndicator pull={pullRefresh.pull} refreshing={pullRefresh.refreshing} />
      <WaTopButtons menuOpen={topMenu === "more"}
        onMenu={() => setTopMenu((v) => (v === "more" ? null : "more"))} menuLabel="Updates options"
        onPlus={() => setTopMenu((v) => (v === "add" ? null : "add"))} plusLabel="Add status"
        plusTestId="whatsapp-status-add">
        {topMenu === "more" ? (
          <WaTopMenu label="Updates options" onClose={() => setTopMenu(null)}>
            <WaMenuItem label="Refresh updates" icon="disappearing"
              onClick={() => { setTopMenu(null); load(); }} />
          </WaTopMenu>
        ) : topMenu === "add" ? (
          <WaTopMenu label="Add status" onClose={() => setTopMenu(null)}>
            <WaMenuItem label="Photo or video status" icon="camera"
              onClick={() => { setTopMenu(null); fileRef.current?.click(); }} />
            <WaMenuItem label="Text status" icon="edit"
              onClick={() => { setTopMenu(null); setCompose("text"); }} />
          </WaTopMenu>
        ) : null}
      </WaTopButtons>
      <h2 className={titleCls}>Updates</h2>
      <input ref={fileRef} type="file" accept="image/*,video/*" className="hidden" aria-hidden="true" tabIndex={-1}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) { setFile(f); setCompose("media"); } e.target.value = ""; }} />
      {error ? <p className="text-[15px] text-[#FF3B30]">{error}</p> : null}

      <h3 className="pb-1 pt-4 text-[22px] font-bold tracking-tight text-[#111B21] dark:text-white">Status</h3>
      <div className="flex items-center gap-3 py-1.5">
        <button type="button" data-testid={mine ? "whatsapp-my-status-view" : "whatsapp-my-status-add"}
          onClick={() => (mine ? setViewing(mine) : setCompose("text"))}
          className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer">
          {mine ? (
            <span className={`shrink-0 rounded-full ring-[2.5px] ring-offset-2 ring-offset-white dark:ring-offset-black ${ring(mine)}`}>
              <WhatsAppAvatar photoUrl={mine.photo_url} name={mine.name} phone={mine.phone}
                className="h-[52px] w-[52px] text-[18px]"
                fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
            </span>
          ) : (
            <span className="relative shrink-0">
              <WhatsAppAvatar photoUrl={null} name="My status" phone={null}
                className="h-[52px] w-[52px] text-[18px]"
                fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
              <span className="absolute -bottom-0.5 -right-0.5 flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 border-white dark:border-black bg-[#25D366] text-white">
                <WaIcon name="plus" className="h-3.5 w-3.5" />
              </span>
            </span>
          )}
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[17px] font-semibold leading-[22px] text-[#111B21] dark:text-white">My status</span>
            <span className="block truncate text-[15px] leading-5 text-[#8E8E93]">
              {mine
                ? `${waTimeAgo(mine.updates[mine.updates.length - 1]?.message_timestamp)}${mine.updates.length > 1 ? ` · ${mine.updates.length} updates` : ""}`
                : "Add status"}
            </span>
          </span>
        </button>
        <button type="button" aria-label="Upload photo or video status" title="Photo or video status"
          onClick={() => fileRef.current?.click()} className={greyCircleCls}>
          <WaIcon name="camera" className="h-[22px] w-[22px]" />
          <span className="absolute -bottom-0.5 -right-0.5 flex h-[18px] w-[18px] items-center justify-center rounded-full border-2 border-white dark:border-black bg-[#25D366] text-white">
            <WaIcon name="plus" className="h-3 w-3" />
          </span>
        </button>
        <button type="button" aria-label="Create text status" title="Text status"
          onClick={() => setCompose("text")} className={greyCircleCls}>
          <WaIcon name="edit" className="h-[21px] w-[21px]" />
        </button>
      </div>

      <h3 className="pb-0.5 pt-5 text-[15px] font-semibold text-[#8E8E93]">Recent updates</h3>
      {groups === null ? (
        <p className="py-2 text-[15px] text-[#8E8E93]">Loading status…</p>
      ) : others.length === 0 ? (
        <p className="py-3 text-[15px] leading-5 text-[#8E8E93]">
          No status updates from contacts in the last 24 hours. New ones appear here automatically while WhatsApp is linked.
        </p>
      ) : (
        <div>{others.map(row)}</div>
      )}

      {viewing ? <StatusViewer group={viewing} onClose={() => setViewing(null)} onSeen={markSeen} /> : null}

      {compose ? (
        <WaSheet title={compose === "text" ? "Text status" : "Photo / video status"}
          onClose={() => !busy && setCompose(null)} testId="whatsapp-status-compose">
          {compose === "text" ? (
            <>
              <div className="flex min-h-[220px] items-center justify-center rounded-[14px] px-5 py-6" style={{ background: bg }}>
                <textarea autoFocus rows={3} value={text} onChange={(e) => setText(e.target.value.slice(0, 700))}
                  placeholder="Type a status" aria-label="Status text"
                  className="w-full resize-none bg-transparent text-center text-[26px] font-medium leading-8 text-white placeholder-white/60 outline-none" />
              </div>
              <div className="mt-4 flex justify-center gap-2.5" role="radiogroup" aria-label="Background colour">
                {STATUS_BG.map((c) => (
                  <button key={c} type="button" role="radio" aria-checked={bg === c} aria-label={`Background ${c}`}
                    onClick={() => setBg(c)}
                    className={`h-[34px] w-[34px] rounded-full cursor-pointer ${bg === c ? "ring-2 ring-[#008069] ring-offset-2" : ""}`}
                    style={{ background: c }} />
                ))}
              </div>
            </>
          ) : (
            <>
              <p className="flex items-center gap-2 text-[15px] text-[#111B21] dark:text-[#E9EDEF]">
                <WaIcon name={file?.type.startsWith("video/") ? "video" : "photo"} className="h-5 w-5 text-[#008069]" />
                <span className="truncate">{file?.name}</span>
              </p>
              <input value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="Add a caption…"
                aria-label="Status caption"
                className="mt-4 w-full rounded-[12px] bg-white dark:bg-[#2C2C2E] px-3.5 py-3 text-[16px] text-[#111B21] dark:text-[#E9EDEF] outline-none" />
            </>
          )}
          <button type="button" data-testid="whatsapp-status-post" disabled={busy || (compose === "text" ? !text.trim() : !file)}
            onClick={post}
            className="mt-5 flex h-[50px] w-full items-center justify-center gap-2 rounded-[12px] bg-[#25D366] text-[17px] font-semibold text-white disabled:opacity-50 cursor-pointer">
            <WaIcon name="send" className="h-5 w-5" />
            {busy ? "Posting…" : "Post status"}
          </button>
          <p className="mt-2.5 text-center text-[13px] text-[#8E8E93]">Visible to your WhatsApp contacts for 24 hours.</p>
        </WaSheet>
      ) : null}
    </div>
  );
}
