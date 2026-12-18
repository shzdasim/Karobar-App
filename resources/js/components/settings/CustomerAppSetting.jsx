// Settings → Customer App tab (Phase 1 Slice D). Self-contained like
// ImageFinderSetting: loads/saves via /api/customer-app/settings and
// publishes via /api/customer-app/publish, with its own Save button —
// the main Settings save never touches these fields (no duplicate home).
// Gated by customer_app.settings (Setting.jsx hides the tab without it;
// the API enforces it too). Ordering defaults OFF: a shop that never
// enables it sees only this tab — no desk page, badge or alerts.
//
// Blocklist (Slice E): the Anti-abuse section lists/adds/removes blocked
// phones via /api/customer-app/blocklist (same customer_app.settings
// gate); refuse-cod on an order can also add a phone to the same list.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link } from "react-router-dom";
import {
  DevicePhoneMobileIcon, ShieldCheckIcon, ExclamationTriangleIcon,
  ArrowUpTrayIcon, PlusIcon, TrashIcon, ArrowUpIcon, ArrowDownIcon,
} from "@heroicons/react/24/solid";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";
import {
  parseCustomerAppSettings, buildCustomerAppSettingsPayload,
  apiErrorMessages, CUSTOMER_APP_GREEN, CUSTOMER_APP_GOLD,
  CUSTOMER_APP_MAX_BANNERS, CUSTOMER_APP_MAX_CATEGORY_ORDER,
  emptyMerchandisingBanner, moveListItem,
} from "@/utils/customerApp.js";

const inputClass =
  "w-full h-10 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100 disabled:opacity-50";
const labelClass = "block text-sm font-bold text-gray-800 dark:text-slate-200 mb-1";
const hintClass = "mt-1 text-[13px] leading-snug text-gray-600 dark:text-slate-400";
const smallButtonClass =
  "inline-flex items-center gap-1.5 rounded-lg border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm font-semibold text-gray-800 dark:text-slate-200 disabled:opacity-40";

