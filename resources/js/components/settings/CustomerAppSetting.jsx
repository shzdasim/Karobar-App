// Settings -> Customer App tab: TRUE settings only (ordering switch,
// catalogue, Firebase relay/watcher, fulfilment & money, shop profile,
// anti-abuse/blocklist). Deals, Coupons, App Content (home-screen
// merchandising) and the delivery charges (fee / minimum order /
// free-delivery threshold) moved to the Online Orders page tabs
// (pages/CustomerApp/AppManagement.jsx) — no duplicate homes, only a
// pointer below. The save payload deliberately EXCLUDES merchandising
// and the delivery charges
// (buildCustomerAppSettingsPayload), so this form can never overwrite
// App Content edited on the desk; App Content saves only
// { merchandising } the other way. Loads/saves via
// /api/customer-app/settings, publishes via /api/customer-app/publish,
// own Save button. Gated by customer_app.settings (Setting.jsx hides
// the tab without it; the API enforces it too). Ordering defaults OFF.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link } from "react-router-dom";
import { IconDeviceMobile as DevicePhoneMobileIcon, IconShieldCheck as ShieldCheckIcon, IconAlertTriangle as ExclamationTriangleIcon, IconUpload as ArrowUpTrayIcon } from "@tabler/icons-react";
import {
  ToggleField, NumberField, TextField, Section,
  labelClass, hintClass,
} from "@/components/customerAppFields.jsx";
import {
  parseCustomerAppSettings, buildCustomerAppSettingsPayload,
  apiErrorMessages, CUSTOMER_APP_GREEN,
} from "@/utils/customerApp.js";

function formatDateTime(v) {
  if (!v) return "Never";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
}

// --- Watcher service (headless) panel -----------------------------------
// Desktop-shell IPC contract (preload exposes window.karobarWatcher):
//   getStatus() -> { installed, running, state?, pid?, started_at?,
//                    version?, message?, error? }
//   install() / start() / stop() / restart() -> status-like result
//   getLogs()   -> string | string[] | { lines|logs|text }
// Older shells / plain browser have no bridge: the panel then says so
// plainly (desktop shell update needed / fallback mode) and every
// button stays disabled — no dummy controls. `attached` comes from
// connect-info (watcher_service.attached): true = this backend IS the
// service process, so closing the Karobar window is safe.
function watcherBridge() {
  if (typeof window === "undefined") return null;
  const bridge = window.karobarWatcher;
  return bridge && typeof bridge.getStatus === "function" ? bridge : null;
}

// A patch update delivers electron/shell (this bridge) but NOT
// electron/main.cjs, so an older installed shell exposes the bridge
// with no 'watcher:*' handlers behind it. Electron then rejects with
// "No handler registered for 'watcher:install'". That is a shell too
// old for the watcher service — say so plainly and disable the
// buttons instead of showing the raw IPC error.
function isMissingWatcherHandler(err) {
  return /No handler registered for 'watcher:/.test(String(err?.message || err || ""));
}

const WATCHER_SHELL_TOO_OLD =
  "Desktop shell update needed: this Karobar was updated by patch, which cannot add the watcher service. Install the full City Pharmacy desktop installer, reopen Karobar, then install the watcher here. Until then, leave Karobar open (minimise is fine).";

function normalizeWatcherStatus(raw) {
  if (!raw || typeof raw !== "object") return null;
  const state = String(raw.state || raw.status || "").toLowerCase();
  const installed = typeof raw.installed === "boolean" ? raw.installed
    : typeof raw.is_installed === "boolean" ? raw.is_installed
      : state ? state !== "not_installed" && state !== "not-installed" : null;
  const running = typeof raw.running === "boolean" ? raw.running
    : typeof raw.is_running === "boolean" ? raw.is_running
      : state ? ["running", "started", "active"].includes(state) : null;
  return {
    installed, running, state: state || null,
    pid: raw.pid ?? null,
    started_at: raw.started_at || raw.startedAt || null,
    version: raw.version || null,
    message: raw.message || null,
    error: raw.error || null,
  };
}

function normalizeWatcherLogs(raw) {
  const value = raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw.lines ?? raw.logs ?? raw.text ?? "") : raw;
  const lines = Array.isArray(value) ? value.map(String)
    : String(value || "").split(/\r?\n/);
  return lines.filter((l) => l.trim() !== "").slice(-100);
}

