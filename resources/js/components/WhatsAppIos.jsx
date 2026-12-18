// WhatsApp iPhone UI kit (2026-12-18, Malik: "UI and UX same too, not
// plain text"). SF-Symbols-style outline icons (Heroicons outline is
// the closest stroke set already in the app), iOS bottom sheets with
// grabber, context menus, grouped lists, switches and the iPhone tab
// bar. Every control built from this kit is wired to a real action by
// its caller — no decorative/dummy buttons.
import React from "react";
import {
  ArchiveBoxIcon, ArrowUturnLeftIcon, ArrowUturnRightIcon, BellIcon,
  BellSlashIcon, BookmarkIcon, CameraIcon, ChartBarIcon, ChatBubbleLeftIcon,
  ChatBubbleLeftRightIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon,
  CircleStackIcon, ClockIcon, Cog6ToothIcon, DocumentIcon, DocumentDuplicateIcon,
  EllipsisHorizontalIcon, EyeIcon, FaceSmileIcon, FilmIcon, HandRaisedIcon,
  LinkIcon, MagnifyingGlassIcon, MapPinIcon, MicrophoneIcon, MusicalNoteIcon,
  PaperAirplaneIcon, PencilSquareIcon, PhotoIcon, PlusIcon,
  SpeakerWaveIcon, StarIcon, TrashIcon, UserCircleIcon, UserGroupIcon,
  PhoneIcon, VideoCameraIcon, ShieldCheckIcon, QuestionMarkCircleIcon,
  InformationCircleIcon, DevicePhoneMobileIcon, ArrowDownTrayIcon,
  UserPlusIcon, UsersIcon, XMarkIcon,
} from "@heroicons/react/24/outline";

// Icon name -> component, so menus declare `icon: "reply"` like SF Symbols.
export const WA_ICONS = {
  archive: ArchiveBoxIcon, reply: ArrowUturnLeftIcon, forward: ArrowUturnRightIcon,
  bell: BellIcon, mute: BellSlashIcon, pin: PinIcon, camera: CameraIcon,
  poll: ChartBarIcon, chat: ChatBubbleLeftIcon, chats: ChatBubbleLeftRightIcon,
  check: CheckIcon, back: ChevronLeftIcon, chevron: ChevronRightIcon,
  status: StatusIcon, disappearing: ClockIcon, settings: Cog6ToothIcon,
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

// SF "pin" thumbtack — Heroicons has none, drawn in the same stroke.
function PinIcon({ className }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <path d="M9 4h6l-1 6 3 3H7l3-3-1-6Z" /><path d="M12 13v7" />
    </svg>
  );
}