function ToggleField({ label, hint, checked, onChange, disabled }) {
  return (
    <div>
      <span className={labelClass}>{label}</span>
      <div className="flex items-center gap-2.5 h-10">
        <ClinicalToggle checked={checked} disabled={disabled} label={label} onChange={onChange} />
        <span className="text-sm font-semibold text-gray-800 dark:text-slate-200">
          {checked ? "On" : "Off"}
        </span>
      </div>
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

function NumberField({ label, hint, value, onChange, disabled, min, max, step = "1" }) {
  const id = `customer-app-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  return (
    <div>
      <label className={labelClass} htmlFor={id}>{label}</label>
      <input
        id={id} type="number" inputMode="decimal" value={value ?? ""}
        min={min} max={max} step={step} disabled={disabled}
        onChange={(e) => onChange(e.target.value)} className={inputClass}
      />
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

function TextField({ label, hint, value, onChange, disabled, placeholder, type = "text" }) {
  const id = `customer-app-${label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
  return (
    <div>
      <label className={labelClass} htmlFor={id}>{label}</label>
      <input
        id={id} type={type} value={value ?? ""} disabled={disabled}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)} className={inputClass}
      />
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

function Section({ title, note, children }) {
  return (
    <section className="space-y-4">
      <div>
        <h3 className="text-base font-bold text-gray-900 dark:text-slate-100">{title}</h3>
        {note && <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">{note}</p>}
      </div>
      {children}
    </section>
  );
}

function formatDateTime(v) {
  if (!v) return "Never";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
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
  const [categoryNames, setCategoryNames] = useState([]);
  const [newCategoryOrderName, setNewCategoryOrderName] = useState("");

  const set = (name, value) => setForm((s) => ({ ...s, [name]: value }));

  // Merchandising (app home screen): banners / promise / category order.
  const merchandising = form.merchandising
    || { banners: [], promise_text: "", category_order: [] };
  const setMerchandising = (patch) => setForm((s) => ({
    ...s,
    merchandising: { ...(s.merchandising || merchandising), ...patch },
  }));
  const updateBanner = (index, patch) => setMerchandising({
    banners: merchandising.banners.map(
      (b, i) => (i === index ? { ...b, ...patch } : b)),
  });
  const addCategoryToOrder = () => {
    const name = newCategoryOrderName.trim();
    if (!name) return;
    if (merchandising.category_order
      .some((c) => c.toLowerCase() === name.toLowerCase())) {
      toast.error(`"${name}" is already in the category order.`);
      return;
    }
    if (merchandising.category_order.length >= CUSTOMER_APP_MAX_CATEGORY_ORDER) {
      toast.error(`Category order can list at most ${CUSTOMER_APP_MAX_CATEGORY_ORDER} categories.`);
      return;
    }
    setMerchandising({
      category_order: [...merchandising.category_order, name],
    });
    setNewCategoryOrderName("");
  };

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

  // Category names only feed the banner/category-order pickers
  // (datalist suggestions). Without category.view the fields stay
  // plain text inputs — merchandising still works.
  useEffect(() => {
    let cancelled = false;
    axios.get("/api/categories")
      .then(({ data }) => {
        if (cancelled) return;
        const list = Array.isArray(data) ? data : data?.data || [];
        setCategoryNames(list
          .map((c) => (typeof c?.name === "string" ? c.name.trim() : ""))
          .filter(Boolean));
      })
      .catch(() => { if (!cancelled) setCategoryNames([]); });
    return () => { cancelled = true; };
  }, []);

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
                  <Link to="/online-orders" className="font-bold underline" style={{ color: CUSTOMER_APP_GOLD }}>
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
                    <p className="mt-1 font-semibold text-rose-600 dark:text-rose-400">
                      Last publish failed{publishStatus.last_publish.error ? `: ${publishStatus.last_publish.error}` : "."}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={publish}
                  disabled={publishing}
                  className="products-action products-action-primary shrink-0"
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
                  <p className="font-semibold text-rose-600 dark:text-rose-400">
                    Last relay error: {connectInfo.watcher_health.last_error}
                    {connectInfo.watcher_health.last_error_at
                      ? ` (${new Date(connectInfo.watcher_health.last_error_at).toLocaleString()})` : ""}
                  </p>
                )}
                {connectInfo?.relay_mode === "firebase" && !connectInfo.watcher_running && (
                  <p className="font-semibold text-rose-600 dark:text-rose-400">
                    Firebase is configured but the order watcher is DOWN —
                    app orders will not reach the Online Orders desk.
                    Press Restart watcher below; if it stays down, check
                    the Firebase setup on the Bookers page.
                  </p>
                )}
                {connectInfo?.relay_mode === "firebase" && !connectInfo.web_config && (
                  <p className="font-semibold text-rose-600 dark:text-rose-400">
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
                <NumberField
                  label="Delivery fee (Rs.)"
                  value={form.delivery_fee} min="0" step="1"
                  onChange={(v) => set("delivery_fee", v)}
                />
                <NumberField
                  label="Free delivery above (Rs.)"
                  hint="0 = delivery is never free."
                  value={form.free_delivery_above} min="0" step="1"
                  onChange={(v) => set("free_delivery_above", v)}
                />
                <NumberField
                  label="Minimum order (Rs.)"
                  hint="Prescription-photo-only orders are exempt — the pharmacist builds those at the desk."
                  value={form.min_order} min="0" step="1"
                  onChange={(v) => set("min_order", v)}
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
              <div>
                <label className={labelClass} htmlFor="customer-app-delivery-areas">
                  Delivery areas note
                </label>
                <textarea
                  id="customer-app-delivery-areas" rows={2}
                  value={form.delivery_areas_note}
                  onChange={(e) => set("delivery_areas_note", e.target.value)}
                  placeholder="e.g. Delivery within 5 km of the shop — Johar Town, Wapda Town and nearby areas."
                  className="w-full border rounded-lg px-2.5 py-2 text-sm font-medium bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100"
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

            {/* App home screen merchandising */}
            <Section
              title="App home screen — banners & categories"
              note="What customers see first in the app: a short promise line, offer banners, and the order of category tiles. Everything is optional — leave it blank and the app shows none of it. Save here, then press “Publish catalogue now” above so the app picks it up."
            >
              <datalist id="customer-app-category-names">
                {categoryNames.map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className={labelClass} htmlFor="customer-app-promise-text">
                    Promise line (optional)
                  </label>
                  <input
                    id="customer-app-promise-text" type="text" maxLength={120}
                    value={merchandising.promise_text}
                    placeholder="e.g. Delivery in 60–90 minutes nearby"
                    onChange={(e) => setMerchandising({ promise_text: e.target.value })}
                    className={inputClass}
                  />
                  <p className={hintClass}>
                    One short, honest line shown on the app home screen.
                    Only promise what the shop really does — blank shows nothing.
                  </p>
                </div>
              </div>

              <div>
                <span className="settings-note-title">
                  Offer banners (up to {CUSTOMER_APP_MAX_BANNERS})
                </span>
                <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
                  Banners slide across the top of the app home screen and
                  fill the Deals tab, in the order below. A percent off is
                  only an advertisement — it does not change prices — so
                  only add one if that discount really applies at the counter.
                </p>
                {merchandising.banners.length === 0 ? (
                  <p className="mt-2 text-sm text-gray-600 dark:text-slate-400">
                    No banners yet — the app home screen shows no offers.
                  </p>
                ) : (
                  <div className="mt-3 space-y-3">
                    {merchandising.banners.map((banner, i) => (
                      <div
                        key={i}
                        className="rounded-2xl border border-gray-200 dark:border-slate-700 p-4 space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
                            Banner {i + 1}
                            {banner.title.trim() ? ` — ${banner.title.trim()}` : ""}
                            {banner.percent_off !== "" && banner.percent_off !== null
                              ? ` · ${banner.percent_off}% OFF` : ""}
                            {!banner.active ? " · hidden" : ""}
                          </span>
                          <div className="flex flex-wrap gap-2">
                            <button
                              type="button" className={smallButtonClass}
                              disabled={i === 0}
                              aria-label={`Move banner ${i + 1} up`}
                              onClick={() => setMerchandising({
                                banners: moveListItem(merchandising.banners, i, -1),
                              })}
                            >
                              <ArrowUpIcon className="w-4 h-4" aria-hidden="true" />
                              Up
                            </button>
                            <button
                              type="button" className={smallButtonClass}
                              disabled={i === merchandising.banners.length - 1}
                              aria-label={`Move banner ${i + 1} down`}
                              onClick={() => setMerchandising({
                                banners: moveListItem(merchandising.banners, i, 1),
                              })}
                            >
                              <ArrowDownIcon className="w-4 h-4" aria-hidden="true" />
                              Down
                            </button>
                            <button
                              type="button" className={smallButtonClass}
                              aria-label={`Remove banner ${i + 1}`}
                              onClick={() => setMerchandising({
                                banners: merchandising.banners
                                  .filter((_, j) => j !== i),
                              })}
                            >
                              <TrashIcon className="w-4 h-4" aria-hidden="true" />
                              Remove
                            </button>
                          </div>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                          <div>
                            <label className={labelClass} htmlFor={`customer-app-banner-${i}-title`}>
                              Title *
                            </label>
                            <input
                              id={`customer-app-banner-${i}-title`} type="text"
                              maxLength={60} value={banner.title}
                              placeholder="e.g. Vitamins Week"
                              onChange={(e) => updateBanner(i, { title: e.target.value })}
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass} htmlFor={`customer-app-banner-${i}-subtitle`}>
                              Subtitle (optional)
                            </label>
                            <input
                              id={`customer-app-banner-${i}-subtitle`} type="text"
                              maxLength={120} value={banner.subtitle}
                              placeholder="e.g. On selected multivitamins"
                              onChange={(e) => updateBanner(i, { subtitle: e.target.value })}
                              className={inputClass}
                            />
                          </div>
                          <div>
                            <label className={labelClass} htmlFor={`customer-app-banner-${i}-percent`}>
                              Percent off (optional)
                            </label>
                            <input
                              id={`customer-app-banner-${i}-percent`} type="number"
                              inputMode="decimal" min="0" max="90" step="1"
                              value={banner.percent_off ?? ""}
                              placeholder="Blank = no % shown"
                              onChange={(e) => updateBanner(i, { percent_off: e.target.value })}
                              className={inputClass}
                            />
                            <p className={hintClass}>0–90. Shown as “10% OFF” on the banner.</p>
                          </div>
                          <div>
                            <label className={labelClass} htmlFor={`customer-app-banner-${i}-category`}>
                              Tapping opens category (optional)
                            </label>
                            <input
                              id={`customer-app-banner-${i}-category`} type="text"
                              maxLength={80} value={banner.category}
                              list="customer-app-category-names"
                              placeholder="Blank = banner does not open a category"
                              onChange={(e) => updateBanner(i, { category: e.target.value })}
                              className={inputClass}
                            />
                            <p className={hintClass}>
                              Type the category name exactly as it appears in Products.
                            </p>
                          </div>
                        </div>
                        <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
                          <input
                            type="checkbox" checked={Boolean(banner.active)}
                            onChange={(e) => updateBanner(i, { active: e.target.checked })}
                            className="h-5 w-5 rounded"
                            style={{ accentColor: CUSTOMER_APP_GREEN }}
                          />
                          <span className="text-sm font-semibold text-gray-800 dark:text-slate-200">
                            Show this banner in the app
                          </span>
                        </label>
                      </div>
                    ))}
                  </div>
                )}
                <div className="mt-3">
                  <button
                    type="button"
                    className="products-action products-action-primary"
                    style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
                    disabled={merchandising.banners.length >= CUSTOMER_APP_MAX_BANNERS}
                    onClick={() => setMerchandising({
                      banners: [...merchandising.banners, emptyMerchandisingBanner()],
                    })}
                  >
                    <PlusIcon className="w-4 h-4" aria-hidden="true" />
                    <span>
                      {merchandising.banners.length >= CUSTOMER_APP_MAX_BANNERS
                        ? `Maximum ${CUSTOMER_APP_MAX_BANNERS} banners`
                        : "Add banner"}
                    </span>
                  </button>
                </div>
              </div>

              <div>
                <span className="settings-note-title">Category tile order</span>
                <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
                  Categories listed here appear first on the app home
                  screen, in this order; every other category follows
                  A–Z. Leave the list empty for plain A–Z order.
                </p>
                {merchandising.category_order.length === 0 ? (
                  <p className="mt-2 text-sm text-gray-600 dark:text-slate-400">
                    No order set — categories show A–Z.
                  </p>
                ) : (
                  <ol className="mt-2 divide-y divide-gray-200 dark:divide-slate-700 rounded-lg border border-gray-200 dark:border-slate-700">
                    {merchandising.category_order.map((name, i) => (
                      <li key={`${name}-${i}`} className="flex items-center gap-3 px-3 py-2">
                        <span className="text-sm font-bold text-gray-500 dark:text-slate-400 w-6">
                          {i + 1}.
                        </span>
                        <span className="min-w-0 flex-1 text-sm font-bold text-gray-900 dark:text-slate-100">
                          {name}
                        </span>
                        <button
                          type="button" className={smallButtonClass}
                          disabled={i === 0}
                          aria-label={`Move category ${name} up`}
                          onClick={() => setMerchandising({
                            category_order: moveListItem(
                              merchandising.category_order, i, -1),
                          })}
                        >
                          <ArrowUpIcon className="w-4 h-4" aria-hidden="true" />
                          Up
                        </button>
                        <button
                          type="button" className={smallButtonClass}
                          disabled={i === merchandising.category_order.length - 1}
                          aria-label={`Move category ${name} down`}
                          onClick={() => setMerchandising({
                            category_order: moveListItem(
                              merchandising.category_order, i, 1),
                          })}
                        >
                          <ArrowDownIcon className="w-4 h-4" aria-hidden="true" />
                          Down
                        </button>
                        <button
                          type="button" className={smallButtonClass}
                          aria-label={`Remove category ${name} from the order`}
                          onClick={() => setMerchandising({
                            category_order: merchandising.category_order
                              .filter((_, j) => j !== i),
                          })}
                        >
                          <TrashIcon className="w-4 h-4" aria-hidden="true" />
                          Remove
                        </button>
                      </li>
                    ))}
                  </ol>
                )}
                <div className="mt-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  <div>
                    <label className={labelClass} htmlFor="customer-app-category-order-add">
                      Add a category to the front order
                    </label>
                    <input
                      id="customer-app-category-order-add" type="text" maxLength={80}
                      value={newCategoryOrderName}
                      list="customer-app-category-names"
                      placeholder="Start typing a category name"
                      onChange={(e) => setNewCategoryOrderName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addCategoryToOrder();
                        }
                      }}
                      className={inputClass}
                    />
                  </div>
                  <div className="flex items-end gap-2">
                    <button
                      type="button"
                      className="products-action products-action-primary"
                      style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
                      disabled={!newCategoryOrderName.trim()}
                      onClick={addCategoryToOrder}
                    >
                      <PlusIcon className="w-4 h-4" aria-hidden="true" />
                      <span>Add to order</span>
                    </button>
                    {merchandising.category_order.length > 0 && (
                      <button
                        type="button" className={smallButtonClass}
                        onClick={() => setMerchandising({ category_order: [] })}
                      >
                        Clear order (A–Z)
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </Section>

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
                        <ShieldCheckIcon className="h-5 w-5 shrink-0 text-gray-500 dark:text-slate-400" aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
                            {entry.phone}
                          </span>
                          {entry.reason && (
                            <span className="text-sm text-gray-600 dark:text-slate-400">
                              {" "}— {entry.reason}
                            </span>
                          )}
                          <span className="block text-[13px] text-gray-500 dark:text-slate-400">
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
                      className="products-action products-action-primary"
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
                className="products-action products-action-primary"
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
