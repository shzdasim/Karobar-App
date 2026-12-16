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
  ArrowUpTrayIcon,
} from "@heroicons/react/24/solid";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";
import {
  parseCustomerAppSettings, buildCustomerAppSettingsPayload,
  apiErrorMessages, CUSTOMER_APP_GREEN, CUSTOMER_APP_GOLD,
} from "@/utils/customerApp.js";

const inputClass =
  "w-full h-10 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100 disabled:opacity-50";
const labelClass = "block text-sm font-bold text-gray-800 dark:text-slate-200 mb-1";
const hintClass = "mt-1 text-[13px] leading-snug text-gray-600 dark:text-slate-400";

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
  const [categories, setCategories] = useState([]);
  const [categoriesError, setCategoriesError] = useState(false);
  const [blocklist, setBlocklist] = useState([]);
  const [blocklistError, setBlocklistError] = useState(null);
  const [blockPhone, setBlockPhone] = useState("");
  const [blockReason, setBlockReason] = useState("");
  const [blockBusy, setBlockBusy] = useState(false);

  const set = (name, value) => setForm((s) => ({ ...s, [name]: value }));

  const loadPublishStatus = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/customer-app/publish-status");
      setPublishStatus(data || null);
    } catch {
      setPublishStatus(null);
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
  }, [loadPublishStatus]);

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

  useEffect(() => {
    let cancelled = false;
    axios.get("/api/categories")
      .then(({ data }) => {
        if (cancelled) return;
        const list = Array.isArray(data) ? data : data?.data || [];
        setCategories(list.filter((c) => c && c.id !== undefined));
      })
      .catch(() => { if (!cancelled) setCategoriesError(true); });
    return () => { cancelled = true; };
  }, []);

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

  const toggleCategory = (id) => {
    const next = form.excluded_category_ids.includes(id)
      ? form.excluded_category_ids.filter((v) => v !== id)
      : [...form.excluded_category_ids, id];
    set("excluded_category_ids", next);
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
                    Off by default. While off, customers cannot place orders and
                    no Online Orders desk, badge or alerts appear in Karobar.
                    Turning it off again is the kill switch — new orders stop
                    immediately; orders already received stay on the desk to finish.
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
              note="What customers can see and order. Stock quantities are never shown — only Available / Not Available."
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
                  label="List prescription (Rx) medicines"
                  hint="Rx items need a prescription photo with the order."
                  checked={form.rx_listed}
                  onChange={(v) => set("rx_listed", v)}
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

              <div>
                <span className={labelClass}>Excluded categories (never listed)</span>
                {categoriesError ? (
                  <p className={hintClass}>
                    Categories could not be loaded — excluded category ids are kept
                    as saved{form.excluded_category_ids.length ? ` (${form.excluded_category_ids.join(", ")})` : ""}.
                  </p>
                ) : categories.length === 0 ? (
                  <p className={hintClass}>No categories found.</p>
                ) : (
                  <div className="flex flex-wrap gap-1.5">
                    {categories.map((c) => {
                      const id = Number(c.id);
                      const active = form.excluded_category_ids.includes(id);
                      return (
                        <button
                          key={c.id} type="button" aria-pressed={active}
                          onClick={() => toggleCategory(id)}
                          className={`px-3 py-1.5 rounded-full text-sm font-semibold border transition-colors ${
                            active
                              ? "bg-red-600 border-red-600 text-white"
                              : "bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-200 hover:border-red-400"
                          }`}
                          title={active ? "Excluded — click to include" : "Click to exclude"}
                        >
                          {c.name || `Category #${c.id}`}
                        </button>
                      );
                    })}
                  </div>
                )}
                <p className={hintClass}>Selected categories are kept out of the customer catalogue (red = excluded).</p>
              </div>

              <div className="settings-note">
                <ShieldCheckIcon aria-hidden="true" />
                <div>
                  <span className="settings-note-title">Controlled medicines are never listed</span>
                  This is a fixed safety rule, not a setting — there is no switch
                  that puts controlled/narcotic medicines in the customer catalogue.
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
                <ToggleField
                  label="Strict Rx pickup only"
                  hint="Strict prescription medicines must be collected in person with the original prescription — never delivered."
                  checked={form.strict_rx_pickup_only}
                  onChange={(v) => set("strict_rx_pickup_only", v)}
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
