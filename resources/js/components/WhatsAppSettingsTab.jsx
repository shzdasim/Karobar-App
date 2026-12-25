// WhatsApp Settings tab (2026-12-12, Malik: "bring whatsapp connection
// setting to our sidebar whatsapp with two tabs one inbox other
// settings").
//
// This is a thin standalone host for the EXISTING connection settings
// component (components/settings/WhatsAppSetting.jsx — link/QR/pair
// code, agent start/stop/restart, Phone sync panel, old-messages
// sync). This is the ONLY place connection setup lives in the running
// app (Malik, 2026-12-14: removed from the Settings page; the Setup
// Wizard still offers it during first-run setup).
//
// The host only supplies what DocumentSharingSetting used to supply:
// the settings form (GET /api/settings) and a Save button. Saving
// posts ONLY the whatsapp_* subset — POST /api/settings updates just
// the fields it receives (empty secret = unchanged), so nothing else
// in Settings can be clobbered from here.
//
// Permissions mirror the old location: setting.view to see the form,
// setting.update to edit/save it. The sync actions inside enforce
// whatsapp.manage server-side, exactly as before.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconDownload as ArrowDownOnSquareIcon, IconSettings as Cog6ToothIcon } from "@tabler/icons-react";
import { usePermissions } from "@/api/usePermissions";
import WhatsAppSetting from "@/components/settings/WhatsAppSetting.jsx";
import WhatsAppBusinessSettings from "./WhatsAppBusinessSettings.jsx";
import WhatsAppBotSettings from "./WhatsAppBotSettings.jsx";
import { fileToBase64, waAction, waErrorMessage, waInputCls, waLabelCls } from "./WhatsAppActionMenus.jsx";
import { WaGroupedRow, WaIcon, WaNavScreen, WaSheet, WaSwitch } from "./WhatsAppIos.jsx";
import WhatsAppAvatar from "./WhatsAppAvatar.jsx";
import {
  WA_ADS_INFO, WA_FACEBOOK_INFO, WaInfoSheetBody, WaToolGroup, WaToolRow,
  copyText, linkedPhoneOf,
} from "./WhatsAppToolsTab.jsx";
import {
  currentWhatsAppSoundEnabled, playWhatsAppNotificationSound,
  writeStoredWhatsAppSoundToggle,
} from "@/utils/whatsappNotificationSound.js";

// Full-features account section (2026-12-18): profile name/about,
// privacy, newsletters, communities — all through
// POST /api/whatsapp/action. Voice/video calls and reporting a contact
// are not possible through the linked-device protocol, so they are an
// honest note below, never fake buttons.
const PRIVACY_FIELDS = [
  { key: "last_seen", label: "Last seen", options: [["all", "Everyone"], ["contacts", "My contacts"], ["contact_blacklist", "My contacts except…"], ["none", "Nobody"]] },
  { key: "online", label: "Online", options: [["all", "Everyone"], ["match_last_seen", "Same as last seen"]] },
  { key: "profile_photo", label: "Profile photo", options: [["all", "Everyone"], ["contacts", "My contacts"], ["contact_blacklist", "My contacts except…"], ["none", "Nobody"]] },
  { key: "status", label: "Status", options: [["all", "Everyone"], ["contacts", "My contacts"], ["contact_blacklist", "My contacts except…"], ["none", "Nobody"]] },
  { key: "read_receipts", label: "Read receipts", options: [["all", "On"], ["none", "Off"]] },
  { key: "groups_add", label: "Groups (who can add me)", options: [["all", "Everyone"], ["contacts", "My contacts"], ["contact_blacklist", "My contacts except…"]] },
];

