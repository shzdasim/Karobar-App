// WhatsApp Business iPhone UI kit (2026-12-18, Malik's screenshots):
// monochrome large titles, grouped rounded cards, and the floating
// white-blur pill tab bar — Updates / Calls / Tools / Chats / Settings,
// selected tab on a grey pill with a black filled glyph, unselected
// tabs black outline. Tab glyphs are custom-drawn (outline + filled
// variants, currentColor/stroke); the rest are SF-Symbols-style
// Heroicons outline. Every control built from this kit is wired to a
// real action by its caller — no decorative/dummy buttons.
import React, { useEffect, useRef, useState } from "react";
import {
  ArchiveBoxIcon, ArrowUturnLeftIcon, ArrowUturnRightIcon, BellIcon,
  BellSlashIcon, BookmarkIcon, CameraIcon, ChartBarIcon, ChatBubbleLeftIcon,
  CheckIcon, ChevronLeftIcon, ChevronRightIcon,
  CircleStackIcon, ClockIcon, DocumentIcon, DocumentDuplicateIcon,
  EllipsisHorizontalIcon, EyeIcon, FaceSmileIcon, FilmIcon, HandRaisedIcon,
  LinkIcon, MagnifyingGlassIcon, MapPinIcon, MicrophoneIcon, MusicalNoteIcon,
  PaperAirplaneIcon, PencilSquareIcon, PhotoIcon, PlusIcon,
  SpeakerWaveIcon, StarIcon, TrashIcon, UserCircleIcon, UserGroupIcon,
  PhoneIcon, VideoCameraIcon, ShieldCheckIcon, QuestionMarkCircleIcon,
  InformationCircleIcon, DevicePhoneMobileIcon, ArrowDownTrayIcon,
  UserPlusIcon, UsersIcon, XMarkIcon,
} from "@heroicons/react/24/outline";
import { PhoneIcon as PhoneSolidIcon } from "@heroicons/react/24/solid";

// WhatsApp Business iPhone tab order (Malik's screenshots). Shared by
// the full page and the Topbar popup so they can never drift apart.
export const WA_TABS = [
  { id: "updates", label: "Updates", icon: "updates" },
  { id: "calls", label: "Calls", icon: "calls" },
  { id: "tools", label: "Tools", icon: "tools" },
  { id: "chats", label: "Chats", icon: "chats" },
  { id: "settings", label: "Settings", icon: "settings" },
];

// Icon name -> component, so menus declare `icon: "reply"` like SF Symbols.
// `updates` / `tools` / `chats` / `settings` are the custom tab glyphs
// below (they accept `filled`); `status` stays as a legacy alias.
export const WA_ICONS = {
  archive: ArchiveBoxIcon, reply: ArrowUturnLeftIcon, forward: ArrowUturnRightIcon,
  bell: BellIcon, mute: BellSlashIcon, pin: PinIcon, camera: CameraIcon,
  poll: ChartBarIcon, chat: ChatBubbleLeftIcon, chats: ChatsIcon,
  check: CheckIcon, back: ChevronLeftIcon, chevron: ChevronRightIcon,
  updates: UpdatesIcon, status: UpdatesIcon, tools: ToolsIcon,
  disappearing: ClockIcon, settings: SettingsIcon,
  document: DocumentIcon, copy: DocumentDuplicateIcon, more: EllipsisHorizontalIcon,
  viewOnce: EyeIcon, emoji: FaceSmileIcon, gif: FilmIcon, block: HandRaisedIcon,
  link: LinkIcon, search: MagnifyingGlassIcon, location: MapPinIcon,
  mic: MicrophoneIcon, audio: MusicalNoteIcon, send: PaperAirplaneIcon,
  edit: PencilSquareIcon, photo: PhotoIcon, plus: PlusIcon,
  broadcast: SpeakerWaveIcon, star: StarIcon, trash: TrashIcon,
  contact: UserCircleIcon, group: UserGroupIcon, addUser: UserPlusIcon,
  calls: PhoneIcon, phone: PhoneIcon, video: VideoCameraIcon,
  shield: ShieldCheckIcon, help: QuestionMarkCircleIcon,
  info: InformationCircleIcon, device: DevicePhoneMobileIcon,
  download: ArrowDownTrayIcon, storage: CircleStackIcon,
  users: UsersIcon, close: XMarkIcon, saved: BookmarkIcon,
};

