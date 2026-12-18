// WhatsApp Business Tools tab (2026-12-18, Malik's screenshots: large
// "Tools" title, last-7-days performance cards, then Grow / Organize /
// Manage grouped rows with monochrome outline icons, subtitles and
// chevrons).
//
// No dummy controls: Catalog / Lists (labels) / Quick replies /
// Business profile embed the REAL sections from
// WhatsAppBusinessSettings (section prop); Business broadcasts sends
// through the same broadcast-send action as the inbox compose menu;
// Short link is the real wa.me link for the linked number. What
// Karobar cannot do through the linked-device connection — Advertise,
// Facebook/Instagram linking, greeting/away auto-replies (Karobar
// never auto-replies, standing rule), catalog/status view counts —
// opens an honest explanation, never a fake toggle or invented number.
//
// Navigation: the host passes onNavigateTab(tabId) with the existing
// tab ids ("inbox" | "calls" | "status" | "tools" | "settings").
import React, { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { usePermissions } from "@/api/usePermissions";
import WhatsAppBusinessSettings from "./WhatsAppBusinessSettings.jsx";
import {
  ContactChecklist, waAction, waErrorMessage, waInputCls, waLabelCls,
  waPrimaryBtnCls,
} from "./WhatsAppActionMenus.jsx";
import { WaIcon, WaPullIndicator, WaSheet, useWaPullRefresh } from "./WhatsAppIos.jsx";

// Monochrome grouped row (screenshot style): outline icon, title +
// subtitle, optional value, chevron. Exported so the Settings tab
// renders the identical row.
export function WaToolRow({ icon, label, subtitle, value, onClick, testId }) {
  return (
    <button type="button" data-testid={testId} onClick={onClick}
      className="flex w-full items-center gap-3.5 px-4 py-3 text-left cursor-pointer hover:bg-[rgba(120,120,128,.08)] active:bg-[rgba(120,120,128,.16)]">
      <WaIcon name={icon} className="h-[26px] w-[26px] shrink-0 text-[#111B21] dark:text-[#E9EDEF]" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[16px] leading-5 text-[#111B21] dark:text-[#E9EDEF]">{label}</span>
        {subtitle ? (
          <span className="block truncate text-[13px] leading-4 text-[#8E8E93]">{subtitle}</span>
        ) : null}
      </span>
      {value ? <span className="shrink-0 text-[16px] text-[#8E8E93]">{value}</span> : null}
      <WaIcon name="chevron" className="h-4 w-4 shrink-0 text-[#C7C7CC]" />
    </button>
  );
}

export function WaToolGroup({ heading, children }) {
  return (
    <section aria-label={heading}>
      <h3 className="px-1 pb-2 text-[17px] font-semibold tracking-tight text-[#111B21] dark:text-white">
        {heading}
      </h3>
      <div className="divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)] overflow-hidden rounded-[16px] bg-white dark:bg-[#1C1C1E]">
        {children}
      </div>
    </section>
  );
}

// Honest-explanation sheet body for things the linked-device
// connection cannot do (ads, Facebook/Instagram).
export function WaInfoSheetBody({ paragraphs, link }) {
  return (
    <div className="rounded-[16px] bg-white dark:bg-[#2C2C2E] p-4">
      {paragraphs.map((text) => (
        <p key={text} className="mb-3 text-[15px] leading-6 text-[#3A3A3C] dark:text-[#D1D1D6] last:mb-0">
          {text}
        </p>
      ))}
      {link ? (
        <a href={link.href} target="_blank" rel="noreferrer"
          className="mt-1 inline-flex items-center gap-1.5 text-[15px] font-semibold text-[#008069] dark:text-[#25D366]">
          {link.label}
          <WaIcon name="link" className="h-4 w-4" />
        </a>
      ) : null}
    </div>
  );
}

export const WA_ADS_INFO = [
  "Ads are not available inside Karobar. Karobar connects to WhatsApp Business as a linked device, and WhatsApp does not let a linked device create or manage ads.",
  "To advertise, use Meta Ads Manager with the shop's Facebook Page linked to this WhatsApp Business number — click-to-WhatsApp ads then start chats that arrive here in Chats like any other message.",
];
export const WA_FACEBOOK_INFO = [
  "Facebook and Instagram linking is not available inside Karobar. Karobar connects to WhatsApp Business as a linked device, and WhatsApp does not let a linked device link a Facebook Page or Instagram account.",
  "Link them in the WhatsApp Business app on the shop phone (Settings → Business tools → Facebook & Instagram) or in Meta Business Suite. Your catalog, short link and chats in Karobar keep working either way.",
];

const displayNameOf = (c) =>
  (c?.display_name || "").trim() || (c?.phone ? `+${c.phone}` : "Chat");

// Linked shop number from GET /api/whatsapp/status (agent.user.phone
// is the sidecar's connected user; older shapes kept as fallbacks).
export function linkedPhoneOf(status) {
  const agent = status?.agent || {};
  const raw = agent.user?.phone || agent.phone || agent.number
    || agent.me?.id?.split("@")[0] || status?.phone || status?.number || "";
  const digits = String(raw).replace(/\D/g, "");
  return digits.length >= 7 ? digits : "";
}

export async function copyText(text, success) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(success);
  } catch {
    // Clipboard API needs a secure context; fall back to a temp field.
    const el = document.createElement("textarea");
    el.value = text;
    document.body.appendChild(el);
    el.select();
    try {
      document.execCommand("copy");
      toast.success(success);
    } catch {
      toast.error("Could not copy — select the link and copy it manually.");
    } finally {
      el.remove();
    }
  }
}