// iOS Status/Updates glyph: dashed ring around a filled centre dot.
function StatusIcon({ className }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
      strokeLinecap="round" className={className} aria-hidden="true">
      <circle cx="12" cy="12" r="8.5" strokeDasharray="3.2 2.6" />
      <circle cx="12" cy="12" r="3" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function WaIcon({ name, className = "w-[22px] h-[22px]" }) {
  const Cmp = WA_ICONS[name] || EllipsisHorizontalIcon;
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
  return (
    <div data-testid={testId} role="dialog" aria-label={title}
      className="fixed inset-0 z-[120] flex items-end sm:items-center justify-center bg-black/40 p-0 sm:p-4"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}
      onKeyDown={(e) => { if (e.key === "Escape") onClose(); }}>
      <div className="wa-sheet w-full sm:max-w-[430px] max-h-[90vh] overflow-y-auto rounded-t-[14px] sm:rounded-[14px] bg-[#F2F2F7] dark:bg-[#1C1C1E] text-[#111B21] dark:text-[#E9EDEF] shadow-2xl">
        <div className="sticky top-0 z-10 bg-[#F2F2F7]/90 dark:bg-[#1C1C1E]/90 backdrop-blur-xl pt-2 pb-1">
          <div className="mx-auto h-[5px] w-9 rounded-full bg-[rgba(60,60,67,.3)] dark:bg-[rgba(235,235,245,.3)]" aria-hidden="true" />
          <div className="relative flex items-center justify-center px-4 h-11">
            <h3 className="text-[17px] font-semibold tracking-tight truncate px-10">{title}</h3>
            {action || null}
            <button type="button" onClick={onClose} aria-label={`Close ${title}`}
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
  return (
    <div role="alertdialog" aria-label={title} data-testid="whatsapp-action-sheet"
      className="fixed inset-0 z-[130] flex items-end justify-center bg-black/40 p-2 pb-3"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="wa-sheet w-full max-w-[430px]">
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
        <button type="button" disabled={busy} onClick={onClose}
          className="mt-2 w-full min-h-[56px] rounded-[14px] bg-white dark:bg-[#1C1C1E] text-[20px] font-semibold text-[#007AFF] disabled:opacity-50 cursor-pointer">
          Cancel
        </button>
      </div>
    </div>
  );
}

// iPhone tab bar: blurred material, icon over 10px label, green active.
export function WaTabBar({ tabs, active, onSelect, compact = false }) {
  return (
    <nav data-testid="whatsapp-tab-bar" aria-label="WhatsApp"
      className={compact
        ? "wa-tabbar shrink-0 px-2 pt-1.5 pb-1.5 border-t border-[rgba(60,60,67,.16)] dark:border-[rgba(84,84,88,.45)] bg-[#F6F6F6]/85 dark:bg-black/80 backdrop-blur-xl"
        : "wa-tabbar sticky bottom-0 z-30 mt-2 -mx-3 md:-mx-4 px-2 pt-1.5 pb-[max(env(safe-area-inset-bottom),6px)] border-t border-[rgba(60,60,67,.16)] dark:border-[rgba(84,84,88,.45)] bg-[#F6F6F6]/85 dark:bg-black/80 backdrop-blur-xl"}>
      <div className="mx-auto flex max-w-[430px] items-stretch justify-around">
        {tabs.map((t) => {
          const on = active === t.id;
          return (
            <button key={t.id} type="button" role="tab" aria-selected={on} aria-label={t.label}
              onClick={() => onSelect(t.id)}
              className={`relative flex-1 flex flex-col items-center gap-0.5 py-1 cursor-pointer ${on ? "text-[#008069] dark:text-[#25D366]" : "text-[#8E8E93]"}`}>
              <WaIcon name={t.icon} className="w-[26px] h-[26px]" />
              <span className="text-[10px] leading-3 font-medium">{t.label}</span>
              {t.badge ? (
                <span className="absolute top-0 right-1/2 translate-x-6 min-w-[18px] h-[18px] px-1 rounded-full bg-[#FF3B30] text-white text-[11px] font-semibold inline-flex items-center justify-center">{t.badge}</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </nav>
  );
}

// iOS grouped-list row: coloured icon tile, label, value, chevron.
export function WaGroupedRow({ icon, tile, label, value, danger, onClick, testId }) {
  const inner = (
    <>
      {icon ? (
        <span className="h-[30px] w-[30px] shrink-0 rounded-[8px] inline-flex items-center justify-center text-white" style={{ background: tile || "#8E8E93" }}>
          <WaIcon name={icon} className="w-[18px] h-[18px]" />
        </span>
      ) : null}
      <span className={`flex-1 min-w-0 truncate text-left text-[16px] ${danger ? "text-[#FF3B30]" : ""}`}>{label}</span>
      {value ? <span className="text-[16px] text-[#8E8E93] shrink-0 truncate max-w-[45%]">{value}</span> : null}
      {onClick ? <WaIcon name="chevron" className="w-4 h-4 shrink-0 text-[#C7C7CC]" /> : null}
    </>
  );
  const cls = "w-full flex items-center gap-3 px-3 min-h-[48px] py-2";
  return onClick ? (
    <button type="button" data-testid={testId} onClick={onClick} className={`${cls} cursor-pointer hover:bg-[rgba(120,120,128,.08)]`}>{inner}</button>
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

// Round iOS nav-bar icon button (grey circle / plain green glyph).
export function WaNavButton({ icon, label, onClick, filled = true, testId }) {
  return (
    <button type="button" data-testid={testId} aria-label={label} title={label} onClick={onClick}
      className={filled
        ? "h-[34px] w-[34px] shrink-0 rounded-full bg-[rgba(120,120,128,.12)] dark:bg-[rgba(120,120,128,.24)] text-[#008069] dark:text-[#25D366] inline-flex items-center justify-center cursor-pointer"
        : "h-[34px] w-[34px] shrink-0 rounded-full text-[#008069] dark:text-[#25D366] inline-flex items-center justify-center cursor-pointer hover:bg-black/5 dark:hover:bg-white/10"}>
      <WaIcon name={icon} className="w-[20px] h-[20px]" />
    </button>
  );
}