function WhatsAppAccountSection({ canUpdate, only = "all" }) {
  const show = (k) => only === "all" || only === k;
  const [profileStatus, setProfileStatus] = useState("");
  const [privacy, setPrivacy] = useState(null);
  const [privacyError, setPrivacyError] = useState("");
  const [busy, setBusy] = useState("");
  const [newsletter, setNewsletter] = useState({ name: "", description: "", followJid: "" });
  const [community, setCommunity] = useState({ subject: "", body: "" });

  const loadPrivacy = useCallback(async () => {
    setPrivacyError("");
    try {
      const data = await waAction("privacy-get", {});
      setPrivacy(data?.data || {});
    } catch (err) {
      setPrivacyError(waErrorMessage(err, "Could not load privacy settings — is WhatsApp linked?"));
    }
  }, []);
  useEffect(() => { loadPrivacy(); }, [loadPrivacy]);

  const run = async (key, action, payload, success) => {
    setBusy(key);
    try {
      await waAction(action, payload);
      toast.success(success);
      return true;
    } catch (err) {
      toast.error(waErrorMessage(err, "WhatsApp action failed."));
      return false;
    } finally { setBusy(""); }
  };

  const cardCls = "bg-white dark:bg-[#1C1C1E] rounded-[12px] p-4";
  const btnCls = "px-3 h-10 rounded-[10px] bg-[#25D366] text-white text-sm font-semibold disabled:opacity-50 cursor-pointer shrink-0";
  return (
    <div id="wa-settings-account" data-testid="whatsapp-account-section" className="space-y-6 rounded-[12px] bg-[#F2F2F7] dark:bg-black p-3">
      {show("account") && (<section className={cardCls} aria-label="WhatsApp Business profile">
        <h3 className="text-[13px] font-normal uppercase tracking-wide text-[#8E8E93]">WhatsApp Business profile</h3>
        <p className="mt-1 text-xs text-gray-500 dark:text-slate-400">Business name, description, hours and catalog are in Business profile at the top of this tab.</p>
        <label className={waLabelCls} htmlFor="wa-profile-status">About</label>
        <div className="flex gap-2">
          <input id="wa-profile-status" className={waInputCls} value={profileStatus} disabled={!canUpdate}
            onChange={(e) => setProfileStatus(e.target.value)} placeholder="e.g. Open 9am–11pm, home delivery available" />
          <button type="button" className={btnCls} disabled={!canUpdate || busy === "status" || !profileStatus.trim()}
            onClick={() => run("status", "profile-status", { status: profileStatus.trim() }, "About updated.")}>
            {busy === "status" ? "Saving…" : "Save about"}
          </button>
        </div>
      </section>)}

      {show("privacy") && (<section id="wa-settings-privacy" className={cardCls} aria-label="WhatsApp privacy">
        <h3 className="text-[13px] font-normal uppercase tracking-wide text-[#8E8E93]">Privacy</h3>
        {privacyError ? (
          <p className="mt-2 text-sm text-rose-600 dark:text-rose-400">
            {privacyError}{" "}
            <button type="button" onClick={loadPrivacy} className="font-semibold underline cursor-pointer">Try again</button>
          </p>
        ) : !privacy ? (
          <p className="mt-2 text-sm text-gray-500 dark:text-slate-400">Loading privacy settings…</p>
        ) : PRIVACY_FIELDS.map((field) => (
          <div key={field.key} className="flex items-center justify-between gap-3 min-h-[48px] py-2 border-b border-[rgba(60,60,67,.12)] dark:border-[rgba(84,84,88,.35)] last:border-0">
            <label htmlFor={`wa-privacy-${field.key}`} className="text-[16px] text-[#111B21] dark:text-[#E9EDEF]">{field.label}</label>
            <select id={`wa-privacy-${field.key}`} disabled={!canUpdate || busy === field.key}
              value={privacy[field.key] || field.options[0][0]}
              onChange={async (e) => {
                const value = e.target.value;
                if (await run(field.key, "privacy-set", { key: field.key, value }, "Privacy updated.")) {
                  setPrivacy({ ...privacy, [field.key]: value });
                }
              }}
              className="rounded-[10px] bg-[#F2F2F7] dark:bg-[#2C2C2E] px-2.5 py-2 text-[16px] text-[#111B21] dark:text-[#E9EDEF] outline-none cursor-pointer">
              {field.options.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </div>
        ))}
      </section>)}

      {show("communities") && (<section id="wa-settings-communities" className={cardCls} aria-label="WhatsApp channels and communities">
        <h3 className="text-[13px] font-normal uppercase tracking-wide text-[#8E8E93]">Channels &amp; communities</h3>
        <label className={waLabelCls} htmlFor="wa-newsletter-name">New channel (newsletter) name</label>
        <input id="wa-newsletter-name" className={waInputCls} value={newsletter.name} disabled={!canUpdate}
          onChange={(e) => setNewsletter({ ...newsletter, name: e.target.value })} placeholder="Channel name" />
        <label className={waLabelCls} htmlFor="wa-newsletter-desc">Channel description</label>
        <div className="flex gap-2">
          <input id="wa-newsletter-desc" className={waInputCls} value={newsletter.description} disabled={!canUpdate}
            onChange={(e) => setNewsletter({ ...newsletter, description: e.target.value })} placeholder="What this channel is about" />
          <button type="button" className={btnCls} disabled={!canUpdate || busy === "newsletter" || !newsletter.name.trim()}
            onClick={async () => { if (await run("newsletter", "newsletter-create", { name: newsletter.name.trim(), description: newsletter.description.trim() }, "Channel created.")) setNewsletter({ ...newsletter, name: "", description: "" }); }}>
            {busy === "newsletter" ? "Creating…" : "Create channel"}
          </button>
        </div>
        <label className={waLabelCls} htmlFor="wa-newsletter-follow">Follow a channel by JID</label>
        <div className="flex gap-2">
          <input id="wa-newsletter-follow" className={waInputCls} value={newsletter.followJid} disabled={!canUpdate}
            onChange={(e) => setNewsletter({ ...newsletter, followJid: e.target.value })} placeholder="123456789@newsletter" />
          <button type="button" className={btnCls} disabled={!canUpdate || busy === "follow" || !newsletter.followJid.trim()}
            onClick={async () => { if (await run("follow", "newsletter-follow", { jid: newsletter.followJid.trim() }, "Channel followed.")) setNewsletter({ ...newsletter, followJid: "" }); }}>
            {busy === "follow" ? "Following…" : "Follow"}
          </button>
        </div>
        <label className={waLabelCls} htmlFor="wa-community-subject">New community name</label>
        <input id="wa-community-subject" className={waInputCls} value={community.subject} disabled={!canUpdate}
          onChange={(e) => setCommunity({ ...community, subject: e.target.value })} placeholder="Community name" />
        <label className={waLabelCls} htmlFor="wa-community-body">Community description</label>
        <div className="flex gap-2">
          <input id="wa-community-body" className={waInputCls} value={community.body} disabled={!canUpdate}
            onChange={(e) => setCommunity({ ...community, body: e.target.value })} placeholder="What this community is about" />
          <button type="button" className={btnCls} disabled={!canUpdate || busy === "community" || !community.subject.trim()}
            onClick={async () => { if (await run("community", "community-create", { subject: community.subject.trim(), body: community.body.trim() }, "Community created.")) setCommunity({ subject: "", body: "" }); }}>
            {busy === "community" ? "Creating…" : "Create community"}
          </button>
        </div>
        <p className="mt-4 text-xs text-gray-500 dark:text-slate-400">
          Voice/video calls and reporting a contact are not available through
          the linked-device connection Karobar uses — use the WhatsApp app on
          the shop phone for those.
        </p>
      </section>)}
    </div>
  );
}

// Whole-WhatsApp settings (2026-12-18, Malik: "the setting one where we
// update the setting of the whole app") — iOS grouped sections:
// profile photo, notifications, chats, storage and data, help. Device
// prefs (sound, Enter-to-send) persist on this device and are consumed
// by the Topbar chime / composer; profile photo talks to WhatsApp.
function WhatsAppWholeSettings({ canUpdate, only = "all" }) {
  const [sound, setSound] = useState(() => currentWhatsAppSoundEnabled());
  const [enterSend, setEnterSend] = useState(
    () => { try { return localStorage.getItem("karobar_whatsapp_enter_send") !== "off"; } catch { return true; } });
  const [counts, setCounts] = useState(null);
  const [busy, setBusy] = useState("");
  useEffect(() => {
    axios.get("/api/whatsapp/status")
      .then(({ data }) => setCounts(data?.counts || null))
      .catch(() => setCounts(null));
  }, []);
  const section = (label, children, id) => (
    only !== "all" && id !== `wa-settings-${only}` ? null : (
    <section aria-label={label} id={id}>
      <h3 className="px-1 pb-1.5 text-[13px] font-normal uppercase tracking-wide text-[#8E8E93]">{label}</h3>
      <div className="overflow-hidden rounded-[12px] bg-white dark:bg-[#1C1C1E] divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)] text-[#111B21] dark:text-[#E9EDEF]">
        {children}
      </div>
    </section>
    )
  );
  const switchRow = (icon, tile, label, checked, onChange, testId) => (
    <div className="flex min-h-[48px] items-center gap-3 px-3 py-2">
      <span className="inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] text-white" style={{ background: tile }}>
        <WaIcon name={icon} className="h-[18px] w-[18px]" />
      </span>
      <span className="flex-1 text-[16px]">{label}</span>
      <span data-testid={testId}><WaSwitch label={label} checked={checked} onChange={onChange} /></span>
    </div>
  );
  const photoAction = async (key, fn, success) => {
    setBusy(key);
    try { await fn(); toast.success(success); }
    catch (err) { toast.error(waErrorMessage(err, "WhatsApp action failed — is WhatsApp linked?")); }
    finally { setBusy(""); }
  };
  return (
    <div data-testid="whatsapp-whole-settings" className="space-y-6 rounded-[12px] bg-[#F2F2F7] dark:bg-black p-3">
      {section("Profile photo", <>
        <label className="flex min-h-[48px] cursor-pointer items-center gap-3 px-3 py-2 hover:bg-[rgba(120,120,128,.08)]">
          <span className="inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] bg-[#25D366] text-white"><WaIcon name="camera" className="h-[18px] w-[18px]" /></span>
          <span className="flex-1 text-[16px]">{busy === "photo" ? "Uploading…" : "Change profile photo"}</span>
          <input type="file" accept="image/*" className="hidden" disabled={!canUpdate || busy === "photo"}
            onChange={(e) => { const f = e.target.files?.[0]; e.target.value = "";
              if (f) photoAction("photo", async () => waAction("profile-photo", { base64: await fileToBase64(f) }), "Profile photo updated."); }} />
        </label>
        <WaGroupedRow icon="trash" tile="#FF3B30" label="Remove profile photo" danger
          onClick={canUpdate && busy !== "photo-remove"
            ? () => photoAction("photo-remove", () => waAction("profile-photo-remove", {}), "Profile photo removed.")
            : undefined} />
      </>, "wa-settings-profile-photo")}
      {section("Notifications", <>
        {switchRow("bell", "#FF3B30", "Message sound on this device", sound, (v) => {
          setSound(v); writeStoredWhatsAppSoundToggle(v);
          if (v) playWhatsAppNotificationSound();
        }, "whatsapp-setting-sound")}
        <WaGroupedRow icon="info" tile="#8E8E93" label="Toast + desktop alerts"
          value="Top bar bell menu" />
      </>, "wa-settings-notifications")}
      {section("Chats", <>
        {switchRow("send", "#25D366", "Enter to send", enterSend, (v) => {
          setEnterSend(v);
          try { localStorage.setItem("karobar_whatsapp_enter_send", v ? "on" : "off"); } catch { /* device-only */ }
        }, "whatsapp-setting-enter-send")}
        <WaGroupedRow icon="star" tile="#FFCC00" label="Starred messages" value="Chats › compose menu" />
        <WaGroupedRow icon="archive" tile="#8E8E93" label="Archived chats" value="Chats › Archived filter" />
      </>, "wa-settings-chats")}
      {section("Storage and data", <>
        <WaGroupedRow icon="chat" tile="#34C759" label="Stored messages"
          value={counts ? String(counts.messages ?? 0) : "—"} />
        <WaGroupedRow icon="users" tile="#007AFF" label="Contacts"
          value={counts ? String(counts.contacts ?? 0) : "—"} />
        <WaGroupedRow icon="storage" tile="#FF9500" label="Media retention"
          value="Linked device section below" />
      </>, "wa-settings-storage")}
      {section("Help", <>
        <WaGroupedRow icon="calls" tile="#25D366" label="Calls"
          value="History + reject only" />
        <div className="px-3.5 py-3 text-[14px] leading-5 text-[#3A3A3C] dark:text-[#D1D1D6]">
          Karobar connects as a linked device. Chats, groups, status,
          profile and privacy work here; answering or making voice/video
          calls and reporting spam need the WhatsApp Business app on the shop phone.
          Keep the shop phone online so messages keep syncing.
        </div>
      </>, "wa-settings-help")}
    </div>
  );
}

// The whatsapp_* fields WhatsAppSetting edits.
const WHATSAPP_FIELDS = [
  "whatsapp_enabled",
  "whatsapp_provider",
  "whatsapp_access_token",
  "whatsapp_phone_number_id",
  "whatsapp_business_account_id",
  "whatsapp_api_version",
  "whatsapp_api_url",
  "whatsapp_default_country_code",
  "whatsapp_template_name",
  "whatsapp_template_language",
  "whatsapp_auto_fallback",
  "whatsapp_media_retention_days",
];

// Host navigation: onOpenTools() or onNavigateTab("tools") switches to
// the Tools tab; without either, a "whatsapp-open-tools" window event
// is dispatched for the host to listen to.
export default function WhatsAppSettingsTab({ onNavigateTab, onOpenTools } = {}) {
  const { loading: permsLoading, has } = usePermissions();
  const canViewSettings = has("setting.view");
  const canUpdateSettings = has("setting.update");

  const [form, setForm] = useState(null);
  const [waStatus, setWaStatus] = useState(null);
  const [sheet, setSheet] = useState(null);
  // Mobile navigation stack: Settings root -> subpage (push), Back /
  // edge swipe pops. Visited subpages stay mounted so form state and
  // scroll survive, like iPhone.
  const [subpage, setSubpage] = useState(null);
  const [visitedSubpages, setVisitedSubpages] = useState(() => new Set());
  const [subDirection, setSubDirection] = useState("push");
  const openSubpage = (id) => {
    setSubDirection("push");
    setVisitedSubpages((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
    setSubpage(id);
  };
  const popSubpage = () => { setSubDirection("pop"); setSubpage(null); };
  const [starred, setStarred] = useState(null);
  const [starredError, setStarredError] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState(false);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const { data } = await axios.get("/api/settings", { cache: false });
      setForm(data || {});
    } catch (err) {
      setLoadError(
        err?.response?.data?.message ||
          "Could not load WhatsApp settings. Check your connection and try again."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (permsLoading || !canViewSettings) return;
    loadSettings();
  }, [permsLoading, canViewSettings, loadSettings]);

  // Profile card (screenshot): business name/photo/handle from the
  // linked account status — never invented when not linked.
  useEffect(() => {
    axios.get("/api/whatsapp/status")
      .then(({ data }) => setWaStatus(data || {}))
      .catch(() => setWaStatus(null));
  }, []);

  const handleSave = async () => {
    if (!form || saving) return;
    setSaving(true);
    try {
      const payload = {};
      for (const field of WHATSAPP_FIELDS) {
        if (form[field] === undefined) continue;
        if (field === "whatsapp_enabled" || field === "whatsapp_auto_fallback") {
          payload[field] =
            field === "whatsapp_auto_fallback"
              ? form[field] !== false && form[field] !== 0 && form[field] !== "0"
                ? "1"
                : "0"
              : form[field]
                ? "1"
                : "0";
        } else if (field === "whatsapp_media_retention_days") {
          payload[field] = String(form[field] ?? 90);
        } else {
          payload[field] = form[field] ?? "";
        }
      }
      const { data } = await axios.post("/api/settings", payload);
      // Server returns the full settings row (secrets masked) — adopt
      // it so the form shows exactly what was stored.
      if (data && typeof data === "object") setForm(data);
      toast.success("WhatsApp settings saved.");
    } catch (err) {
      toast.error(
        err?.response?.data?.message || "Could not save WhatsApp settings."
      );
    } finally {
      setSaving(false);
    }
  };

  if (!permsLoading && !canViewSettings) {
    return (
      <div className="max-w-xl mx-auto bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl p-6 text-center">
        <Cog6ToothIcon className="w-10 h-10 mx-auto text-gray-400" />
        <h2 className="mt-3 text-lg font-bold text-gray-900 dark:text-slate-100">
          WhatsApp settings
        </h2>
        <p className="mt-2 text-sm text-gray-600 dark:text-slate-300">
          You do not have permission to view settings (setting.view). Ask an
          admin to grant it — the inbox tab still works without it.
        </p>
      </div>
    );
  }

  if (loading || !form) {
    return (
      <div className="p-6 text-center text-sm text-gray-500 dark:text-slate-400">
        {loadError ? (
          <>
            <p>{loadError}</p>
            <button
              type="button"
              onClick={loadSettings}
              className="mt-3 h-9 px-3 text-xs font-semibold rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
            >
              Try again
            </button>
          </>
        ) : (
          "Loading WhatsApp settings…"
        )}
      </div>
    );
  }

  const scrollToSection = (id) => {
    const map = {
      "wa-settings-business": "business",
      "wa-settings-bot": "bot",
      "wa-settings-communities": "communities",
      "wa-settings-linked-device": "linked",
      "wa-settings-account": "account",
      "wa-settings-privacy": "privacy",
      "wa-settings-chats": "chats",
      "wa-settings-notifications": "notifications",
      "wa-settings-storage": "storage",
      "wa-settings-help": "help",
    };
    if (map[id]) openSubpage(map[id]);
  };
  const openTools = () => {
    if (onOpenTools) onOpenTools();
    else if (onNavigateTab) onNavigateTab("tools");
    else window.dispatchEvent(new CustomEvent("whatsapp-open-tools"));
  };
  const loadStarred = async () => {
    setStarred(null); setStarredError("");
    try {
      const { data } = await axios.get("/api/whatsapp/messages",
        { params: { starred: 1, per_page: 100 } });
      setStarred((data?.data || []).filter((m) => m.starred));
    } catch (err) {
      setStarred([]);
      setStarredError(waErrorMessage(err, "Could not load starred messages."));
    }
  };

  const agent = waStatus?.agent || {};
  const bizProfile = waStatus?.business_profile || agent.business_profile || {};
  const linkedPhone = linkedPhoneOf(waStatus);
  const profileName = bizProfile.name || agent.user?.name || "WhatsApp Business";
  const profileHandle = bizProfile.username
    ? `@${String(bizProfile.username).replace(/^@/, "")}`
    : linkedPhone ? `+${linkedPhone}` : "Not linked yet";
  const profilePhoto = bizProfile.photo_url || bizProfile.profile_photo_url
    || bizProfile.picture || null;
  const inviteText = linkedPhone
    ? `Chat with ${profileName} on WhatsApp: https://wa.me/${linkedPhone}`
    : `Chat with ${profileName} on WhatsApp Business.`;

  const infoSheets = {
    advertise: { title: "Advertise", paragraphs: WA_ADS_INFO,
      link: { href: "https://business.facebook.com/", label: "Open Meta Business Suite" } },
    "manage-ads": { title: "Manage ads", paragraphs: WA_ADS_INFO,
      link: { href: "https://business.facebook.com/", label: "Open Meta Business Suite" } },
    facebook: { title: "Facebook", paragraphs: WA_FACEBOOK_INFO,
      link: { href: "https://business.facebook.com/", label: "Open Meta Business Suite" } },
    events: { title: "Events", paragraphs: [
      "Events are not available inside Karobar. WhatsApp events live inside group chats, and the linked-device connection Karobar uses cannot create or list them.",
      "Create and manage events in the WhatsApp Business app on the shop phone — the group chat itself still shows here in Chats.",
    ] },
    "live-location": { title: "Live location", paragraphs: [
      "No live location is being shared from Karobar — that is why this shows None.",
      "Live location sharing runs from the phone: start or stop it in the WhatsApp Business app. To send the shop's fixed location in a chat here, use the attach (+) menu in that chat.",
    ] },
    appearance: { title: "Appearance", paragraphs: [
      "WhatsApp in Karobar follows Karobar's own light/dark appearance, so it always matches the rest of the app — there is no separate WhatsApp theme to set here.",
      "Change the appearance in Karobar Settings and this tab, Chats and Tools will follow it.",
    ] },
  };

  const SUBPAGES = {
    bot: { title: "AI reply assistant", body: (
      <WhatsAppBotSettings canUpdate={canUpdateSettings} />
    ) },
    business: { title: "Business profile", body: (<>
      <WhatsAppBusinessSettings canUpdate={canUpdateSettings} />
      <WhatsAppWholeSettings canUpdate={canUpdateSettings} only="profile-photo" />
    </>) },
    communities: { title: "Communities", body: <WhatsAppAccountSection canUpdate={canUpdateSettings} only="communities" /> },
    account: { title: "Account", body: <WhatsAppAccountSection canUpdate={canUpdateSettings} only="account" /> },
    privacy: { title: "Privacy", body: <WhatsAppAccountSection canUpdate={canUpdateSettings} only="privacy" /> },
    chats: { title: "Chats", body: <WhatsAppWholeSettings canUpdate={canUpdateSettings} only="chats" /> },
    notifications: { title: "Notifications", body: <WhatsAppWholeSettings canUpdate={canUpdateSettings} only="notifications" /> },
    storage: { title: "Storage and data", body: <WhatsAppWholeSettings canUpdate={canUpdateSettings} only="storage" /> },
    help: { title: "Help", body: <WhatsAppWholeSettings canUpdate={canUpdateSettings} only="help" /> },
    linked: { title: "Linked devices", body: (<>
      <WhatsAppSetting form={form} setForm={setForm} canUpdate={canUpdateSettings}
        disableInputs={!canUpdateSettings} />
      {canUpdateSettings && (
        <div className="flex items-center justify-end gap-3">
          <span className="text-xs text-gray-500 dark:text-slate-400">
            Saves the WhatsApp provider, country code, retention and fallback settings above.
          </span>
          <button type="button" onClick={handleSave} disabled={saving}
            className="px-4 py-2 rounded-xl text-xs font-semibold bg-[#008069] text-white hover:bg-[#006e5c] disabled:opacity-60 flex items-center gap-1.5 shadow-sm">
            <ArrowDownOnSquareIcon className="w-4 h-4" />
            <span>{saving ? "Saving…" : "Save WhatsApp Settings"}</span>
          </button>
        </div>
      )}
    </>) },
  };

  return (
    <div className="space-y-6">
    <div data-testid="whatsapp-settings-root" className={subpage ? "hidden" : `space-y-6 ${subDirection === "pop" ? "wa-nav-pop" : ""}`}>
      {/* Profile card (screenshot) — taps through to the real
          business-profile section below. */}
      <button type="button" data-testid="whatsapp-settings-profile-card"
        onClick={() => scrollToSection("wa-settings-business")}
        className="flex w-full items-center gap-3.5 rounded-[16px] bg-white dark:bg-[#1C1C1E] p-4 text-left cursor-pointer hover:bg-[rgba(120,120,128,.08)]">
        <WhatsAppAvatar photoUrl={profilePhoto} name={profileName} phone={linkedPhone}
          className="h-[60px] w-[60px] text-[22px]"
          fallbackClassName="bg-[#DFE5E7] dark:bg-[#2A3942] text-[#54656F] dark:text-[#D1D7DB]" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[20px] font-semibold leading-6 text-[#111B21] dark:text-white">
            {profileName}
          </span>
          <span className="block truncate text-[14px] leading-5 text-[#8E8E93]">
            {[bizProfile.category, profileHandle].filter(Boolean).join(" · ")}
          </span>
        </span>
        <WaIcon name="chevron" className="h-4 w-4 shrink-0 text-[#C7C7CC]" />
      </button>

      <WaToolGroup heading="Business">
        <WaToolRow icon="poll" label="Advertise" subtitle="Reach new customers with ads"
          testId="whatsapp-settings-advertise" onClick={() => setSheet("advertise")} />
        <WaToolRow icon="document" label="Manage ads" subtitle="Ads run in Meta Ads Manager"
          testId="whatsapp-settings-manage-ads" onClick={() => setSheet("manage-ads")} />
        <WaToolRow icon="chats" label="AI reply assistant" subtitle="Draft replies you approve — off by default"
          testId="whatsapp-settings-bot"
          onClick={() => scrollToSection("wa-settings-bot")} />
        <WaToolRow icon="settings" label="Business tools" subtitle="Catalog, broadcasts, lists and more"
          testId="whatsapp-settings-business-tools" onClick={openTools} />
        <WaToolRow icon="broadcast" label="Business broadcasts" subtitle="Send a message to many customers"
          testId="whatsapp-settings-broadcasts" onClick={openTools} />
        <WaToolRow icon="disappearing" label="Events" subtitle="Group events live on the phone"
          testId="whatsapp-settings-events" onClick={() => setSheet("events")} />
        <WaToolRow icon="star" label="Starred messages" subtitle="Messages you starred in chats"
          testId="whatsapp-settings-starred"
          onClick={() => { setSheet("starred"); loadStarred(); }} />
        <WaToolRow icon="group" label="Communities" subtitle="Channels and communities"
          testId="whatsapp-settings-communities"
          onClick={() => scrollToSection("wa-settings-communities")} />
        <WaToolRow icon="location" label="Live location" value="None"
          subtitle="Location sharing from the phone"
          testId="whatsapp-settings-live-location" onClick={() => setSheet("live-location")} />
      </WaToolGroup>

      <WaToolGroup heading="Settings">
        <WaToolRow icon="device" label="Linked devices" subtitle="QR link, agent and phone sync"
          testId="whatsapp-settings-linked-devices"
          onClick={() => scrollToSection("wa-settings-linked-device")} />
        <WaToolRow icon="contact" label="Account" subtitle="About, channels and communities"
          testId="whatsapp-settings-account-row"
          onClick={() => scrollToSection("wa-settings-account")} />
        <WaToolRow icon="shield" label="Privacy" subtitle="Last seen, photo, read receipts"
          testId="whatsapp-settings-privacy-row"
          onClick={() => scrollToSection("wa-settings-privacy")} />
        <WaToolRow icon="chats" label="Chats" subtitle="Enter to send, starred, archived"
          testId="whatsapp-settings-chats-row"
          onClick={() => scrollToSection("wa-settings-chats")} />
        <WaToolRow icon="viewOnce" label="Appearance" subtitle="Follows Karobar light/dark"
          testId="whatsapp-settings-appearance" onClick={() => setSheet("appearance")} />
        <WaToolRow icon="bell" label="Notifications" subtitle="Message sound on this device"
          testId="whatsapp-settings-notifications-row"
          onClick={() => scrollToSection("wa-settings-notifications")} />
        <WaToolRow icon="storage" label="Storage and data" subtitle="Stored messages and contacts"
          testId="whatsapp-settings-storage-row"
          onClick={() => scrollToSection("wa-settings-storage")} />
      </WaToolGroup>

      <WaToolGroup heading="More">
        <WaToolRow icon="users" label="Facebook" subtitle="Link your Facebook Page"
          testId="whatsapp-settings-facebook" onClick={() => setSheet("facebook")} />
        <WaToolRow icon="addUser" label="Invite a friend" subtitle="Share the shop's WhatsApp link"
          testId="whatsapp-settings-invite" onClick={() => setSheet("invite")} />
        <WaToolRow icon="help" label="Help" subtitle="What works here, what needs the phone"
          testId="whatsapp-settings-help-row"
          onClick={() => scrollToSection("wa-settings-help")} />
      </WaToolGroup>

    </div>
    {[...visitedSubpages].map((id) => (
      <WaNavScreen key={id} testId={`whatsapp-settings-subpage-${id}`}
        direction="push" onSwipeBack={subpage === id ? popSubpage : undefined}
        className={subpage === id ? "space-y-6" : "hidden"}>
        <div className="flex items-center gap-1">
          <button type="button" data-testid="whatsapp-settings-back" onClick={popSubpage}
            aria-label="Back to Settings"
            className="inline-flex items-center gap-0.5 text-[17px] font-medium text-[#008069] dark:text-[#25D366] cursor-pointer">
            <WaIcon name="back" className="h-[24px] w-[24px]" />Settings
          </button>
        </div>
        <h2 className="px-1 text-[34px] font-bold leading-10 tracking-tight text-[#111B21] dark:text-white">
          {SUBPAGES[id].title}
        </h2>
        {SUBPAGES[id].body}
      </WaNavScreen>
    ))}

      {sheet && infoSheets[sheet] ? (
        <WaSheet title={infoSheets[sheet].title} onClose={() => setSheet(null)}
          testId={`whatsapp-settings-sheet-${sheet}`}>
          <WaInfoSheetBody paragraphs={infoSheets[sheet].paragraphs}
            link={infoSheets[sheet].link} />
        </WaSheet>
      ) : null}

      {sheet === "starred" ? (
        <WaSheet title="Starred messages" onClose={() => setSheet(null)}
          testId="whatsapp-settings-sheet-starred">
          {starred === null ? (
            <p className="text-[15px] text-[#8E8E93]">Loading starred messages…</p>
          ) : starredError ? (
            <p className="text-[15px] text-rose-600 dark:text-rose-400">
              {starredError}{" "}
              <button type="button" onClick={loadStarred}
                className="font-semibold underline cursor-pointer">Try again</button>
            </p>
          ) : starred.length === 0 ? (
            <p className="text-[15px] text-[#8E8E93]">
              No starred messages yet. Star a message from its menu in a
              chat and it will show here.
            </p>
          ) : starred.map((m) => (
            <div key={m.id}
              className="mb-2 rounded-[10px] bg-white dark:bg-[#2C2C2E] px-3 py-2.5">
              <span className="flex items-center gap-1 text-[13px] font-semibold text-[#008069] dark:text-[#25D366]">
                <WaIcon name="star" className="h-3.5 w-3.5" />
                {m.display_name || (m.phone ? `+${m.phone}` : "Chat")}
              </span>
              <span className="block truncate text-[15px] text-[#111B21] dark:text-[#E9EDEF]">
                {m.body || m.message_type || "Message"}
              </span>
            </div>
          ))}
        </WaSheet>
      ) : null}

      {sheet === "invite" ? (
        <WaSheet title="Invite a friend" onClose={() => setSheet(null)}
          testId="whatsapp-settings-sheet-invite">
          <div className="rounded-[16px] bg-white dark:bg-[#2C2C2E] p-4">
            <p className="text-[15px] leading-6 text-[#3A3A3C] dark:text-[#D1D1D6]">
              {linkedPhone
                ? "Share this invite — anyone who opens the link starts a WhatsApp chat with the shop."
                : "No WhatsApp Business number is linked yet, so the invite has no chat link. Link the shop number in Linked devices below and the real wa.me link will be included."}
            </p>
            <p className="mt-3 break-all rounded-[10px] bg-[#F2F2F7] dark:bg-black px-3 py-2.5 text-[15px] text-[#111B21] dark:text-[#E9EDEF] select-all">
              {inviteText}
            </p>
            <button type="button"
              className="mt-4 h-11 w-full rounded-[12px] bg-[#25D366] text-[16px] font-semibold text-white cursor-pointer"
              onClick={() => copyText(inviteText, "Invite copied.")}>
              Copy invite
            </button>
          </div>
        </WaSheet>
      ) : null}
    </div>
  );
}
