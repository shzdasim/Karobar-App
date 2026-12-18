// WhatsApp full-features UI pieces (2026-12-18): message menu, attach
// menu, composer modals (poll/location/contact), forward picker, chat
// header menu, compose menu (new chat/group/broadcast/status/starred/
// join group) and the shared POST /api/whatsapp/action helper.
//
// Every control here calls the real action API through callbacks the
// inbox supplies — there are no dummy buttons. Anything WhatsApp cannot
// do through the linked-device protocol (voice/video calls, report) is
// an honest note in Settings, never a fake button.
import React, { useEffect, useRef, useState } from "react";
import axios from "axios";
import { WaActionSheet, WaIcon, WaMenuDivider, WaMenuItem, WaSheet, WaSwitch, waMenuCls } from "./WhatsAppIos.jsx";

// One door for every full-feature action:
// POST /api/whatsapp/action {action, phone, jid?, ...payload}
//   -> {ok, message_id?, data?, message?}
export async function waAction(action, payload = {}) {
  const { data } = await axios.post("/api/whatsapp/action", {
    action,
    ...payload,
  });
  if (data && data.ok === false) {
    throw new Error(data.message || `WhatsApp action failed: ${action}`);
  }
  return data || { ok: true };
}

export function waErrorMessage(err, fallback) {
  return err?.response?.data?.message || err?.message || fallback;
}

// Provider message id for target_id / reply_to: the server rows carry
// provider_id (contract); older rows fall back to the local id.
export function providerIdOf(m) {
  return m?.provider_id || m?.wa_message_id || m?.message_id || m?.id;
}
export function isFromMe(m) {
  return m?.direction === "outbound" || m?.from_me === true || m?.from_me === 1;
}

export const REACTION_EMOJIS = ["❤️", "😂", "😮", "😢", "🙏", "👍"];
export const COMPOSER_EMOJIS = [
  "😀", "😂", "😍", "🙏", "👍", "❤️", "😮", "😢", "😡", "🎉",
  "👌", "🙌", "💯", "🔥", "✅", "⏰", "📦", "💊", "🏥", "🚚",
];
export const DISAPPEARING_OPTIONS = [
  { label: "Off", seconds: 0 },
  { label: "24 hours", seconds: 86400 },
  { label: "7 days", seconds: 604800 },
  { label: "90 days", seconds: 7776000 },
];

const menuCls = waMenuCls;
const MenuItem = WaMenuItem;

// Close menus on outside click / Escape (shared by all popovers here).
export function useDismiss(open, onClose) {
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) onClose();
    };
    const onKey = (e) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);
  return ref;
}

// ---- Message long-press / hover-chevron menu -------------------------
export function MessageMenu({ message, canReply, onClose, onReact, onReply, onEdit, onDeleteEveryone, onDeleteForMe, onForward, onStar, onPin, onCopy, onDownload }) {
  const ref = useDismiss(true, onClose);
  const mine = isFromMe(message);
  const hasText = Boolean((message.body || "").trim());
  const hasMedia = Boolean(message.media_path);
  return (
    <div ref={ref} data-testid="whatsapp-message-menu" role="menu" aria-label="Message actions" className={`${menuCls} bottom-full mb-1 ${mine ? "right-0" : "left-0"}`}>
      {canReply && (
        <div data-testid="whatsapp-reaction-pill" className="mx-2 mt-1.5 mb-1 flex items-center justify-between rounded-full bg-[rgba(120,120,128,.14)] dark:bg-[rgba(120,120,128,.28)] px-2 py-1" aria-label="React to message">
          {REACTION_EMOJIS.map((emoji) => (
            <button key={emoji} type="button" aria-label={`React ${emoji}`} title={`React ${emoji}`}
              onClick={() => onReact(emoji)}
              className="h-9 w-9 rounded-full text-[20px] leading-none hover:bg-[rgba(120,120,128,.16)] hover:scale-110 transition cursor-pointer">
              {emoji}
            </button>
          ))}
          {message.reaction ? (
            <button type="button" aria-label="Remove reaction" title="Remove reaction"
              onClick={() => onReact("")}
              className="h-9 w-9 rounded-full text-[#8E8E93] hover:bg-[rgba(120,120,128,.16)] inline-flex items-center justify-center cursor-pointer"><WaIcon name="close" className="w-4 h-4" /></button>
          ) : null}
        </div>
      )}
      {canReply && <MenuItem label="Reply" icon="reply" onClick={onReply} />}
      {canReply && mine && hasText && !message.deleted_at && <MenuItem label="Edit" icon="edit" onClick={onEdit} />}
      {canReply && <MenuItem label="Forward" icon="forward" onClick={onForward} />}
      {canReply && <MenuItem label={message.starred ? "Unstar" : "Star"} icon="star" onClick={onStar} />}
      {canReply && onPin ? <MenuItem label="Pin" hint="7 days" icon="pin" onClick={onPin} /> : null}
      {hasText && <MenuItem label="Copy" icon="copy" onClick={onCopy} />}
      {hasMedia && <MenuItem label="Save" icon="document" onClick={onDownload} />}
      {canReply && <WaMenuDivider />}
      {canReply && mine && !message.deleted_at && (
        <MenuItem label="Delete for everyone" icon="trash" danger onClick={onDeleteEveryone} />
      )}
      {canReply && <MenuItem label="Delete for me" icon="trash" danger onClick={onDeleteForMe} />}
    </div>
  );
}