export default function WhatsAppToolsTab({ onNavigateTab } = {}) {
  const { has } = usePermissions();
  const canUpdate = has("setting.update");

  const [conversations, setConversations] = useState(null); // null = loading
  const [conversationsError, setConversationsError] = useState("");
  const [status, setStatus] = useState(null);
  const [sheet, setSheet] = useState(null);
  const [broadcast, setBroadcast] = useState({ recipients: [], text: "" });
  const [broadcastBusy, setBroadcastBusy] = useState(false);
  const [shortLinkText, setShortLinkText] = useState("");

  const load = useCallback(async () => {
    setConversationsError("");
    const [convRes, statusRes] = await Promise.allSettled([
      axios.get("/api/whatsapp/conversations", { cache: false }),
      axios.get("/api/whatsapp/status"),
    ]);
    if (convRes.status === "fulfilled") {
      setConversations(convRes.value.data?.data || []);
    } else {
      setConversations([]);
      setConversationsError(waErrorMessage(convRes.reason,
        "Could not load chats — is WhatsApp Business linked?"));
    }
    if (statusRes.status === "fulfilled") setStatus(statusRes.value.data || {});
  }, []);
  useEffect(() => { load(); }, [load]);
  const pullRefresh = useWaPullRefresh(load);

  // Real count: chats whose last message landed in the last 7 days
  // (status feed excluded). Catalog/status view counts are not
  // reported to a linked device, so those cards honestly show --.
  const conversationsStarted = useMemo(() => {
    if (!conversations) return null;
    const cutoff = Date.now() / 1000 - 7 * 24 * 60 * 60;
    return conversations.filter((c) => !c.is_status
      && Number(c.last_message_timestamp || 0) >= cutoff).length;
  }, [conversations]);

  const phone = linkedPhoneOf(status);
  const shortLink = phone
    ? `https://wa.me/${phone}${shortLinkText.trim()
      ? `?text=${encodeURIComponent(shortLinkText.trim())}` : ""}`
    : "";

  const performanceCard = (label, value, note) => (
    <div className="rounded-[16px] bg-white dark:bg-[#1C1C1E] p-3.5">
      <p className="text-[28px] font-bold leading-8 tracking-tight text-[#111B21] dark:text-white">
        {value}
      </p>
      <p className="mt-1 text-[13px] font-medium leading-4 text-[#111B21] dark:text-[#E9EDEF]">{label}</p>
      <p className="mt-0.5 text-[12px] leading-4 text-[#8E8E93]">{note}</p>
    </div>
  );

  const embedded = (sectionKey) => (
    <WhatsAppBusinessSettings canUpdate={canUpdate} section={sectionKey} />
  );

  const sheets = {
    catalog: { title: "Catalog", body: embedded("catalog") },
    labels: { title: "Lists", body: embedded("labels") },
    "quick-replies": { title: "Quick replies", body: embedded("quick-replies") },
    profile: { title: "Business profile", body: embedded("profile") },
    greeting: { title: "Greeting message", body: embedded("greeting") },
    away: { title: "Away message", body: embedded("greeting") },
    advertise: {
      title: "Advertise",
      body: <WaInfoSheetBody paragraphs={WA_ADS_INFO}
        link={{ href: "https://business.facebook.com/", label: "Open Meta Business Suite" }} />,
    },
    facebook: {
      title: "Facebook & Instagram",
      body: <WaInfoSheetBody paragraphs={WA_FACEBOOK_INFO}
        link={{ href: "https://business.facebook.com/", label: "Open Meta Business Suite" }} />,
    },
    broadcast: {
      title: "Business broadcasts",
      body: (
        <div>
          <p className="mb-2 text-[14px] leading-5 text-[#8E8E93]">
            Send one message to several customers at once. Each person
            receives it as a normal chat message from the shop number.
          </p>
          <p className={waLabelCls}>Recipients</p>
          <ContactChecklist
            conversations={(conversations || []).filter((c) => !c.is_group && !c.is_status)}
            selected={broadcast.recipients} displayName={displayNameOf}
            onToggle={(p) => setBroadcast((b) => ({
              ...b,
              recipients: b.recipients.includes(p)
                ? b.recipients.filter((x) => x !== p)
                : [...b.recipients, p],
            }))} />
          <label className={waLabelCls} htmlFor="wa-tools-broadcast-text">Message</label>
          <textarea id="wa-tools-broadcast-text" rows={3} className={waInputCls}
            placeholder="Broadcast message" value={broadcast.text}
            onChange={(e) => setBroadcast({ ...broadcast, text: e.target.value })} />
          <button type="button" className={`${waPrimaryBtnCls} mt-5`}
            disabled={broadcastBusy || broadcast.recipients.length === 0 || !broadcast.text.trim()}
            onClick={async () => {
              setBroadcastBusy(true);
              try {
                await waAction("broadcast-send", {
                  recipients: broadcast.recipients, text: broadcast.text.trim(),
                });
                toast.success("Broadcast sent.");
                setBroadcast({ recipients: [], text: "" });
                setSheet(null);
              } catch (err) {
                toast.error(waErrorMessage(err,
                  "Broadcast failed — is WhatsApp Business linked?"));
              } finally { setBroadcastBusy(false); }
            }}>
            {broadcastBusy ? "Sending…"
              : `Send to ${broadcast.recipients.length || ""} recipient${broadcast.recipients.length === 1 ? "" : "s"}`}
          </button>
        </div>
      ),
    },
    "short-link": {
      title: "Short link",
      body: phone ? (
        <div className="rounded-[16px] bg-white dark:bg-[#2C2C2E] p-4">
          <p className="text-[15px] leading-6 text-[#3A3A3C] dark:text-[#D1D1D6]">
            Anyone who opens this link starts a WhatsApp chat with the
            shop (+{phone}). Put it on the shop board, receipts or
            social profiles.
          </p>
          <p className="mt-3 break-all rounded-[10px] bg-[#F2F2F7] dark:bg-black px-3 py-2.5 text-[15px] font-medium text-[#008069] dark:text-[#25D366] select-all">
            {shortLink}
          </p>
          <label className={waLabelCls} htmlFor="wa-short-link-text">
            Pre-filled message (optional)
          </label>
          <input id="wa-short-link-text" className={waInputCls} value={shortLinkText}
            onChange={(e) => setShortLinkText(e.target.value)}
            placeholder="e.g. Assalamualaikum, I want to order medicine" />
          <button type="button" className={`${waPrimaryBtnCls} mt-4`}
            onClick={() => copyText(shortLink, "Short link copied.")}>
            Copy link
          </button>
        </div>
      ) : (
        <div className="rounded-[16px] bg-white dark:bg-[#2C2C2E] p-4">
          <p className="text-[15px] leading-6 text-[#3A3A3C] dark:text-[#D1D1D6]">
            No WhatsApp Business number is linked yet, so there is no
            short link to share. Link the shop number first, then the
            real wa.me link for it will appear here.
          </p>
          {onNavigateTab ? (
            <button type="button" className={`${waPrimaryBtnCls} mt-4`}
              onClick={() => { setSheet(null); onNavigateTab("settings"); }}>
              Open Settings to link
            </button>
          ) : null}
        </div>
      ),
    },
  };

  return (
    <div data-testid="whatsapp-tools-tab" className="space-y-6" {...pullRefresh.handlers}>
      <WaPullIndicator pull={pullRefresh.pull} refreshing={pullRefresh.refreshing} />
      <h2 className="px-1 text-[34px] font-bold leading-10 tracking-tight text-[#111B21] dark:text-white">
        Tools
      </h2>

      <section aria-label="Performance, last 7 days">
        <div className="flex items-baseline justify-between px-1 pb-2">
          <h3 className="text-[17px] font-semibold tracking-tight text-[#111B21] dark:text-white">
            Last 7 days performance
          </h3>
        </div>
        <div className="grid grid-cols-3 gap-2.5">
          {performanceCard(
            "Conversations started",
            conversationsStarted === null ? "…" : conversationsError ? "--" : conversationsStarted,
            "Chats active in the last 7 days")}
          {performanceCard("Catalog views", "--",
            "Not reported to Karobar by WhatsApp")}
          {performanceCard("Status views", "--",
            "Not reported to Karobar by WhatsApp")}
        </div>
        {conversationsError ? (
          <p className="px-1 pt-2 text-[13px] text-rose-600 dark:text-rose-400">
            {conversationsError}{" "}
            <button type="button" onClick={load}
              className="font-semibold underline cursor-pointer">Try again</button>
          </p>
        ) : null}
      </section>

      <WaToolGroup heading="Grow your business">
        <WaToolRow icon="photo" label="Catalog" testId="whatsapp-tools-catalog"
          subtitle="Show products and services" onClick={() => setSheet("catalog")} />
        <WaToolRow icon="poll" label="Advertise" testId="whatsapp-tools-advertise"
          subtitle="Reach new customers with ads" onClick={() => setSheet("advertise")} />
        <WaToolRow icon="broadcast" label="Business broadcasts" testId="whatsapp-tools-broadcast"
          subtitle="Send a message to many customers" onClick={() => setSheet("broadcast")} />
      </WaToolGroup>

      <WaToolGroup heading="Organize">
        <WaToolRow icon="saved" label="Lists" testId="whatsapp-tools-lists"
          subtitle="Organise chats with labels" onClick={() => setSheet("labels")} />
        <WaToolRow icon="chat" label="Quick replies" testId="whatsapp-tools-quick-replies"
          subtitle="Reuse answers you send often" onClick={() => setSheet("quick-replies")} />
      </WaToolGroup>

      <WaToolGroup heading="Manage">
        <WaToolRow icon="bell" label="Greeting message" testId="whatsapp-tools-greeting"
          subtitle="Auto-replies are off in Karobar" onClick={() => setSheet("greeting")} />
        <WaToolRow icon="disappearing" label="Away message" testId="whatsapp-tools-away"
          subtitle="Auto-replies are off in Karobar" onClick={() => setSheet("away")} />
        <WaToolRow icon="contact" label="Business profile" testId="whatsapp-tools-profile"
          subtitle="Name, hours, address and more" onClick={() => setSheet("profile")} />
        <WaToolRow icon="link" label="Short link" testId="whatsapp-tools-short-link"
          subtitle={phone ? `wa.me/${phone}` : "Share a link to start a chat"}
          onClick={() => setSheet("short-link")} />
        <WaToolRow icon="users" label="Facebook & Instagram" testId="whatsapp-tools-facebook"
          subtitle="Link your other accounts" onClick={() => setSheet("facebook")} />
      </WaToolGroup>

      {sheet && sheets[sheet] ? (
        <WaSheet title={sheets[sheet].title} onClose={() => setSheet(null)}
          testId={`whatsapp-tools-sheet-${sheet}`}>
          {sheets[sheet].body}
        </WaSheet>
      ) : null}
    </div>
  );
}