function WatcherServicePanel({ attached }) {
  const [status, setStatus] = useState(null);
  const [statusError, setStatusError] = useState(null);
  const [busy, setBusy] = useState(null); // install|start|stop|restart|logs
  const [logs, setLogs] = useState(null); // null = not loaded yet
  const [shellTooOld, setShellTooOld] = useState(false);
  const bridge = watcherBridge();
  const bridgeUsable = Boolean(bridge) && !shellTooOld;

  const refresh = useCallback(async () => {
    const b = watcherBridge();
    if (!b) { setStatus(null); return; }
    try {
      setStatus(normalizeWatcherStatus(await b.getStatus()));
      setStatusError(null);
      setShellTooOld(false);
    } catch (err) {
      if (isMissingWatcherHandler(err)) {
        setShellTooOld(true);
        setStatus(null);
        setStatusError(null);
      } else {
        setStatusError(err?.message || "Could not read the watcher service status.");
      }
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const runAction = async (action) => {
    const b = watcherBridge();
    if (!b || busy) return;
    if (typeof b[action] !== "function") {
      toast.error("Desktop shell update needed — this Karobar build cannot control the watcher service yet.");
      return;
    }
    if (action === "install" && !window.confirm(
      "Install the watcher service?\n\nWindows will ask for permission once (one UAC prompt). After that, Karobar can close and OTP codes, app orders and alerts keep working while this PC stays on.",
    )) return;
    if (action === "stop" && !window.confirm(
      "Stop the watcher service?\n\nWhile it is stopped and Karobar is closed, OTP codes, app orders and order alerts pause until it is started again.",
    )) return;
    setBusy(action);
    // Bounded wait: "Working…" must never stick (an idle elevated
    // console once held it for minutes). Poll status meanwhile and
    // give up plainly after 3.5 minutes; main also bounds at 3.
    const poll = setInterval(() => { refresh(); }, 5000);
    try {
      const result = await Promise.race([
        b[action](),
        new Promise((_, reject) => setTimeout(
          () => reject(new Error(
            `Watcher ${action} is taking too long. Press Refresh status — `
            + "if the service is still stopped, press Show logs.")),
          210000)),
      ]);
      const next = normalizeWatcherStatus(result);
      if (next) setStatus(next);
      if (result && result.ok === false) {
        toast.error(result.message || result.error || `Watcher service ${action} failed.`);
      } else {
        toast.success({
          install: "Watcher service installed — Karobar can now close; keep this PC on.",
          start: "Watcher service started.",
          stop: "Watcher service stopped.",
          restart: "Watcher service restarted.",
        }[action]);
      }
    } catch (err) {
      if (isMissingWatcherHandler(err)) {
        setShellTooOld(true);
        toast.error(WATCHER_SHELL_TOO_OLD);
      } else {
        toast.error(err?.message || `Watcher service ${action} failed.`);
      }
    } finally {
      clearInterval(poll);
      setBusy(null);
      refresh();
    }
  };

  const loadLogs = async () => {
    const b = watcherBridge();
    if (!b || busy) return;
    const getLogs = typeof b.getLogs === "function" ? b.getLogs
      : typeof b.tailLogs === "function" ? b.tailLogs : null;
    if (!getLogs) {
      toast.error("Desktop shell update needed — this Karobar build cannot show watcher logs yet.");
      return;
    }
    setBusy("logs");
    try {
      setLogs(normalizeWatcherLogs(await getLogs.call(b)));
    } catch (err) {
      if (isMissingWatcherHandler(err)) {
        setShellTooOld(true);
        toast.error(WATCHER_SHELL_TOO_OLD);
      } else {
        toast.error(err?.message || "Could not read the watcher service logs.");
      }
    } finally {
      setBusy(null);
    }
  };

  const installed = status?.installed;
  const running = status?.running;
  const statusLine = !bridgeUsable
    ? "Desktop shell update needed / fallback mode"
    : statusError
      ? `Status unavailable — ${statusError}`
      : !status
        ? "Checking watcher service…"
        : installed === false
          ? "Not installed yet"
          : running
            ? `Running${status.pid ? ` (pid ${status.pid})` : ""}${status.started_at ? ` since ${formatDateTime(status.started_at)}` : ""}`
            : installed
              ? "Installed but stopped"
              : "Status unknown — press Refresh";

  const actionButton = (action, label, disabled) => (
    <button
      type="button"
      className="products-action shrink-0"
      disabled={!bridgeUsable || Boolean(busy) || disabled}
      onClick={() => runAction(action)}
    >
      <span>{busy === action ? "Working…" : label}</span>
    </button>
  );

  return (
    <div
      className="rounded-2xl border border-gray-200 dark:border-slate-700 p-4 text-sm text-gray-700 dark:text-slate-300 space-y-2"
      data-watcher-service-panel
    >
      <p className="text-base font-bold text-gray-900 dark:text-slate-100">
        Watcher service (headless)
      </p>
      <p>
        The watcher service runs quietly in the background on this PC —
        it sends WhatsApp OTP codes, imports app orders and sends order
        alerts <b>even when Karobar is closed</b>. You can close Karobar
        freely; <b>this PC must stay on</b> (not shut down, not asleep).
        Installing asks Windows for permission <b>once</b> (one UAC
        prompt) — after that it starts itself with Windows.
      </p>
      <p>
        <span className="font-bold text-gray-900 dark:text-slate-100">Service:</span>{" "}
        <span className={running ? "font-semibold text-emerald-700 dark:text-emerald-300"
          : "font-semibold text-amber-700 dark:text-amber-300"}>
          {statusLine}
        </span>
        {status?.version ? ` · version ${status.version}` : ""}
      </p>
      <p>
        <span className="font-bold text-gray-900 dark:text-slate-100">This window:</span>{" "}
        {attached
          ? "attached to the watcher service — closing Karobar will not pause OTP or orders."
          : "fallback mode — Karobar itself is doing the watching, so closing Karobar pauses OTP and orders until the service is installed and running."}
      </p>
      {!bridgeUsable && (
        <p className="font-semibold text-amber-700 dark:text-amber-300" role="alert">
          {shellTooOld
            ? WATCHER_SHELL_TOO_OLD
            : "Desktop shell update needed / fallback mode: this Karobar build cannot install or control the watcher service yet. Update the desktop app, then install it here. Until then, leave Karobar open (minimise is fine)."}
        </p>
      )}
      {status?.error && (
        <p className="font-semibold text-rose-700 dark:text-rose-300" role="alert">
          {status.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2 pt-1">
        {actionButton("install", installed ? "Installed" : "Install", installed === true)}
        {actionButton("start", "Start", running === true || installed === false)}
        {actionButton("stop", "Stop", running === false || installed === false)}
        {actionButton("restart", "Restart", installed === false)}
        <button
          type="button"
          className="products-action shrink-0"
          disabled={!bridgeUsable || Boolean(busy)}
          onClick={refresh}
        >
          <span>Refresh status</span>
        </button>
        <button
          type="button"
          className="products-action shrink-0"
          disabled={!bridgeUsable || Boolean(busy)}
          onClick={loadLogs}
        >
          <span>{busy === "logs" ? "Loading logs…" : logs ? "Refresh logs" : "Show logs"}</span>
        </button>
      </div>
      {logs && (
        <div>
          <p className="font-bold text-gray-900 dark:text-slate-100">
            Watcher logs (latest {logs.length} line{logs.length === 1 ? "" : "s"})
          </p>
          {logs.length === 0 ? (
            <p>No log lines yet.</p>
          ) : (
            <pre className="mt-1 max-h-64 overflow-auto rounded-lg bg-gray-900 p-3 text-xs leading-relaxed text-gray-100 whitespace-pre-wrap break-words">
              {logs.join("\n")}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export default function CustomerAppSetting() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [saveErrors, setSaveErrors] = useState([]);
  const [form, setForm] = useState(() => parseCustomerAppSettings({}));
  const [publishStatus, setPublishStatus] = useState(null);
  const [connectInfo, setConnectInfo] = useState(null);
  const [blocklist, setBlocklist] = useState([]);
  const [blocklistError, setBlocklistError] = useState(null);
  const [blockPhone, setBlockPhone] = useState("");
  const [blockReason, setBlockReason] = useState("");
  const [blockBusy, setBlockBusy] = useState(false);
  const [watcherBusy, setWatcherBusy] = useState(false);

  const set = (name, value) => setForm((s) => ({ ...s, [name]: value }));

  const loadPublishStatus = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/customer-app/publish-status");
      setPublishStatus(data || null);
    } catch {
      setPublishStatus(null);
    }
  }, []);

  const loadConnectInfo = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/customer-app/connect-info");
      setConnectInfo(data || null);
    } catch {
      setConnectInfo(null);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get("/api/customer-app/settings");
      setForm(parseCustomerAppSettings(data || {}));
      setLoadError(null);
    } catch (err) {
      setLoadError(apiErrorMessages(err, "Could not load Customer App settings.")[0]);
    } finally {
      setLoading(false);
    }
    loadPublishStatus();
    loadConnectInfo();
  }, [loadPublishStatus, loadConnectInfo]);

  const loadBlocklist = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/customer-app/blocklist");
      setBlocklist(Array.isArray(data?.data) ? data.data : []);
      setBlocklistError(null);
    } catch (err) {
      setBlocklistError(
        apiErrorMessages(err, "Could not load blocked phone numbers.")[0],
      );
    }
  }, []);

  useEffect(() => { load(); loadBlocklist(); }, [load, loadBlocklist]);

  const restartWatcher = async () => {
    if (watcherBusy) return;
    setWatcherBusy(true);
    try {
      const { data } = await axios.post("/api/customer-app/watcher/restart");
      if (data?.watcher_running) {
        toast.success("Order watcher restarted — waiting app orders will import now.");
      } else {
        toast.error("Order watcher still not running — check the Firebase setup on the Bookers page.");
      }
    } catch (err) {
      apiErrorMessages(err, "Could not restart the order watcher.")
        .forEach((m) => toast.error(m));
    } finally {
      setWatcherBusy(false);
      loadConnectInfo();
    }
  };

  const addBlockedPhone = async () => {
    if (blockBusy || !blockPhone.trim()) return;
    setBlockBusy(true);
    try {
      const { data } = await axios.post("/api/customer-app/blocklist", {
        phone: blockPhone.trim(),
        reason: blockReason.trim() || null,
      });
      toast.success(`${data?.data?.phone || blockPhone.trim()} blocked from ordering.`);
      setBlockPhone("");
      setBlockReason("");
      loadBlocklist();
    } catch (err) {
      apiErrorMessages(err, "Could not block that phone number.")
        .forEach((m) => toast.error(m));
    } finally {
      setBlockBusy(false);
    }
  };

  const removeBlockedPhone = async (entry) => {
    if (blockBusy) return;
    setBlockBusy(true);
    try {
      await axios.delete(`/api/customer-app/blocklist/${entry.id}`);
      toast.success(`${entry.phone} removed from the blocklist.`);
      loadBlocklist();
    } catch (err) {
      apiErrorMessages(err, "Could not remove that phone number.")
        .forEach((m) => toast.error(m));
    } finally {
      setBlockBusy(false);
    }
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setSaveErrors([]);
    try {
      const { data } = await axios.put(
        "/api/customer-app/settings",
        buildCustomerAppSettingsPayload(form),
      );
      setForm(parseCustomerAppSettings(data || {}));
      toast.success("Customer App settings saved.");
      // Nav badge / Online Orders visibility react at once (kill switch).
      window.dispatchEvent(new CustomEvent("customer-app-settings-changed"));
      loadPublishStatus();
    } catch (err) {
      const messages = apiErrorMessages(err, "Could not save Customer App settings.");
      setSaveErrors(messages);
      messages.forEach((m) => toast.error(m));
    } finally {
      setSaving(false);
    }
  };

  const publish = async () => {
    if (publishing) return;
    setPublishing(true);
    try {
      const { data } = await axios.post("/api/customer-app/publish", {});
      toast.success(
        `Catalogue published — ${data?.product_count ?? 0} products (version ${data?.version || "—"}).`,
      );
      loadPublishStatus();
      load();
    } catch (err) {
      apiErrorMessages(err, "Could not publish the catalogue.")
        .forEach((m) => toast.error(m));
    } finally {
      setPublishing(false);
    }
  };

  const effective = form.effective || {};
  const fallbackHint = (raw, effectiveValue, what) => (
    raw
      ? `Customers see: ${raw}`
      : effectiveValue
        ? `Blank = customers see your Business Profile ${what}: ${effectiveValue}`
        : `Blank = customers see your Business Profile ${what} (not set there yet).`
  );

  return (
    <div className="settings-block" data-customer-app-settings>
      <div className="settings-block-heading">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className="settings-block-icon"
            style={{ color: "#fff", backgroundColor: CUSTOMER_APP_GREEN }}
          >
            <DevicePhoneMobileIcon />
          </div>
          <div className="min-w-0">
            <h2 className="settings-block-title">Customer App — Online Ordering</h2>
            <p className="settings-block-note">
              Customers order from the City Pharmacy app at retail prices;
              orders land on the Online Orders desk for your staff to confirm.
            </p>
          </div>
        </div>
        <img
          src="/city-pharmacy-logo.png"
          alt="City Pharmacy"
          className="hidden md:block h-9 w-auto bg-white rounded-lg border border-gray-200 px-2 py-1 object-contain shrink-0"
        />
        <span
          className="settings-chip"
          style={{ "--settings-chip": form.ordering_enabled ? CUSTOMER_APP_GREEN : "#64748b" }}
        >
          <ShieldCheckIcon aria-hidden="true" />
          {form.ordering_enabled ? "Ordering ON" : "Ordering OFF"}
        </span>
      </div>

      <div className="settings-body space-y-8">
        {loading ? (
          <p className="text-sm text-gray-600 dark:text-slate-400">Loading Customer App settings…</p>
        ) : loadError ? (
          <div className="settings-note" role="alert">
            <ExclamationTriangleIcon aria-hidden="true" />
            <div>
              <span className="settings-note-title">Could not load these settings</span>
              {loadError}
            </div>
          </div>
        ) : (
          <>
            {/* Master switch */}
            <Section title="Customer ordering">
              <div
                className="rounded-2xl border p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                style={{ borderColor: form.ordering_enabled ? CUSTOMER_APP_GREEN : undefined }}
              >
                <div className="min-w-0">
                  <p className="text-base font-bold text-gray-900 dark:text-slate-100">
                    Enable customer ordering
                  </p>
                  <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
                    Off by default. While off, customers cannot place orders
                    and no badge or alerts appear; the Online Orders desk
                    stays in the sidebar (Sales &amp; POS) so staff can always
                    find it. Turning it off again is the kill switch — new
                    orders stop immediately; orders already received stay on
                    the desk to finish.
                  </p>
                </div>
                <label className="inline-flex items-center gap-2.5 cursor-pointer select-none shrink-0">
                  <input
                    type="checkbox"
                    checked={form.ordering_enabled}
                    onChange={(e) => set("ordering_enabled", e.target.checked)}
                    className="sr-only peer"
                    aria-label="Enable customer ordering"
                  />
                  <span
                    aria-hidden="true"
                    className="relative inline-flex h-7 w-12 shrink-0 items-center rounded-full transition-colors"
                    style={{ backgroundColor: form.ordering_enabled ? CUSTOMER_APP_GREEN : "#cbd5e1" }}
                  >
                    <span className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${form.ordering_enabled ? "translate-x-6" : "translate-x-1"}`} />
                  </span>
                  <span className="text-sm font-bold uppercase tracking-wide">
                    {form.ordering_enabled ? "On" : "Off"}
                  </span>
                </label>
              </div>
              {form.ordering_enabled && (
                <p className="text-sm text-gray-700 dark:text-slate-300">
                  Orders are handled on the{" "}
                  <Link to="/online-orders" className="font-bold underline text-amber-800 dark:text-amber-300">
                    Online Orders desk
                  </Link>
                  . Save after changing anything below, then publish the catalogue
                  so customers see the latest products and prices.
                </p>
              )}
            </Section>

            {/* Catalogue */}
            <Section
              title="Catalogue"
              note="All medicines are listed for customers — including prescription (Rx) and controlled medicines, in every category. Stock quantities are never shown — only Available / Not Available."
            >
              <div className="rounded-2xl border border-gray-200 dark:border-slate-700 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="text-sm text-gray-700 dark:text-slate-300">
                  <p>
                    <span className="font-bold text-gray-900 dark:text-slate-100">Last published:</span>{" "}
                    {formatDateTime(publishStatus?.last_published_at || form.last_published_at)}
                  </p>
                  <p className="mt-0.5">
                    Version {publishStatus?.last_published_version || form.last_published_version || "—"}
                    {" · "}
                    {publishStatus?.last_published_count ?? form.last_published_count ?? 0} products
                  </p>
                  {publishStatus?.last_publish?.result === "failed" && (
                    <p className="mt-1 font-semibold text-rose-700 dark:text-rose-300">
                      Last publish failed{publishStatus.last_publish.error ? `: ${publishStatus.last_publish.error}` : "."}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={publish}
                  disabled={publishing}
                  className="products-action shrink-0"
                  style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
                >
                  <ArrowUpTrayIcon className="w-4 h-4" />
                  <span>{publishing ? "Publishing…" : "Publish catalogue now"}</span>
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <ToggleField
                  label="Show Not Available items"
                  hint="List out-of-stock items as Not Available instead of hiding them."
                  checked={form.include_not_available}
                  onChange={(v) => set("include_not_available", v)}
                />
                <ToggleField
                  label="Hide items with no price"
                  hint="Items with no retail price set are kept out of the catalogue."
                  checked={form.hide_no_price}
                  onChange={(v) => set("hide_no_price", v)}
                />
                <NumberField
                  label="Safety buffer (units)"
                  hint="An item shows Available only when stock is above this many units, so the last few strips stay for walk-in customers."
                  value={form.safety_buffer} min="0" max="10000"
                  onChange={(v) => set("safety_buffer", v)}
                />
                <NumberField
                  label="Pause ordering if catalogue is stale (hours)"
                  hint="0 = never pause. If publishing stops for this long, ordering pauses rather than selling from old prices."
                  value={form.stale_pause_hours} min="0" max="720"
                  onChange={(v) => set("stale_pause_hours", v)}
                />
              </div>

              <div className="settings-note">
                <ShieldCheckIcon aria-hidden="true" />
                <div>
                  <span className="settings-note-title">Only narcotics require a prescription</span>
                  Every medicine is listed and orderable. Prescription (Rx) and
                  controlled medicines need no prescription photo and can be
                  delivered. A narcotic ordered without a prescription is held
                  on the Online Orders desk — it cannot be accepted, packed or
                  invoiced until a prescription is recorded, and is never
                  dispensed without one. This is a fixed rule, not a setting.
                </div>
              </div>
            </Section>

            {/* Firebase relay / Android connect info */}
            <Section
              title="Customer app connection (Firebase relay)"
              note="The Android customer app connects through the same Firebase project as the Order Booker (configured on the Bookers page), using separate customer collections. Publish the catalogue above and orders placed in the app land on the Online Orders desk; status changes are sent back to the customer automatically."
            >
              <div className="rounded-2xl border border-gray-200 dark:border-slate-700 p-4 text-sm text-gray-700 dark:text-slate-300 space-y-1.5">
                <p>
                  <span className="font-bold text-gray-900 dark:text-slate-100">Relay:</span>{" "}
                  {connectInfo
                    ? connectInfo.relay_mode === "firebase"
                      ? `Firebase${connectInfo.project_id ? ` (project ${connectInfo.project_id})` : ""} — order watcher ${connectInfo.watcher_running ? "running" : "not running"}`
                      : "Local file relay — configure Firebase on the Bookers page to connect the Android app"
                    : "Loading…"}
                </p>
                {connectInfo?.relay_mode === "firebase" && (
                  <p>
                    <span className="font-bold text-gray-900 dark:text-slate-100">Firebase login:</span>{" "}
                    {connectInfo.watcher_health?.firebase_state === "auth_failed"
                      ? "REJECTED — reconnecting automatically; if it stays, check the PC clock, then Bookers page → Test connection / save a new service-account key"
                      : connectInfo.watcher_health?.firebase_state === "healthy"
                        ? `healthy — last successful contact ${connectInfo.watcher_health.last_successful_contact_at ? new Date(connectInfo.watcher_health.last_successful_contact_at).toLocaleString() : "just now"}`
                        : "checking automatically…"}
                    {" · "}
                    <span className="font-bold text-gray-900 dark:text-slate-100">OTP watcher:</span>{" "}
                    {connectInfo.otp_watcher_running ? "running" : "not running"}
                    {connectInfo.otp_watcher_health?.last_sent_at
                      ? ` — last code sent ${new Date(connectInfo.otp_watcher_health.last_sent_at).toLocaleString()}` : ""}
                    {connectInfo.watcher_health?.last_auto_publish_at
                      ? ` · catalogue auto-republished ${new Date(connectInfo.watcher_health.last_auto_publish_at).toLocaleString()}` : ""}
                  </p>
                )}
                {connectInfo?.otp_watcher_health?.last_error && (
                  <p className="font-semibold text-rose-700 dark:text-rose-300">
                    OTP error: {connectInfo.otp_watcher_health.last_error}
                  </p>
                )}
                {connectInfo?.watcher_health && (
                  <p>
                    <span className="font-bold text-gray-900 dark:text-slate-100">Order import:</span>{" "}
                    {connectInfo.watcher_health.last_import_at
                      ? `last order ${connectInfo.watcher_health.last_import_reference || ""} imported ${new Date(connectInfo.watcher_health.last_import_at).toLocaleString()}`
                      : "no app order imported yet on this computer"}
                    {connectInfo.watcher_health.held_count > 0
                      ? ` — ${connectInfo.watcher_health.held_count} order(s) waiting (${Object.values(connectInfo.watcher_health.held_reasons || {}).join(", ")})`
                      : ""}
                  </p>
                )}
                {connectInfo?.watcher_health?.last_error && (
                  <p className="font-semibold text-rose-700 dark:text-rose-300">
                    Last relay error: {connectInfo.watcher_health.last_error}
                    {connectInfo.watcher_health.last_error_at
                      ? ` (${new Date(connectInfo.watcher_health.last_error_at).toLocaleString()})` : ""}
                  </p>
                )}
                {connectInfo?.relay_mode === "firebase" && !connectInfo.watcher_running && (
                  <p className="font-semibold text-rose-700 dark:text-rose-300">
                    Firebase is configured but the order watcher is DOWN —
                    app orders will not reach the Online Orders desk.
                    Press Restart watcher below; if it stays down, check
                    the Firebase setup on the Bookers page.
                  </p>
                )}
                {connectInfo?.relay_mode === "firebase" && !connectInfo.web_config && (
                  <p className="font-semibold text-rose-700 dark:text-rose-300">
                    Firebase web config is missing — save it on the Bookers page so the Android app can connect.
                  </p>
                )}
                {connectInfo && (
                  <p>
                    <span className="font-bold text-gray-900 dark:text-slate-100">Collections:</span>{" "}
                    {Object.values(connectInfo.collections || {}).join(", ")}
                  </p>
                )}
                <p>
                  One-time Firebase console setup: enable Anonymous sign-in
                  (Authentication), and merge the customer rules from{" "}
                  <code>server/firestore.rules</code> into Firestore Rules —
                  merge with the Booker rules, do not replace them.
                </p>
                <div className="flex flex-wrap gap-2 pt-1">
                  <button
                    type="button"
                    className="products-action shrink-0"
                    disabled={watcherBusy}
                    onClick={restartWatcher}
                  >
                    {watcherBusy ? "Restarting watcher…" : "Restart watcher"}
                  </button>
                {connectInfo?.web_config && (
                  <button
                    type="button"
                    className="products-action shrink-0"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(
                          JSON.stringify(connectInfo, null, 2),
                        );
                        toast.success("Connect info copied for the Android app.");
                      } catch {
                        toast.error("Could not copy connect info.");
                      }
                    }}
                  >
                    Copy connect info (JSON)
                  </button>
                )}
                </div>
              </div>
            </Section>

            {/* Shop PC live 24/7 (Malik 2026-12-19, no Oracle) */}
            <Section
              title="Shop PC on 24/7"
              note="This computer is the always-on watcher: it sends WhatsApp OTP codes, imports app orders and alerts you. Keep the PC on — with the watcher service below installed, Karobar itself can close and everything keeps working."
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <ToggleField
                  label="Keep shop PC on 24/7"
                  hint="On (recommended): Karobar auto-starts when Windows logs in and prevents sleep while ordering is on. Off: no auto-start, PC may sleep and OTP/orders pause."
                  checked={form.keep_shop_pc_on_24_7}
                  onChange={(v) => set("keep_shop_pc_on_24_7", v)}
                />
                <ToggleField
                  label="WhatsApp alert on new order"
                  hint="Every new app order sends a WhatsApp alert from the shop number. If WhatsApp is down it retries automatically — the order is never lost."
                  checked={form.order_alert_whatsapp_enabled}
                  onChange={(v) => set("order_alert_whatsapp_enabled", v)}
                />
                <TextField
                  label="Alert WhatsApp number"
                  placeholder="Blank = shop WhatsApp (self-chat on your iPhone)"
                  hint={form.order_alert_whatsapp_phone
                    ? `Alerts go to ${form.order_alert_whatsapp_phone}`
                    : "Blank = alerts appear in the shop WhatsApp self-chat on your iPhone. Or enter your personal number."}
                  value={form.order_alert_whatsapp_phone}
                  onChange={(v) => set("order_alert_whatsapp_phone", v)}
                />
              </div>
              <div className="rounded-2xl border border-gray-200 dark:border-slate-700 p-4 text-sm text-gray-700 dark:text-slate-300 space-y-1.5">
                <p>
                  <span className="font-bold text-gray-900 dark:text-slate-100">WhatsApp:</span>{" "}
                  {connectInfo?.whatsapp_status
                    ? connectInfo.whatsapp_status.connected
                      ? "connected — OTP and order alerts can send"
                      : connectInfo.whatsapp_status.running
                        ? "running but NOT connected — check WhatsApp page / re-link"
                        : "NOT running — OTP and order alerts are paused until it reconnects"
                    : "Loading…"}
                  {connectInfo?.watcher_health?.order_alert?.last_alert_at
                    ? ` · last order alert ${connectInfo.watcher_health.order_alert.last_alert_reference || ""} ${new Date(connectInfo.watcher_health.order_alert.last_alert_at).toLocaleString()}`
                    : ""}
                </p>
                {connectInfo?.watcher_health?.order_alert?.last_alert_error && (
                  <p className="font-semibold text-rose-700 dark:text-rose-300" role="alert">
                    {connectInfo.watcher_health.order_alert.last_alert_error} Retrying automatically.
                  </p>
                )}
                <p className="font-bold text-gray-900 dark:text-slate-100 pt-1">
                  Windows checklist (one time, on the shop PC):
                </p>
                <ul className="list-disc pl-5 space-y-0.5">
                  <li>Settings → System → Power: Screen and sleep → <b>Sleep: Never</b> (plugged in). Screen may turn off.</li>
                  <li>Sign-in options: auto-login your Windows user after restart (netplwiz), so Karobar auto-start can run.</li>
                  <li>Windows Update → Active hours: set shop hours; updates restart at night and Karobar comes back itself.</li>
                  <li>Keep PC on UPS; BIOS/UEFI: “Restore on AC power loss / Power on after power fail” = <b>Power On</b>.</li>
                  <li>With the watcher service running, Karobar can close — the PC must stay on. Without it (fallback mode), leave Karobar open (minimise is fine). Do not log out of Windows either way.</li>
                </ul>
              </div>
              <WatcherServicePanel
                attached={Boolean(connectInfo?.watcher_service?.attached)}
              />
            </Section>

            {/* Fulfilment & money */}
            <Section title="Fulfilment & money">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <ToggleField
                  label="Pickup from shop"
                  hint="Customer collects and pays at the counter."
                  checked={form.pickup_enabled}
                  onChange={(v) => set("pickup_enabled", v)}
                />
                <ToggleField
                  label="Home delivery"
                  hint="Customer pays cash on delivery (COD)."
                  checked={form.delivery_enabled}
                  onChange={(v) => set("delivery_enabled", v)}
                />
                <TextField
                  label="Shop opens" type="time" value={form.shop_open_time}
                  onChange={(v) => set("shop_open_time", v)}
                />
                <TextField
                  label="Shop closes" type="time" value={form.shop_close_time}
                  onChange={(v) => set("shop_close_time", v)}
                />
                <ToggleField
                  label="Accept orders 24/7"
                  hint="On: orders can be placed any time and are confirmed when the shop opens. Off: outside shop hours customers are told the shop is closed and ordering is paused until opening."
                  checked={form.accept_orders_24_7}
                  onChange={(v) => set("accept_orders_24_7", v)}
                />
              </div>
              <p className="text-sm text-gray-700 dark:text-slate-300">
                Delivery fee, minimum order and free-delivery amount are
                edited on the{" "}
                <Link to="/online-orders" className="font-bold underline text-emerald-800 dark:text-emerald-300">
                  Online Orders page
                </Link>
                {" "}(App Content tab → Delivery charges) — save there,
                then publish, so the app shows the new charges.
              </p>
              <div>
                <label className={labelClass} htmlFor="customer-app-delivery-areas">
                  Delivery areas note
                </label>
                <textarea
                  id="customer-app-delivery-areas" rows={2}
                  value={form.delivery_areas_note}
                  onChange={(e) => set("delivery_areas_note", e.target.value)}
                  placeholder="e.g. Delivery within 5 km of the shop — Johar Town, Wapda Town and nearby areas."
                  className="w-full border rounded-lg px-2.5 py-2 text-sm font-medium bg-white dark:bg-slate-800 border-gray-400 dark:border-slate-500 text-gray-900 dark:text-slate-100"
                />
                <p className={hintClass}>Shown to customers before they order, so out-of-area orders are rare.</p>
              </div>
            </Section>

            {/* Branding */}
            <Section
              title="Shop profile shown to customers"
              note="Leave a field blank to use your Business Profile value — the line under each field shows exactly what customers will see."
            >
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <TextField
                  label="Display name" value={form.display_name}
                  placeholder={effective.name || "City Pharmacy"}
                  hint={fallbackHint(form.display_name, effective.name, "name")}
                  onChange={(v) => set("display_name", v)}
                />
                <TextField
                  label="Tagline" value={form.tagline}
                  placeholder="e.g. Your neighbourhood pharmacy"
                  hint={form.tagline ? `Customers see: ${form.tagline}` : "Optional — blank shows no tagline."}
                  onChange={(v) => set("tagline", v)}
                />
                <TextField
                  label="Phone" value={form.display_phone}
                  placeholder={effective.phone || ""}
                  hint={fallbackHint(form.display_phone, effective.phone, "phone")}
                  onChange={(v) => set("display_phone", v)}
                />
                <TextField
                  label="WhatsApp number" value={form.display_whatsapp}
                  placeholder={effective.whatsapp_phone || ""}
                  hint={fallbackHint(form.display_whatsapp, effective.whatsapp_phone, "phone")}
                  onChange={(v) => set("display_whatsapp", v)}
                />
                <div className="sm:col-span-2">
                  <TextField
                    label="Address" value={form.display_address}
                    placeholder={effective.address || ""}
                    hint={fallbackHint(form.display_address, effective.address, "address")}
                    onChange={(v) => set("display_address", v)}
                  />
                </div>
                <ToggleField
                  label="Show licence number"
                  hint={effective.license_number
                    ? `Customers see licence ${effective.license_number} (from Business Profile).`
                    : "No licence number is set in Business Profile, so nothing is shown either way."}
                  checked={form.show_license_number}
                  onChange={(v) => set("show_license_number", v)}
                />
              </div>
            </Section>

            {/* Deals / Coupons / App Content moved to Online Orders */}
            <div className="settings-note">
              <DevicePhoneMobileIcon aria-hidden="true" />
              <div>
                <span className="settings-note-title">Deals, coupons &amp; app content moved</span>
                Deals, coupons, app home content and delivery charges now live on the{" "}
                <Link to="/online-orders" className="font-bold underline">
                  Online Orders page
                </Link>
                {" "}(Deals, Coupons and App Content tabs; delivery charges are in App Content) — this tab keeps
                the true settings only.
              </div>
            </div>

            {/* Anti-abuse */}
            <Section title="Anti-abuse">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                <NumberField
                  label="Max orders per phone per day"
                  hint="Stops one number flooding the desk with fake COD orders."
                  value={form.per_phone_daily_cap} min="1" max="1000"
                  onChange={(v) => set("per_phone_daily_cap", v)}
                />
                <NumberField
                  label="Confirm-call threshold (Rs.)"
                  hint="Orders at or above this total are flagged “confirm call required” on the desk."
                  value={form.high_value_confirm_threshold} min="0" step="1"
                  onChange={(v) => set("high_value_confirm_threshold", v)}
                />
                <NumberField
                  label="Keep prescription photos (days)"
                  value={form.prescription_retention_days} min="1" max="3650"
                  onChange={(v) => set("prescription_retention_days", v)}
                />
              </div>
              <div>
                <span className="settings-note-title">Blocked phone numbers</span>
                <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
                  Blocked numbers cannot place customer app orders. When a
                  customer refuses a COD delivery, the desk can also block
                  that number from the order (Refuse COD).
                </p>
                {blocklistError && (
                  <p className="mt-2 text-sm font-semibold text-rose-700 dark:text-rose-300" role="alert">
                    {blocklistError}
                  </p>
                )}
                {blocklist.length === 0 ? (
                  <p className="mt-2 text-sm text-gray-600 dark:text-slate-400">
                    No phone numbers are blocked.
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-gray-200 dark:divide-slate-700 rounded-lg border border-gray-200 dark:border-slate-700">
                    {blocklist.map((entry) => (
                      <li key={entry.id} className="flex items-center gap-3 px-3 py-2">
                        <ShieldCheckIcon className="h-5 w-5 shrink-0 text-gray-600 dark:text-slate-400" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
                            {entry.phone}
                          </span>
                          {entry.reason && (
                            <span className="text-sm text-gray-600 dark:text-slate-400">
                              {" "}— {entry.reason}
                            </span>
                          )}
                          <span className="block text-[13px] text-gray-600 dark:text-slate-400">
                            Blocked {formatDateTime(entry.created_at)}
                            {entry.created_by_name ? ` by ${entry.created_by_name}` : ""}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => removeBlockedPhone(entry)}
                          disabled={blockBusy}
                          className="shrink-0 rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm font-semibold text-gray-800 dark:text-slate-200 disabled:opacity-50"
                        >
                          Unblock
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  <TextField
                    label="Block a phone number"
                    placeholder="0300 1234567"
                    value={blockPhone}
                    onChange={setBlockPhone}
                  />
                  <TextField
                    label="Reason (optional)"
                    placeholder="Refused COD delivery"
                    value={blockReason}
                    onChange={setBlockReason}
                  />
                  <div className="flex items-end">
                    <button
                      type="button"
                      onClick={addBlockedPhone}
                      disabled={blockBusy || !blockPhone.trim()}
                      className="products-action"
                      style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
                    >
                      <span>{blockBusy ? "Working…" : "Block number"}</span>
                    </button>
                  </div>
                </div>
              </div>
            </Section>

            {saveErrors.length > 0 && (
              <div className="rounded-2xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 p-4" role="alert">
                <p className="text-sm font-bold text-rose-800 dark:text-rose-200">
                  These settings could not be saved:
                </p>
                <ul className="mt-1 list-disc pl-5 text-sm text-rose-800 dark:text-rose-200">
                  {saveErrors.map((m, i) => <li key={i}>{m}</li>)}
                </ul>
              </div>
            )}

            <div className="settings-actions settings-actions-between">
              <span className="settings-hint">
                This tab saves separately from the main Settings save.
              </span>
              <button
                type="button" onClick={save} disabled={saving}
                className="products-action"
                style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
              >
                <span>{saving ? "Saving…" : "Save Customer App settings"}</span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