// ---- Composer attach (+) menu ----------------------------------------
export function AttachMenu({ viewOnce, onViewOnceChange, onPick, onModal, onClose }) {
  const ref = useDismiss(true, onClose);
  const tiles = [
    ["Document", "document", "#7F66FF", () => onPick("document")],
    ["Photos", "photo", "#FF2D55", () => onPick("photo-video")],
    ["Camera", "camera", "#FF3B30", () => onPick("photo-video")],
    ["Audio", "audio", "#FF9500", () => onPick("audio")],
    ["Sticker", "emoji", "#34C759", () => onPick("sticker")],
    ["GIF", "gif", "#00C7BE", () => onPick("gif")],
    ["Poll", "poll", "#FFCC00", () => onModal("poll")],
    ["Location", "location", "#30B0C7", () => onModal("location")],
    ["Contact", "contact", "#007AFF", () => onModal("contact")],
  ];
  return (
    <div ref={ref} data-testid="whatsapp-attach-menu" role="menu" aria-label="Attach"
      className="wa-menu absolute z-50 bottom-full left-0 mb-2 w-[300px] rounded-[18px] p-3 shadow-2xl border border-[rgba(60,60,67,.15)] dark:border-[rgba(84,84,88,.45)] bg-white/85 dark:bg-[#1C1C1E]/90 backdrop-blur-xl text-[#111B21] dark:text-[#E9EDEF]">
      <div className="grid grid-cols-3 gap-1">
        {tiles.map(([label, icon, color, run]) => (
          <button key={label} type="button" onClick={run}
            className="flex flex-col items-center gap-1.5 py-2.5 rounded-[12px] hover:bg-[rgba(120,120,128,.12)] cursor-pointer">
            <span className="h-[52px] w-[52px] rounded-full inline-flex items-center justify-center text-white" style={{ background: color }}>
              <WaIcon name={icon} className="w-[26px] h-[26px]" />
            </span>
            <span className="text-[12px] leading-4">{label}</span>
          </button>
        ))}
      </div>
      <div className="mt-1 flex items-center justify-between gap-3 px-2 py-2 border-t border-[rgba(60,60,67,.12)] dark:border-[rgba(84,84,88,.35)]">
        <span className="flex items-center gap-2 text-[15px]"><WaIcon name="viewOnce" className="w-5 h-5 text-[#8E8E93]" />View once</span>
        <WaSwitch checked={viewOnce} onChange={onViewOnceChange} label="Send photo or video as view once" />
      </div>
    </div>
  );
}

export function EmojiRow({ onPick }) {
  return (
    <div data-testid="whatsapp-emoji-row" className="flex flex-wrap gap-0.5 px-2 py-1.5" aria-label="Insert emoji">
      {COMPOSER_EMOJIS.map((emoji) => (
        <button key={emoji} type="button" aria-label={`Insert ${emoji}`} onClick={() => onPick(emoji)}
          className="h-9 w-9 rounded-full text-[20px] leading-none hover:bg-[rgba(120,120,128,.16)] cursor-pointer">
          {emoji}
        </button>
      ))}
    </div>
  );
}