// Filled variants for the selected tab (custom glyphs take a `filled`
// prop instead; Calls uses the solid handset).
export const WA_ICONS_FILLED = {
  calls: PhoneSolidIcon, phone: PhoneSolidIcon,
};

const WA_CUSTOM_ICONS = new Set(["updates", "status", "tools", "chats", "settings"]);

// SF "pin" thumbtack — Heroicons has none, drawn in the same stroke.
function PinIcon({ className }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9 4h6l-1 6 3 3H7l3-3-1-6Z" /><path d="M12 13v7" />
    </svg>
  );
}

// Updates glyph: dashed ring around a centre dot. Filled (selected
// tab) thickens the ring segments and the dot, like the iPhone tab bar.
function UpdatesIcon({ className, filled = false }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={filled ? 2.9 : 1.8} strokeLinecap="round"
      className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="8.4" strokeDasharray={filled ? "4.75 1.85" : "3.2 2.66"} />
      <circle cx="12" cy="12" r={filled ? 3.4 : 2.7} fill="currentColor" stroke="none" />
    </svg>
  );
}

// Tools glyph (WhatsApp Business): storefront — scalloped awning over
// a shop front with an arched door. Outline strokes it; filled is the
// black silhouette with the door knocked out (even-odd).
function ToolsIcon({ className, filled = false }) {
  if (filled) {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
        <path d="M4 10 5.3 5A2 2 0 0 1 7.2 3.5h9.6A2 2 0 0 1 18.7 5L20 10a2.67 2.67 0 0 1-5.33 0 2.67 2.67 0 0 1-5.34 0A2.67 2.67 0 0 1 4 10Z" />
        <path fillRule="evenodd" d="M5.5 12.3h13V20.2h-13V12.3Zm4.2 7.9v-3.9a2.3 2.3 0 0 1 4.6 0v3.9H9.7Z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M4 9.6 5.2 5A1.9 1.9 0 0 1 7.1 3.6h9.8A1.9 1.9 0 0 1 18.8 5L20 9.6" />
      <path d="M4 9.6a2.67 2.67 0 0 0 5.33 0 2.67 2.67 0 0 0 5.34 0A2.67 2.67 0 0 0 20 9.6" />
      <path d="M5.6 12.3v7.9h12.8v-7.9" />
      <path d="M9.7 20.2v-3.9a2.3 2.3 0 0 1 4.6 0v3.9" />
    </svg>
  );
}

// Chats glyph: two overlapping speech bubbles. Filled fills the front
// bubble black and keeps the back one outline, as on iPhone.
function ChatsIcon({ className, filled = false }) {
  const back = "M10.2 3.9h6A3.3 3.3 0 0 1 19.5 7.2v3a3.3 3.3 0 0 1-3.3 3.3h-.6l-2.8 2.3v-2.3";
  const front = "M7.3 8.3h6.4a3.5 3.5 0 0 1 3.5 3.5v2a3.5 3.5 0 0 1-3.5 3.5H10l-3.4 2.8v-2.8A3.5 3.5 0 0 1 3.8 13.8v-2a3.5 3.5 0 0 1 3.5-3.5Z";
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d={back} />
      {filled
        ? <path d={front} fill="currentColor" stroke="none" />
        : <path d={front} />}
    </svg>
  );
}

