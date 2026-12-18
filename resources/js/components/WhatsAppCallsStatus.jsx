// WhatsApp iPhone Calls + Status tabs (2026-12-18, Malik: message
// section, call section, status view/create/upload, settings).
//
// Calls: honest history from GET /api/whatsapp/calls (sidecar forwards
// Baileys `call` signalling). Baileys has no call-media API, so there
// are NO answer/place-call buttons — a ringing call can be rejected
// (real reject-call action), and the screen says plainly that calls
// themselves happen on the shop phone. No dummy controls.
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
import { WaIcon, WaNavButton, WaSheet } from "./WhatsAppIos.jsx";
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

const titleCls = "px-1 pb-2 text-[34px] leading-10 font-bold tracking-tight text-[#111B21] dark:text-white";
const cardCls = "overflow-hidden rounded-[12px] bg-white dark:bg-[#1C1C1E] divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)]";

// ---------------------------------------------------------------- Calls
export function WhatsAppCallsTab() {
  const [calls, setCalls] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/whatsapp/calls");
      setCalls(data?.data || []);
      setError("");
    } catch (err) {
      setError(waErrorMessage(err, "Could not load call history."));
      setCalls([]);
    }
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
      load();
    } catch (err) {
      toast.error(waErrorMessage(err, "Could not reject the call — it may have ended."));
    } finally { setBusy(""); }
  };

  return (
    <div data-testid="whatsapp-calls-tab">
      <div className="flex items-end justify-between">
        <h2 className={titleCls}>Calls</h2>
        <WaNavButton icon="calls" label="Refresh calls" onClick={load} />
      </div>
      <p className="mx-1 mb-3 rounded-[12px] bg-[#F2F2F7] dark:bg-[#1C1C1E] px-3.5 py-3 text-[14px] leading-5 text-[#3A3A3C] dark:text-[#D1D1D6]">
        Karobar is a linked device: it records call history and can reject a
        ringing call, but voice/video calls themselves can only be answered
        or made in WhatsApp on the shop phone.
      </p>
      {error ? <p className="px-1 text-[15px] text-[#FF3B30]">{error}</p> : null}
      {calls === null ? (
        <p className="px-1 text-[15px] text-[#8E8E93]">Loading calls…</p>
      ) : calls.length === 0 ? (
        <div className="px-1 py-10 text-center">
          <WaIcon name="calls" className="mx-auto h-10 w-10 text-[#C7C7CC]" />
          <p className="mt-3 text-[16px] font-semibold text-[#111B21] dark:text-white">No calls yet</p>
          <p className="mt-1 text-[14px] text-[#8E8E93]">Incoming WhatsApp calls to the shop number will appear here.</p>
        </div>
      ) : (
        <div className={cardCls}>
          {calls.map((c) => (
            <div key={c.id} data-testid="whatsapp-call-row" className="flex items-center gap-3 px-3.5 py-2.5">
              <WhatsAppAvatar photoUrl={c.photo_url} name={c.display_name || ""} phone={c.phone}
                className="h-[44px] w-[44px] text-[16px]"
                fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
              <div className="min-w-0 flex-1">
                <p className={`truncate text-[16px] font-medium ${c.missed ? "text-[#FF3B30]" : "text-[#111B21] dark:text-[#E9EDEF]"}`}>
                  {c.display_name || (c.phone ? `+${c.phone}` : "Unknown")}
                </p>
                <p className="flex items-center gap-1.5 text-[14px] text-[#8E8E93]">
                  <WaIcon name={c.is_video ? "video" : "phone"} className="h-4 w-4" />
                  {c.ringing ? "Incoming call…" : c.missed ? "Missed" : c.status === "reject" ? "Rejected"
                    : c.status === "accept" ? "Answered on phone" : "Incoming"}
                  {c.is_group ? " · Group" : ""} · {waClock(c.started_at)}
                </p>
              </div>
              {c.ringing ? (
                <button type="button" data-testid="whatsapp-call-reject" disabled={busy === c.call_id}
                  onClick={() => reject(c)}
                  className="h-[36px] shrink-0 rounded-full bg-[#FF3B30] px-4 text-[15px] font-semibold text-white disabled:opacity-50 cursor-pointer">
                  {busy === c.call_id ? "Rejecting…" : "Reject"}
                </button>
              ) : (
                <WaIcon name={c.is_video ? "video" : "phone"} className="h-[22px] w-[22px] shrink-0 text-[#008069] dark:text-[#25D366]" />
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// --------------------------------------------------------------- Status
const STATUS_BG = ["#075E54", "#128C7E", "#25D366", "#34B7F1", "#7C4DFF", "#FF5722", "#111B21"];

function StatusViewer({ group, onClose, onSeen }) {
  const [idx, setIdx] = useState(0);
  const updates = group.updates;
  const cur = updates[Math.min(idx, updates.length - 1)];
  useEffect(() => { if (cur) onSeen(cur.id); }, [cur, onSeen]);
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
      className="fixed inset-0 z-[140] flex items-center justify-center bg-black">
      <div className="relative flex h-full w-full max-w-[480px] flex-col">
        <div className="absolute inset-x-0 top-0 z-10 px-3 pt-3">
          <div className="flex gap-1">
            {updates.map((u, i) => (
              <span key={u.id} className={`h-[3px] flex-1 rounded-full ${i <= idx ? "bg-white" : "bg-white/35"}`} />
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
          onClick={() => setIdx((i) => Math.max(i - 1, 0))}
          className="absolute inset-y-0 left-0 w-1/3 cursor-pointer disabled:cursor-default" />
        <button type="button" aria-label="Next status"
          onClick={() => (idx >= updates.length - 1 ? onClose() : setIdx(idx + 1))}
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

  const mine = (groups || []).find((g) => g.mine);
  const others = (groups || []).filter((g) => !g.mine);
  const ring = (g) => (g.updates.every((u) => seen.has(u.id))
    ? "ring-[#C7C7CC] dark:ring-[#48484A]" : "ring-[#25D366]");

  const row = (g) => (
    <button key={g.key} type="button" data-testid="whatsapp-status-row" onClick={() => setViewing(g)}
      className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left cursor-pointer hover:bg-[rgba(120,120,128,.08)]">
      <span className={`rounded-full ring-[2.5px] ring-offset-2 ring-offset-white dark:ring-offset-[#1C1C1E] ${ring(g)}`}>
        <WhatsAppAvatar photoUrl={g.photo_url} name={g.name} phone={g.phone}
          className="h-[52px] w-[52px] text-[18px]"
          fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[16px] font-medium text-[#111B21] dark:text-[#E9EDEF]">{g.name}</span>
        <span className="block text-[14px] text-[#8E8E93]">
          {waTimeAgo(g.updates[g.updates.length - 1]?.message_timestamp)}
          {g.updates.length > 1 ? ` · ${g.updates.length} updates` : ""}
        </span>
      </span>
    </button>
  );

  return (
    <div data-testid="whatsapp-status-tab">
      <div className="flex items-end justify-between">
        <h2 className={titleCls}>Status</h2>
        <div className="flex gap-2 pb-2">
          <WaNavButton icon="edit" label="Create text status" onClick={() => setCompose("text")} />
          <WaNavButton icon="camera" label="Upload photo or video status" onClick={() => fileRef.current?.click()} />
        </div>
      </div>
      <input ref={fileRef} type="file" accept="image/*,video/*" className="hidden" aria-hidden="true" tabIndex={-1}
        onChange={(e) => { const f = e.target.files?.[0]; if (f) { setFile(f); setCompose("media"); } e.target.value = ""; }} />
      {error ? <p className="px-1 text-[15px] text-[#FF3B30]">{error}</p> : null}

      <div className={cardCls}>
        {mine ? row(mine) : (
          <button type="button" data-testid="whatsapp-my-status-add" onClick={() => setCompose("text")}
            className="flex w-full items-center gap-3 px-3.5 py-2.5 text-left cursor-pointer hover:bg-[rgba(120,120,128,.08)]">
            <span className="relative">
              <WhatsAppAvatar photoUrl={null} name="My Status" phone={null}
                className="h-[52px] w-[52px] text-[18px]"
                fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
              <span className="absolute -bottom-0.5 -right-0.5 flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 border-white dark:border-[#1C1C1E] bg-[#25D366] text-white">
                <WaIcon name="plus" className="h-3.5 w-3.5" />
              </span>
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[16px] font-medium text-[#111B21] dark:text-[#E9EDEF]">My Status</span>
              <span className="block text-[14px] text-[#8E8E93]">Tap to add status update</span>
            </span>
          </button>
        )}
      </div>

      <h3 className="px-1 pb-1.5 pt-5 text-[13px] uppercase tracking-wide text-[#8E8E93]">Recent updates</h3>
      {groups === null ? (
        <p className="px-1 text-[15px] text-[#8E8E93]">Loading status…</p>
      ) : others.length === 0 ? (
        <p className="px-1 py-4 text-[15px] text-[#8E8E93]">
          No status updates from contacts in the last 24 hours. New ones appear here automatically while WhatsApp is linked.
        </p>
      ) : (
        <div className={cardCls}>{others.map(row)}</div>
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