// ---- Modal shell ------------------------------------------------------
export function WaModal({ title, onClose, children, testId = "whatsapp-action-modal" }) {
  return <WaSheet title={title} onClose={onClose} testId={testId}>{children}</WaSheet>;
}

export const waInputCls =
  "w-full rounded-[10px] bg-white dark:bg-[#2C2C2E] px-3 py-2.5 text-[16px] text-[#111B21] dark:text-[#E9EDEF] placeholder-[#8E8E93] outline-none border border-[rgba(60,60,67,.12)] dark:border-[rgba(84,84,88,.4)]";
export const waPrimaryBtnCls =
  "w-full h-11 rounded-[12px] bg-[#25D366] text-white text-[16px] font-semibold disabled:bg-[#C7C7CC] dark:disabled:bg-[#48484A] disabled:cursor-not-allowed cursor-pointer";
export const waLabelCls = "block text-[13px] font-medium text-[#667781] dark:text-[#8696A0] mb-1 mt-3";

export function PollModal({ busy, onClose, onSubmit }) {
  const [name, setName] = useState("");
  const [options, setOptions] = useState(["", ""]);
  const [selectable, setSelectable] = useState(1);
  const clean = options.map((o) => o.trim()).filter(Boolean);
  return (
    <WaModal title="Create poll" onClose={onClose}>
      <label className={waLabelCls} htmlFor="wa-poll-name">Question</label>
      <input id="wa-poll-name" className={waInputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="Ask a question" autoFocus />
      {options.map((opt, i) => (
        <div key={i}>
          <label className={waLabelCls} htmlFor={`wa-poll-opt-${i}`}>Option {i + 1}</label>
          <input id={`wa-poll-opt-${i}`} className={waInputCls} value={opt}
            onChange={(e) => setOptions(options.map((o, j) => (j === i ? e.target.value : o)))} placeholder={`Option ${i + 1}`} />
        </div>
      ))}
      {options.length < 12 && (
        <button type="button" onClick={() => setOptions([...options, ""])} className="mt-3 text-[15px] font-medium text-[#008069] dark:text-[#25D366] cursor-pointer">
          <span className="inline-flex items-center gap-1"><WaIcon name="plus" className="w-4 h-4" />Add option</span>
        </button>
      )}
      <label className={waLabelCls} htmlFor="wa-poll-count">How many options can be selected?</label>
      <input id="wa-poll-count" type="number" min="1" max={Math.max(clean.length, 1)} className={waInputCls}
        value={selectable} onChange={(e) => setSelectable(Number(e.target.value) || 1)} />
      <button type="button" disabled={busy || !name.trim() || clean.length < 2} className={`${waPrimaryBtnCls} mt-5`}
        onClick={() => onSubmit({ name: name.trim(), options: clean, selectable_count: Math.min(Math.max(selectable, 1), clean.length) })}>
        {busy ? "Sending…" : "Send poll"}
      </button>
    </WaModal>
  );
}

export function LocationModal({ busy, onClose, onSubmit }) {
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [geoError, setGeoError] = useState("");
  const canGeo = typeof navigator !== "undefined" && Boolean(navigator.geolocation);
  const useMine = () => {
    setGeoError("");
    navigator.geolocation.getCurrentPosition(
      (pos) => { setLat(String(pos.coords.latitude)); setLng(String(pos.coords.longitude)); },
      () => setGeoError("Could not read this device's location — type the coordinates instead.")
    );
  };
  const valid = Number.isFinite(Number(lat)) && lat !== "" && Number.isFinite(Number(lng)) && lng !== "";
  return (
    <WaModal title="Send location" onClose={onClose}>
      {canGeo && (
        <button type="button" onClick={useMine} className="w-full h-11 rounded-[12px] bg-white dark:bg-[#2C2C2E] text-[15px] font-medium text-[#008069] dark:text-[#25D366] cursor-pointer">
          <span className="inline-flex items-center gap-2"><WaIcon name="location" className="w-5 h-5" />Send my current location</span>
        </button>
      )}
      {geoError && <p className="mt-2 text-[13px] text-[#FF3B30]">{geoError}</p>}
      <label className={waLabelCls} htmlFor="wa-loc-lat">Latitude</label>
      <input id="wa-loc-lat" inputMode="decimal" className={waInputCls} value={lat} onChange={(e) => setLat(e.target.value)} placeholder="e.g. 33.7294" />
      <label className={waLabelCls} htmlFor="wa-loc-lng">Longitude</label>
      <input id="wa-loc-lng" inputMode="decimal" className={waInputCls} value={lng} onChange={(e) => setLng(e.target.value)} placeholder="e.g. 73.0931" />
      <label className={waLabelCls} htmlFor="wa-loc-name">Place name (optional)</label>
      <input id="wa-loc-name" className={waInputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="City Pharmacy" />
      <label className={waLabelCls} htmlFor="wa-loc-address">Address (optional)</label>
      <input id="wa-loc-address" className={waInputCls} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="Street address" />
      <button type="button" disabled={busy || !valid} className={`${waPrimaryBtnCls} mt-5`}
        onClick={() => onSubmit({ latitude: Number(lat), longitude: Number(lng), name: name.trim(), address: address.trim() })}>
        {busy ? "Sending…" : "Send location"}
      </button>
    </WaModal>
  );
}

export function ContactModal({ busy, onClose, onSubmit }) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  return (
    <WaModal title="Send contact" onClose={onClose}>
      <label className={waLabelCls} htmlFor="wa-contact-name">Name</label>
      <input id="wa-contact-name" className={waInputCls} value={name} onChange={(e) => setName(e.target.value)} placeholder="Contact name" autoFocus />
      <label className={waLabelCls} htmlFor="wa-contact-phone">Phone (with country code)</label>
      <input id="wa-contact-phone" inputMode="tel" className={waInputCls} value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="923001234567" />
      <button type="button" disabled={busy || !name.trim() || phone.replace(/\D/g, "").length < 7} className={`${waPrimaryBtnCls} mt-5`}
        onClick={() => onSubmit({ name: name.trim(), phone: phone.replace(/\D/g, "") })}>
        {busy ? "Sending…" : "Send contact"}
      </button>
    </WaModal>
  );
}

// Contact checklist shared by forward / new group / broadcast.
export function ContactChecklist({ conversations, selected, onToggle, displayName }) {
  const [q, setQ] = useState("");
  const rows = conversations.filter((c) => {
    const needle = q.trim().toLowerCase();
    if (!needle) return true;
    return displayName(c).toLowerCase().includes(needle) || String(c.phone).includes(needle);
  });
  return (
    <div>
      <input className={waInputCls} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search contacts" aria-label="Search contacts" />
      <div className="mt-2 max-h-[300px] overflow-y-auto rounded-[10px] bg-white dark:bg-[#2C2C2E] divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)]">
        {rows.length === 0 ? (
          <p className="px-3 py-3 text-[14px] text-[#8E8E93]">No chats match.</p>
        ) : rows.map((c) => (
          <label key={c.phone} className="flex items-center gap-3 px-3 py-2.5 cursor-pointer">
            <input type="checkbox" checked={selected.includes(c.phone)} onChange={() => onToggle(c.phone)} className="h-5 w-5 accent-[#25D366]" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[15px] font-medium">{displayName(c)}{c.is_group ? " · Group" : ""}</span>
              <span className="block text-[13px] text-[#8E8E93]">+{c.phone}</span>
            </span>
          </label>
        ))}
      </div>
    </div>
  );
}

// ---- Chat header (…) menu --------------------------------------------
export function ChatHeaderMenu({ conv, onClose, onInfo, onSearch, onMute, onArchive, onPin, onDisappearing, onBlock, onClear, onDelete }) {
  const ref = useDismiss(true, onClose);
  const [showDisappearing, setShowDisappearing] = useState(false);
  const muted = conv.mute_end_time && Number(conv.mute_end_time) * 1000 > Date.now();
  const archived = Number(conv.archived) === 1;
  const pinned = Boolean(conv.pinned_at);
  const blocked = Boolean(conv.blocked);
  const current = Number(conv.disappearing_seconds || 0);
  return (
    <div ref={ref} data-testid="whatsapp-chat-header-menu" role="menu" aria-label="Chat actions" className={`${menuCls} top-full right-0 mt-1`}>
      <MenuItem label={conv.is_group ? "Group info" : "Contact info"} icon="contact" onClick={onInfo} />
      <MenuItem label="Search" icon="search" onClick={onSearch} />
      <MenuItem label={muted ? "Unmute" : "Mute"} hint={muted ? undefined : "8 hours"} icon={muted ? "bell" : "mute"} onClick={() => onMute(!muted)} />
      <MenuItem label={archived ? "Unarchive chat" : "Archive chat"} icon="archive" onClick={() => onArchive(!archived)} />
      <MenuItem label={pinned ? "Unpin chat" : "Pin chat"} icon="pin" onClick={() => onPin(!pinned)} />
      <MenuItem label="Disappearing messages" icon="disappearing" hint={DISAPPEARING_OPTIONS.find((o) => o.seconds === current)?.label || "Off"}
        onClick={() => setShowDisappearing((v) => !v)} />
      {showDisappearing && DISAPPEARING_OPTIONS.map((o) => (
        <MenuItem key={o.seconds} label={o.label} icon={current === o.seconds ? "check" : undefined}
          onClick={() => onDisappearing(o.seconds)} />
      ))}
      {!conv.is_group && <MenuItem label={blocked ? "Unblock" : "Block"} icon="block" danger={!blocked} onClick={() => onBlock(!blocked)} />}
      <MenuItem label="Clear chat" icon="trash" danger onClick={onClear} />
      <MenuItem label="Delete chat" icon="trash" danger onClick={onDelete} />
    </div>
  );
}

// ---- Chat-row context menu -------------------------------------------
export function ChatRowMenu({ conv, onClose, onArchive, onMute, onPin, onBlock }) {
  const ref = useDismiss(true, onClose);
  const muted = conv.mute_end_time && Number(conv.mute_end_time) * 1000 > Date.now();
  const archived = Number(conv.archived) === 1;
  const pinned = Boolean(conv.pinned_at);
  return (
    <div ref={ref} data-testid="whatsapp-chat-row-menu" role="menu" aria-label="Chat row actions" className={`${menuCls} right-2 top-10`}>
      <MenuItem label={archived ? "Unarchive" : "Archive"} icon="archive" onClick={() => onArchive(!archived)} />
      <MenuItem label={muted ? "Unmute" : "Mute"} hint={muted ? undefined : "8 hours"} icon={muted ? "bell" : "mute"} onClick={() => onMute(!muted)} />
      <MenuItem label={pinned ? "Unpin" : "Pin"} icon="pin" onClick={() => onPin(!pinned)} />
      {!conv.is_group && <MenuItem label={conv.blocked ? "Unblock" : "Block"} icon="block" danger={!conv.blocked} onClick={() => onBlock(!conv.blocked)} />}
    </div>
  );
}

// ---- Compose (new chat / group / broadcast / status / starred) -------
export function ComposeMenu({ onClose, onPick }) {
  const ref = useDismiss(true, onClose);
  return (
    <div ref={ref} data-testid="whatsapp-compose-menu" role="menu" aria-label="New" className={`${menuCls} right-0 top-full mt-1`}>
      <MenuItem label="New chat" icon="chat" tile="#25D366" onClick={() => onPick("new-chat")} />
      <MenuItem label="New group" icon="group" tile="#00A884" onClick={() => onPick("new-group")} />
      <MenuItem label="Join group" icon="link" tile="#007AFF" onClick={() => onPick("join-group")} />
      <MenuItem label="Broadcast message" icon="broadcast" tile="#FF9500" onClick={() => onPick("broadcast")} />
      <MenuItem label="Post status" icon="status" tile="#34C759" onClick={() => onPick("status")} />
      <WaMenuDivider />
      <MenuItem label="Starred messages" icon="star" tile="#FFCC00" onClick={() => onPick("starred")} />
    </div>
  );
}

export function ConfirmModal({ title, body, confirmLabel, busy, onClose, onConfirm }) {
  return <WaActionSheet title={title} body={body} confirmLabel={confirmLabel} busy={busy} onClose={onClose} onConfirm={onConfirm} />;
}

// Read a File/Blob as the base64 payload send-media expects.
export function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || "").split(",")[1] || "");
    reader.onerror = () => reject(new Error("Could not read that file."));
    reader.readAsDataURL(file);
  });
}