// Settings glyph: gear. Outline strokes ring + teeth + hub; filled is
// the black gear silhouette with the hub knocked out (even-odd).
const GEAR_TEETH = [0, 45, 90, 135, 180, 225, 270, 315];
function SettingsIcon({ className, filled = false }) {
  if (filled) {
    return (
      <svg viewBox="0 0 24 24" fill="currentColor" className={className} aria-hidden="true">
        {GEAR_TEETH.map((a) => (
          <rect key={a} x="10.65" y="2.7" width="2.7" height="4.8" rx="1.1"
            transform={`rotate(${a} 12 12)`} />
        ))}
        <path fillRule="evenodd" d="M12 5.3a6.7 6.7 0 1 0 0 13.4 6.7 6.7 0 0 0 0-13.4Zm0 4a2.7 2.7 0 1 0 0 5.4 2.7 2.7 0 0 0 0-5.4Z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" className={className} aria-hidden="true">
      {GEAR_TEETH.map((a) => (
        <path key={a} d="M12 3v2.9" strokeWidth="2.5" transform={`rotate(${a} 12 12)`} />
      ))}
      <circle cx="12" cy="12" r="6.4" />
      <circle cx="12" cy="12" r="2.7" />
    </svg>
  );
}

export function WaIcon({ name, className = "w-[22px] h-[22px]", filled = false }) {
  if (WA_CUSTOM_ICONS.has(name)) {
    const Cmp = WA_ICONS[name];
    return <Cmp className={className} filled={filled} />;
  }
  const Cmp = (filled && WA_ICONS_FILLED[name]) || WA_ICONS[name] || EllipsisHorizontalIcon;
  return <Cmp className={className} aria-hidden="true" strokeWidth={1.7} />;
}

// iOS context-menu / popover surface: blurred material, 14px radius.
export const waMenuCls =
  "wa-menu absolute z-50 min-w-[250px] overflow-hidden rounded-[14px] py-1 shadow-2xl border border-[rgba(60,60,67,.15)] dark:border-[rgba(84,84,88,.45)] bg-white/80 dark:bg-[#1C1C1E]/85 backdrop-blur-xl text-[16px] text-[#111B21] dark:text-[#E9EDEF]";

// iOS menu row: label left, SF-style icon right (context menus), or
// coloured icon tile left (sheets / grouped lists).
export function WaMenuItem({ label, icon, hint, danger, disabled, onClick, testId, tile }) {
  return (
    <button type="button" data-testid={testId} disabled={disabled} onClick={onClick}
      className={`w-full text-left px-4 min-h-[44px] py-2 flex items-center gap-3 hover:bg-[rgba(120,120,128,.12)] active:bg-[rgba(120,120,128,.2)] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${danger ? "text-[#FF3B30]" : ""}`}>
      {tile && icon ? (
        <span className="h-[30px] w-[30px] shrink-0 rounded-[8px] inline-flex items-center justify-center text-white" style={{ background: tile }}>
          <WaIcon name={icon} className="w-[18px] h-[18px]" />
        </span>
      ) : null}
      <span className="flex-1 min-w-0 truncate">{label}</span>
      {hint ? <span className="text-[15px] text-[#8E8E93] shrink-0">{hint}</span> : null}
      {!tile && icon ? <WaIcon name={icon} className="w-[20px] h-[20px] shrink-0 opacity-80" /> : null}
    </button>
  );
}

export function WaMenuDivider() {
  return <div className="my-1 border-t border-[rgba(60,60,67,.14)] dark:border-[rgba(84,84,88,.4)]" aria-hidden="true" />;
}

// iOS bottom sheet: grabber, nav bar with centred title + close circle,
// grouped (#F2F2F7) background, slide-up.
export function WaSheet({ title, onClose, children, testId = "whatsapp-sheet", action }) {
  const [dragY, setDragY] = useState(0);
  const [closing, setClosing] = useState(false);
  const dragRef = useRef(null);
  const close = () => { setClosing(true); setDragY(320); setTimeout(onClose, 180); };
  const onHeaderPointerDown = (e) => {
    dragRef.current = { y: e.clientY, dy: 0, t: Date.now() };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onHeaderPointerMove = (e) => {
    const d = dragRef.current; if (!d) return;
    d.dy = Math.max(0, e.clientY - d.y);
    setDragY(d.dy);
  };
  const onHeaderPointerUp = () => {
    const d = dragRef.current; dragRef.current = null; if (!d) return;
    const velocity = d.dy / Math.max(1, Date.now() - d.t);
    if (d.dy > 90 || velocity > 0.55) close();
    else setDragY(0);
  };
  return (
    <div data-testid={testId} role="dialog" aria-label={title}
      className="fixed inset-0 z-[120] flex items-end sm:items-center justify-center p-0 sm:p-4"
      style={{ background: `rgba(0,0,0,${Math.max(0.08, 0.4 - dragY / 900)})`, transition: dragRef.current ? "none" : "background .2s ease" }}
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
      onKeyDown={(e) => { if (e.key === "Escape") close(); }}>
      <div data-testid="whatsapp-sheet-panel" data-drag-y={Math.round(dragY)}
        style={{ transform: `translateY(${dragY}px)`, transition: dragRef.current ? "none" : "transform .24s cubic-bezier(.32,.72,.35,1)", opacity: closing ? 0.4 : 1 }}
        className="wa-sheet w-full sm:max-w-[430px] max-h-[90vh] overflow-y-auto rounded-t-[14px] sm:rounded-[14px] bg-[#F2F2F7] dark:bg-[#1C1C1E] text-[#111B21] dark:text-[#E9EDEF] shadow-2xl">
        <div data-testid="whatsapp-sheet-grabber"
          className="sticky top-0 z-10 bg-[#F2F2F7]/90 dark:bg-[#1C1C1E]/90 backdrop-blur-xl pt-2 pb-1 cursor-grab active:cursor-grabbing touch-none select-none"
          onPointerDown={onHeaderPointerDown} onPointerMove={onHeaderPointerMove}
          onPointerUp={onHeaderPointerUp} onPointerCancel={onHeaderPointerUp}>
          <div className="mx-auto h-[5px] w-9 rounded-full bg-[rgba(60,60,67,.3)] dark:bg-[rgba(235,235,245,.3)]" aria-hidden="true" />
          <div className="relative flex items-center justify-center px-4 h-11">
            <h3 className="text-[17px] font-semibold tracking-tight truncate px-10">{title}</h3>
            {action || null}
            <button type="button" onClick={close} aria-label={`Close ${title}`}
              onPointerDown={(e) => e.stopPropagation()}
              className="absolute right-3 h-[30px] w-[30px] rounded-full bg-[rgba(120,120,128,.16)] text-[#8E8E93] inline-flex items-center justify-center cursor-pointer">
              <WaIcon name="close" className="w-4 h-4" />
            </button>
          </div>
        </div>
        <div className="px-4 pb-6">{children}</div>
      </div>
    </div>
  );
}

// iOS action sheet (destructive confirm): grouped card + separate Cancel.
export function WaActionSheet({ title, body, confirmLabel, busy, onClose, onConfirm }) {
  const [dragY, setDragY] = useState(0);
  const dragRef = useRef(null);
  const close = () => { setDragY(280); setTimeout(onClose, 170); };
  return (
    <div role="alertdialog" aria-label={title} data-testid="whatsapp-action-sheet"
      className="fixed inset-0 z-[130] flex items-end justify-center bg-black/40 p-2 pb-3"
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div data-testid="whatsapp-action-sheet-panel" data-drag-y={Math.round(dragY)}
        style={{ transform: `translateY(${dragY}px)`, transition: dragRef.current ? "none" : "transform .22s cubic-bezier(.32,.72,.35,1)" }}
        className="wa-sheet w-full max-w-[430px]">
        <div data-testid="whatsapp-action-sheet-grabber" aria-hidden="true"
          className="mx-auto mb-2 h-[5px] w-9 rounded-full bg-white/70 cursor-grab active:cursor-grabbing touch-none"
          onPointerDown={(e) => { dragRef.current = { y: e.clientY, dy: 0 }; e.currentTarget.setPointerCapture?.(e.pointerId); }}
          onPointerMove={(e) => { const d = dragRef.current; if (d) { d.dy = Math.max(0, e.clientY - d.y); setDragY(d.dy); } }}
          onPointerUp={() => { const d = dragRef.current; dragRef.current = null; if (d && d.dy > 70) close(); else setDragY(0); }}
          onPointerCancel={() => { dragRef.current = null; setDragY(0); }} />
        <div className="rounded-[14px] overflow-hidden bg-white/85 dark:bg-[#1C1C1E]/90 backdrop-blur-xl text-center">
          <div className="px-4 pt-4 pb-3">
            <p className="text-[15px] font-semibold text-[#111B21] dark:text-[#E9EDEF]">{title}</p>
            {body ? <p className="mt-1 text-[13px] leading-[18px] text-[#8E8E93]">{body}</p> : null}
          </div>
          <button type="button" disabled={busy} onClick={onConfirm}
            className="w-full min-h-[56px] border-t border-[rgba(60,60,67,.14)] dark:border-[rgba(84,84,88,.4)] text-[20px] text-[#FF3B30] disabled:opacity-50 cursor-pointer">
            {busy ? "Working…" : confirmLabel}
          </button>
        </div>
        <button type="button" disabled={busy} onClick={close}
          className="mt-2 w-full min-h-[56px] rounded-[14px] bg-white dark:bg-[#1C1C1E] text-[20px] font-semibold text-[#007AFF] disabled:opacity-50 cursor-pointer">
          Cancel
        </button>
      </div>
    </div>
  );
}

// WhatsApp Business iPhone tab bar (Malik's screenshots): a floating
// white-blur pill with a soft shadow. Selected tab sits on a grey pill
// with a black filled glyph + semibold label; unselected tabs are
// black outline glyph + label (white in dark mode). `compact` is the
// Topbar popup (pill in flow so it never covers the composer); the
// page variant sticks to the viewport bottom and floats over content.
export function WaTabBar({ tabs = WA_TABS, active, onSelect, compact = false, className = "" }) {
  return (
    <nav data-testid="whatsapp-tab-bar" aria-label="WhatsApp"
      className={`${compact
        ? "wa-tabbar shrink-0 px-3 pt-2 pb-3"
        : "wa-tabbar shrink-0 px-3 pt-2 pb-3"} ${className}`}>
      <div role="tablist" aria-label="WhatsApp sections"
        className="mx-auto flex max-w-[560px] items-stretch gap-0.5 rounded-full border border-black/[0.06] dark:border-white/10 bg-white/85 dark:bg-[#1C1C1E]/85 p-1.5 shadow-[0_10px_34px_rgba(0,0,0,0.18)] backdrop-blur-xl">
        {tabs.map((t) => {
          const on = active === t.id;
          return (
            <button key={t.id} type="button" role="tab" aria-selected={on} aria-label={t.label}
              data-testid={`whatsapp-tab-${t.id}`}
              onClick={() => onSelect(t.id)}
              className={`relative flex-1 min-w-0 flex flex-col items-center gap-0.5 rounded-full px-1 py-1.5 cursor-pointer text-black dark:text-white outline-none focus-visible:ring-2 focus-visible:ring-black/40 dark:focus-visible:ring-white/50 ${on ? "bg-[#E5E5EA] dark:bg-[#3A3A3C]" : "hover:bg-black/[0.04] dark:hover:bg-white/[0.06]"}`}>
              <WaIcon name={t.icon} filled={on} className="w-[25px] h-[25px] shrink-0" />
              <span className={`text-[10.5px] leading-3 truncate ${on ? "font-semibold" : "font-medium"}`}>{t.label}</span>
              {t.badge ? (
                <span className="absolute top-0.5 right-1/2 translate-x-6 min-w-[18px] h-[18px] px-1 rounded-full bg-[#FF3B30] text-white text-[11px] font-semibold inline-flex items-center justify-center">{t.badge}</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </nav>
  );
}

// iOS large title (34px bold, monochrome) with optional grey subtitle
// and a right-hand action slot.
export function WaLargeTitle({ title, children, subtitle, action, className = "" }) {
  return (
    <div className={`px-1 pt-1 pb-3 ${className}`}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[34px] leading-10 font-bold tracking-tight text-black dark:text-white truncate">
          {title ?? children}
        </h2>
        {action || null}
      </div>
      {subtitle ? (
        <p className="mt-0.5 text-[15px] leading-5 text-[#8E8E93]">{subtitle}</p>
      ) : null}
    </div>
  );
}

// iOS grouped card: white rounded-20 surface on the #F2F2F7 grouped
// background, hairline separators between rows, optional grey section
// header / footer. Monochrome in both modes.
export function WaGroupCard({ title, footer, children, className = "", testId }) {
  return (
    <section data-testid={testId} className={className}>
      {title ? (
        <h3 className="px-4 pb-1.5 text-[13px] font-normal uppercase tracking-wide text-[#8E8E93]">{title}</h3>
      ) : null}
      <div className="overflow-hidden rounded-[20px] bg-white dark:bg-[#1C1C1E] divide-y divide-[rgba(60,60,67,0.12)] dark:divide-[rgba(84,84,88,0.4)]">
        {children}
      </div>
      {footer ? (
        <p className="px-4 pt-1.5 text-[13px] leading-[18px] text-[#8E8E93]">{footer}</p>
      ) : null}
    </section>
  );
}

// iOS grouped-list row (Malik's screenshots): black outline icon (no
// coloured tile unless a caller explicitly passes `tile`), 17px label,
// optional grey subtitle under it, grey value / trailing control, and
// a light chevron when the row is tappable.
export function WaGroupedRow({ icon, tile, label, subtitle, value, trailing, danger, disabled, onClick, testId }) {
  const inner = (
    <>
      {icon ? (tile ? (
        <span className="h-[30px] w-[30px] shrink-0 rounded-[8px] inline-flex items-center justify-center text-white" style={{ background: tile }}>
          <WaIcon name={icon} className="w-[18px] h-[18px]" />
        </span>
      ) : (
        <span className={`w-[30px] shrink-0 inline-flex items-center justify-center ${danger ? "text-[#FF3B30]" : "text-black dark:text-white"}`}>
          <WaIcon name={icon} className="w-[24px] h-[24px]" />
        </span>
      )) : null}
      <span className="flex-1 min-w-0 text-left">
        <span className={`block truncate text-[17px] leading-[22px] ${danger ? "text-[#FF3B30]" : "text-black dark:text-white"}`}>{label}</span>
        {subtitle ? (
          <span className="block truncate text-[14px] leading-[19px] text-[#8E8E93]">{subtitle}</span>
        ) : null}
      </span>
      {value ? <span className="text-[16px] text-[#8E8E93] shrink-0 truncate max-w-[45%]">{value}</span> : null}
      {trailing || null}
      {onClick && !trailing ? <WaIcon name="chevron" className="w-4 h-4 shrink-0 text-[#C7C7CC] dark:text-[#48484A]" /> : null}
    </>
  );
  const cls = `w-full flex items-center gap-3 px-4 ${subtitle ? "min-h-[62px] py-2.5" : "min-h-[52px] py-2"}`;
  return onClick ? (
    <button type="button" data-testid={testId} disabled={disabled} onClick={onClick}
      className={`${cls} cursor-pointer hover:bg-[rgba(120,120,128,.08)] active:bg-[rgba(120,120,128,.14)] disabled:opacity-50 disabled:cursor-not-allowed`}>{inner}</button>
  ) : (
    <div data-testid={testId} className={cls}>{inner}</div>
  );
}

// iOS switch (green when on).
export function WaSwitch({ checked, onChange, label, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative h-[31px] w-[51px] shrink-0 rounded-full transition-colors disabled:opacity-50 cursor-pointer ${checked ? "bg-[#34C759]" : "bg-[rgba(120,120,128,.32)]"}`}>
      <span className={`absolute top-[2px] h-[27px] w-[27px] rounded-full bg-white shadow transition-all ${checked ? "left-[22px]" : "left-[2px]"}`} />
    </button>
  );
}

// Round iOS nav-bar icon button: grey circle, black outline glyph
// (monochrome, per Malik's screenshots).
export function WaNavButton({ icon, label, onClick, filled = true, testId }) {
  return (
    <button type="button" data-testid={testId} aria-label={label} title={label} onClick={onClick}
      className={filled
        ? "h-[34px] w-[34px] shrink-0 rounded-full bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] text-black dark:text-white inline-flex items-center justify-center cursor-pointer"
        : "h-[34px] w-[34px] shrink-0 rounded-full text-black dark:text-white inline-flex items-center justify-center cursor-pointer hover:bg-black/5 dark:hover:bg-white/10"}>
      <WaIcon name={icon} className="w-[20px] h-[20px]" />
    </button>
  );
}

// ---------------------------------------------------------------------
// Mobile navigation behaviour (Malik 2026-12-18: "work like mobile app
// too, not just look"). Shared primitives so page + popup + inbox all
// move the same way:
//  - WaNavScreen: push/pop/tab enter transition + edge swipe-back
//    (drag from the left 28px; the screen follows the finger/mouse and
//    pops past 80px or on a flick, otherwise springs back).
//  - WaTabPanel: a visited tab stays mounted (state survives), hidden
//    when inactive, with its scroll position saved and restored.
//  - useWaPullRefresh + WaPullIndicator: pull down at the top of a
//    list to refresh, with the iOS spinner affordance.
//  - useWaLongPress: 500ms press (touch or mouse) that cancels on move.
// ---------------------------------------------------------------------
export function WaNavScreen({ direction = "push", onSwipeBack, className = "", testId, children }) {
  const [dx, setDx] = useState(0);
  const dragRef = useRef(null);
  const handlers = onSwipeBack ? {
    onPointerDown: (e) => {
      const rect = e.currentTarget.getBoundingClientRect();
      if (e.clientX - rect.left > 28) return;
      dragRef.current = { x: e.clientX, dx: 0, t: Date.now(), id: e.pointerId };
    },
    onPointerMove: (e) => {
      const d = dragRef.current;
      if (!d || d.id !== e.pointerId) return;
      d.dx = Math.max(0, e.clientX - d.x);
      if (d.dx > 4) setDx(d.dx);
    },
    onPointerUp: (e) => {
      const d = dragRef.current; dragRef.current = null;
      if (!d) return;
      const velocity = d.dx / Math.max(1, Date.now() - d.t);
      if (d.dx > 80 || velocity > 0.6) { setDx(0); onSwipeBack(); }
      else setDx(0);
    },
    onPointerCancel: () => { dragRef.current = null; setDx(0); },
  } : {};
  return (
    <div data-testid={testId} data-nav-direction={direction} data-swipe-dx={Math.round(dx)}
      {...handlers}
      style={dx ? { transform: `translateX(${dx}px)`, transition: "none", touchAction: "pan-y" } : undefined}
      className={`wa-nav-screen wa-nav-${direction} ${className}`}>
      {children}
    </div>
  );
}

export function WaTabPanel({ active, direction = "tab", className = "", testId, children }) {
  const ref = useRef(null);
  const savedScrollRef = useRef(0);
  const wasActiveRef = useRef(active);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (active && !wasActiveRef.current) {
      // Restore this tab's own scroll, like iPhone tab switching.
      requestAnimationFrame(() => { if (ref.current) ref.current.scrollTop = savedScrollRef.current; });
    }
    wasActiveRef.current = active;
  }, [active]);
  return (
    <div ref={ref} data-testid={testId} data-tab-active={active ? "true" : "false"}
      aria-hidden={!active}
      onScroll={(e) => { if (active) savedScrollRef.current = e.currentTarget.scrollTop; }}
      className={`${active ? `wa-nav-screen wa-nav-${direction}` : "hidden"} ${className}`}>
      {children}
    </div>
  );
}

export function useWaPullRefresh(onRefresh) {
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const dragRef = useRef(null);
  const handlers = {
    onPointerDown: (e) => {
      if (refreshing) return;
      const el = e.currentTarget;
      const scrollTop = el.scrollHeight > el.clientHeight ? el.scrollTop
        : (document.scrollingElement?.scrollTop || 0);
      if (scrollTop > 0) return;
      dragRef.current = { y: e.clientY, dy: 0, id: e.pointerId };
    },
    onPointerMove: (e) => {
      const d = dragRef.current;
      if (!d || d.id !== e.pointerId) return;
      const dy = e.clientY - d.y;
      if (dy <= 0) { setPull(0); return; }
      d.dy = Math.min(96, dy * 0.55); // iOS rubber-band resistance
      setPull(d.dy);
    },
    onPointerUp: async () => {
      const d = dragRef.current; dragRef.current = null;
      if (!d) return;
      if (d.dy >= 52 && onRefresh) {
        setRefreshing(true); setPull(52);
        try { await onRefresh(); } finally { setRefreshing(false); setPull(0); }
      } else setPull(0);
    },
    onPointerCancel: () => { dragRef.current = null; setPull(0); },
  };
  return { pull, refreshing, handlers };
}

export function WaPullIndicator({ pull, refreshing }) {
  if (!pull && !refreshing) return null;
  return (
    <div data-testid="whatsapp-pull-refresh" data-refreshing={refreshing ? "true" : "false"}
      className="flex items-center justify-center overflow-hidden text-[#8E8E93]"
      style={{ height: Math.max(refreshing ? 44 : 0, pull), transition: pull ? "none" : "height .2s ease" }}
      aria-live="polite">
      <span className={`inline-block h-5 w-5 rounded-full border-2 border-[rgba(120,120,128,.3)] border-t-[#8E8E93] ${refreshing ? "animate-spin" : ""}`}
        style={refreshing ? undefined : { transform: `rotate(${pull * 3.4}deg)`, opacity: Math.min(1, pull / 52) }} />
      <span className="ml-2 text-[13px]">{refreshing ? "Refreshing…" : pull >= 52 ? "Release to refresh" : "Pull to refresh"}</span>
    </div>
  );
}

export function useWaLongPress(onLongPress, ms = 500) {
  const timerRef = useRef(null);
  const startRef = useRef(null);
  const clear = () => { if (timerRef.current) clearTimeout(timerRef.current); timerRef.current = null; };
  return {
    onPointerDown: (e) => {
      startRef.current = { x: e.clientX, y: e.clientY };
      clear();
      timerRef.current = setTimeout(() => { timerRef.current = null; onLongPress(e); }, ms);
    },
    onPointerMove: (e) => {
      const s = startRef.current;
      if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
    onPointerLeave: clear,
  };
}

