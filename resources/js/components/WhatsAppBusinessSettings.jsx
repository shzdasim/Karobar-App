// WhatsApp Business settings (2026-12-18, Malik: only WhatsApp
// Business is connected, not personal WhatsApp). Rendered at the TOP
// of the WhatsApp Settings tab: account-type banner, business profile,
// catalog, and business tools (quick replies, labels).
//
// Every control calls a real action through POST /api/whatsapp/action
// (waAction). Greeting/away auto-replies are deliberately NOT offered:
// Karobar never auto-replies, so those stay in the WhatsApp Business
// app — an honest note, never a fake toggle.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  ConfirmModal, fileToBase64, waAction, waErrorMessage, waInputCls, waLabelCls,
} from "./WhatsAppActionMenus.jsx";
import { WaGroupedRow, WaIcon } from "./WhatsAppIos.jsx";
import { isWhatsAppLive } from "@/utils/whatsappLive.js";

const DAYS = [
  ["monday", "Monday"], ["tuesday", "Tuesday"], ["wednesday", "Wednesday"],
  ["thursday", "Thursday"], ["friday", "Friday"], ["saturday", "Saturday"],
  ["sunday", "Sunday"],
];
const LABEL_COLORS = [
  ["#25D366", "Green"], ["#FF9500", "Orange"], ["#FF3B30", "Red"],
  ["#007AFF", "Blue"], ["#AF52DE", "Purple"], ["#FFCC00", "Yellow"],
  ["#00C7BE", "Teal"], ["#8E8E93", "Grey"],
];
const QR_KEY = "karobar_whatsapp_quick_replies";
const LABEL_KEY = "karobar_whatsapp_labels";

const unwrap = (res) => res?.data ?? res ?? {};
const asArray = (v) => (Array.isArray(v) ? v : v ? [v] : []);
function readLocal(key) {
  try { const v = JSON.parse(localStorage.getItem(key) || "[]"); return Array.isArray(v) ? v : []; }
  catch { return []; }
}
function writeLocal(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* device-only list */ }
}

// Business hours arrive in a few shapes depending on the agent build:
// {timezone, days:[{day,mode,open_time,close_time}]} or
// {timezone, config:{monday:{mode,open_time,close_time}}}. Normalise
// both into one row per weekday; saving always sends the spec shape
// {timezone, days:[...]}.
function minutesToTime(v) {
  if (typeof v === "string" && /^\d{1,2}:\d{2}/.test(v)) return v.slice(0, 5).padStart(5, "0");
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return "";
  return `${String(Math.floor(n / 60) % 24).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;
}
function normaliseHours(hours) {
  const rows = {};
  for (const [key] of DAYS) rows[key] = { day: key, mode: "closed", open_time: "09:00", close_time: "21:00" };
  const apply = (dayKey, cfg) => {
    const key = String(dayKey || "").toLowerCase().slice(0, 3);
    const match = DAYS.find(([k]) => k.startsWith(key));
    if (!match || !cfg) return;
    const rawMode = String(cfg.mode || cfg.status || (cfg.open ? "open" : "closed")).toLowerCase();
    rows[match[0]] = {
      day: match[0],
      mode: rawMode.includes("24") ? "open_24h" : rawMode === "closed" ? "closed" : "open",
      open_time: minutesToTime(cfg.open_time ?? cfg.open ?? cfg.from) || "09:00",
      close_time: minutesToTime(cfg.close_time ?? cfg.close ?? cfg.to) || "21:00",
    };
  };
  if (hours && typeof hours === "object") {
    for (const d of asArray(hours.days)) apply(d.day || d.day_of_week || d.name, d);
    if (Array.isArray(hours.config)) {
      for (const cfg of hours.config) apply(cfg.day || cfg.day_of_week || cfg.name, cfg);
    } else if (hours.config && typeof hours.config === "object") {
      for (const [day, cfg] of Object.entries(hours.config)) apply(day, cfg);
    }
  }
  return { timezone: hours?.timezone || "Asia/Karachi", days: DAYS.map(([k]) => rows[k]) };
}

function normaliseProfile(raw) {
  const p = unwrap(raw);
  const cover = p.cover_photo || p.coverPhoto || asArray(p.cover_photos)[0] || null;
  const category = p.category || p.categories?.[0]?.name || p.categories?.[0] || "";
  return {
    name: p.name || p.business_name || "",
    category: typeof category === "string" ? category : category?.name || "",
    description: p.description || "",
    address: p.address || "",
    email: p.email || "",
    websites: asArray(p.websites || p.website).filter(Boolean),
    hours: normaliseHours(p.hours || p.business_hours),
    coverId: cover?.id ?? p.cover_photo_id ?? null,
    coverUrl: typeof cover === "string" ? cover : cover?.url || cover?.image_url || "",
  };
}

function normaliseProduct(raw) {
  const price = raw?.price;
  return {
    id: raw?.id ?? raw?.product_id ?? raw?.retailer_id ?? "",
    name: raw?.name || "",
    price: typeof price === "object" ? price?.amount ?? "" : price ?? raw?.price_amount ?? "",
    currency: (typeof price === "object" ? price?.currency : raw?.currency) || "PKR",
    description: raw?.description || "",
    url: raw?.url || "",
    imageUrl: raw?.image_url || raw?.image?.url || asArray(raw?.images)[0]?.url || "",
  };
}

// `section` lets the Tools tab embed one real section at a time
// ("catalog" | "profile" | "quick-replies" | "labels" | "greeting")
// in a sheet; the default "all" is the full Settings-tab rendering,
// unchanged.
export default function WhatsAppBusinessSettings({ canUpdate, section: onlySection = "all" }) {
  const show = (key) => onlySection === "all" || onlySection === key;
  const [status, setStatus] = useState(null); // GET /api/whatsapp/status
  const [profile, setProfile] = useState(null);
  const [profileError, setProfileError] = useState("");
  const [catalog, setCatalog] = useState(null); // {products, collections}
  const [catalogError, setCatalogError] = useState("");
  const [busy, setBusy] = useState("");
  const [productForm, setProductForm] = useState(null); // null = closed
  const [deleteProduct, setDeleteProduct] = useState(null);
  const [quickReplies, setQuickReplies] = useState(() => readLocal(QR_KEY));
  const [qrForm, setQrForm] = useState({ shortcut: "", message: "" });
  const [labels, setLabels] = useState(() => readLocal(LABEL_KEY));
  const [labelForm, setLabelForm] = useState({ name: "", color: LABEL_COLORS[0][0] });
  const [labelChat, setLabelChat] = useState({ phone: "", label_id: "" });

  const load = useCallback(async () => {
    setProfileError(""); setCatalogError("");
    const [statusRes, profileRes, catalogRes] = await Promise.allSettled([
      axios.get("/api/whatsapp/status"),
      waAction("business-profile-get", {}),
      waAction("catalog-get", {}),
    ]);
    if (statusRes.status === "fulfilled") setStatus(statusRes.value.data || {});
    if (profileRes.status === "fulfilled") setProfile(normaliseProfile(profileRes.value));
    else setProfileError(waErrorMessage(profileRes.reason,
      "Could not load the business profile — is WhatsApp Business linked? Link it in the Linked device section below, then try again."));
    if (catalogRes.status === "fulfilled") {
      const c = unwrap(catalogRes.value);
      setCatalog({
        products: asArray(c.products || c.catalog || c.items || (Array.isArray(c) ? c : [])).map(normaliseProduct),
        collections: asArray(c.collections),
      });
    } else {
      setCatalogError(waErrorMessage(catalogRes.reason,
        "Could not load the catalog — is WhatsApp Business linked?"));
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const run = async (key, fn, success) => {
    setBusy(key);
    try { const out = await fn(); toast.success(success); return out; }
    catch (err) { toast.error(waErrorMessage(err, "WhatsApp Business action failed — is WhatsApp Business linked?")); return null; }
    finally { setBusy(""); }
  };

  // account_type may sit on the status root or on agent{}.
  const agent = status?.agent || {};
  const accountType = status?.account_type || agent.account_type || "unknown";
  // Single truth: linked/live = agent running AND connected
  // (persisted creds alone, agent.linked, is not live).
  const linked = status ? isWhatsAppLive(agent) : undefined;
  const accountName = profile?.name || agent.name || agent.push_name || status?.name || "";
  const accountNumber = agent.phone || agent.number || agent.me?.id?.split("@")[0]
    || status?.phone || status?.number || "";

  const section = (label, icon, tile, children) => (
    <section aria-label={label}>
      <h3 className="px-1 pb-1.5 flex items-center gap-2 text-[13px] font-normal uppercase tracking-wide text-[#8E8E93]">
        <span className="inline-flex h-[22px] w-[22px] items-center justify-center rounded-[6px] text-white" style={{ background: tile }}>
          <WaIcon name={icon} className="h-[14px] w-[14px]" />
        </span>{label}
      </h3>
      <div className="overflow-hidden rounded-[12px] bg-white dark:bg-[#1C1C1E] p-3.5 text-[#111B21] dark:text-[#E9EDEF]">
        {children}
      </div>
    </section>
  );
  const btnCls = "px-3 h-10 rounded-[10px] bg-[#25D366] text-white text-sm font-semibold disabled:opacity-50 cursor-pointer shrink-0";
  const ghostBtnCls = "px-3 h-10 rounded-[10px] bg-[#F2F2F7] dark:bg-[#2C2C2E] text-sm font-semibold text-[#008069] dark:text-[#25D366] disabled:opacity-50 cursor-pointer shrink-0";
  const errorRow = (message) => (
    <p className="text-sm text-rose-600 dark:text-rose-400">
      {message}{" "}
      <button type="button" onClick={load} className="font-semibold underline cursor-pointer">Try again</button>
    </p>
  );
  const setProfileField = (key, value) => setProfile((p) => ({ ...p, [key]: value }));

  const saveProfile = () => run("profile-save", async () => {
    if (profile.name.trim()) await waAction("profile-name", { name: profile.name.trim() });
    await waAction("business-profile-update", {
      address: profile.address.trim(),
      description: profile.description.trim(),
      email: profile.email.trim(),
      websites: profile.websites.map((w) => w.trim()).filter(Boolean),
      hours: {
        timezone: profile.hours.timezone || "Asia/Karachi",
        days: profile.hours.days.map((d) => ({
          day: d.day, mode: d.mode === "open" ? "specific_hours" : d.mode,
          ...(d.mode === "open" ? { open_time: d.open_time, close_time: d.close_time } : {}),
        })),
      },
    });
    await load();
  }, "Business profile updated.");

  const saveProduct = () => run("product-save", async () => {
    const payload = {
      name: productForm.name.trim(),
      price: Number(productForm.price),
      currency: productForm.currency || "PKR",
      description: productForm.description.trim(),
      url: productForm.url.trim(),
    };
    if (productForm.id) await waAction("product-update", { id: productForm.id, product_id: productForm.id, ...payload });
    else await waAction("product-create", payload);
    setProductForm(null);
    await load();
  }, productForm.id ? "Product updated." : "Product added to catalog.");

  return (
    <div data-testid="whatsapp-business-settings" data-section={onlySection}
      className={onlySection === "all"
        ? "space-y-6 rounded-[12px] bg-[#F2F2F7] dark:bg-black p-3"
        : "space-y-6"}>
      {/* ---- Account banner ---- */}
      {onlySection !== "all" ? null : accountType === "business" ? (
        <div data-testid="whatsapp-business-banner" className="flex items-start gap-3 rounded-[12px] bg-[#E7F8EE] dark:bg-[#123524] p-3.5">
          <span className="inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] bg-[#25D366] text-white">
            <WaIcon name="check" className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0">
            <p className="text-[16px] font-semibold text-[#111B21] dark:text-[#E9EDEF]">Business account ✓</p>
            <p className="text-[14px] text-[#3A3A3C] dark:text-[#D1D1D6]">
              {[accountName, accountNumber ? `+${String(accountNumber).replace(/\D/g, "")}` : "", profile?.category]
                .filter(Boolean).join(" · ") || "WhatsApp Business is connected."}
            </p>
          </div>
        </div>
      ) : accountType === "personal" ? (
        <div data-testid="whatsapp-business-banner" role="alert" className="flex items-start gap-3 rounded-[12px] bg-[#FFF3E0] dark:bg-[#3A2A10] p-3.5">
          <span className="inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] bg-[#FF9500] text-white">
            <WaIcon name="info" className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0">
            <p className="text-[16px] font-semibold text-[#111B21] dark:text-[#E9EDEF]">Personal WhatsApp is connected — this must be WhatsApp Business</p>
            <p className="text-[14px] leading-5 text-[#3A3A3C] dark:text-[#D1D1D6]">
              Karobar works with the shop&apos;s WhatsApp <strong>Business</strong> account only.
              Unlink this device (Linked device section below, or WhatsApp → Linked devices on the phone),
              then scan the new QR code with the <strong>WhatsApp Business</strong> app — not personal WhatsApp.
              Business profile, catalog, quick replies and labels only exist on a Business account.
            </p>
          </div>
        </div>
      ) : (
        <div data-testid="whatsapp-business-banner" className="flex items-start gap-3 rounded-[12px] bg-white dark:bg-[#1C1C1E] p-3.5">
          <span className="inline-flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[8px] bg-[#8E8E93] text-white">
            <WaIcon name="device" className="h-[18px] w-[18px]" />
          </span>
          <div className="min-w-0">
            <p className="text-[16px] font-semibold text-[#111B21] dark:text-[#E9EDEF]">Checking account type…</p>
            <p className="text-[14px] leading-5 text-[#3A3A3C] dark:text-[#D1D1D6]">
              {linked === false
                ? "WhatsApp is not linked yet. Link the shop number in the Linked device section below by scanning the QR code with the WhatsApp Business app."
                : "Karobar connects to WhatsApp Business only. If the banner does not confirm a Business account, unlink and re-scan the QR code with the WhatsApp Business app."}{" "}
              <button type="button" onClick={load} className="font-semibold text-[#008069] dark:text-[#25D366] underline cursor-pointer">Check again</button>
            </p>
          </div>
        </div>
      )}

      {/* ---- Business profile ---- */}
      {show("profile") && section("Business profile", "contact", "#25D366", profileError ? errorRow(profileError) : !profile ? (
        <p className="text-sm text-gray-500 dark:text-slate-400">Loading business profile…</p>
      ) : (
        <>
          {profile.coverUrl ? (
            <img src={profile.coverUrl} alt="Business cover photo" className="mb-3 h-32 w-full rounded-[10px] object-cover" />
          ) : null}
          <div className="flex flex-wrap gap-2">
            <label className={`${ghostBtnCls} inline-flex cursor-pointer items-center gap-2`}>
              <WaIcon name="camera" className="h-[18px] w-[18px]" />
              {busy === "cover" ? "Uploading…" : profile.coverUrl ? "Change cover photo" : "Add cover photo"}
              <input type="file" accept="image/*" className="hidden" disabled={!canUpdate || busy === "cover"}
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = "";
                  if (f) run("cover", async () => { await waAction("business-cover-photo", { base64: await fileToBase64(f) }); await load(); }, "Cover photo updated."); }} />
            </label>
            {(profile.coverUrl || profile.coverId) && (
              <button type="button" className={`${ghostBtnCls} !text-[#FF3B30] inline-flex items-center gap-2`}
                disabled={!canUpdate || busy === "cover-remove" || !profile.coverId}
                title={profile.coverId ? undefined : "Cover photo id not reported by WhatsApp — remove it in the WhatsApp Business app"}
                onClick={() => run("cover-remove", async () => { await waAction("business-cover-remove", { id: profile.coverId }); await load(); }, "Cover photo removed.")}>
                <WaIcon name="trash" className="h-[18px] w-[18px]" />Remove cover photo
              </button>
            )}
          </div>

          <label className={waLabelCls} htmlFor="wa-biz-name">Business name</label>
          <input id="wa-biz-name" className={waInputCls} value={profile.name} disabled={!canUpdate}
            onChange={(e) => setProfileField("name", e.target.value)} placeholder="e.g. City Pharmacy" />
          <label className={waLabelCls} htmlFor="wa-biz-category">Category</label>
          <input id="wa-biz-category" className={`${waInputCls} opacity-70`} value={profile.category || "Not set"} readOnly />
          <p className="mt-1 text-xs text-gray-500 dark:text-slate-400">Category is set in the WhatsApp Business app (Settings → Business tools → Business profile) — WhatsApp does not let a linked device change it.</p>
          <label className={waLabelCls} htmlFor="wa-biz-description">Description</label>
          <textarea id="wa-biz-description" className={waInputCls} rows={3} value={profile.description} disabled={!canUpdate}
            onChange={(e) => setProfileField("description", e.target.value)} placeholder="What the shop offers" />
          <label className={waLabelCls} htmlFor="wa-biz-address">Address</label>
          <input id="wa-biz-address" className={waInputCls} value={profile.address} disabled={!canUpdate}
            onChange={(e) => setProfileField("address", e.target.value)} placeholder="Shop address" />
          <label className={waLabelCls} htmlFor="wa-biz-email">Email</label>
          <input id="wa-biz-email" type="email" className={waInputCls} value={profile.email} disabled={!canUpdate}
            onChange={(e) => setProfileField("email", e.target.value)} placeholder="shop@example.com" />
          <label className={waLabelCls} htmlFor="wa-biz-websites">Websites (one per line)</label>
          <textarea id="wa-biz-websites" className={waInputCls} rows={2} disabled={!canUpdate}
            value={profile.websites.join("\n")}
            onChange={(e) => setProfileField("websites", e.target.value.split("\n"))}
            placeholder="https://example.com" />

          <p className={waLabelCls}>Business hours</p>
          <label className={waLabelCls} htmlFor="wa-biz-timezone">Timezone</label>
          <input id="wa-biz-timezone" className={waInputCls} list="wa-biz-timezones" disabled={!canUpdate}
            value={profile.hours.timezone}
            onChange={(e) => setProfileField("hours", { ...profile.hours, timezone: e.target.value })} />
          <datalist id="wa-biz-timezones">
            <option value="Asia/Karachi" /><option value="Asia/Dubai" /><option value="Asia/Riyadh" /><option value="UTC" />
          </datalist>
          <div className="mt-2 divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)]">
            {profile.hours.days.map((d, i) => {
              const setDay = (patch) => setProfileField("hours", {
                ...profile.hours,
                days: profile.hours.days.map((x, j) => (j === i ? { ...x, ...patch } : x)),
              });
              return (
                <div key={d.day} className="flex flex-wrap items-center gap-2 py-2">
                  <span className="w-24 text-[15px]">{DAYS[i][1]}</span>
                  <select aria-label={`${DAYS[i][1]} hours`} disabled={!canUpdate} value={d.mode}
                    onChange={(e) => setDay({ mode: e.target.value })}
                    className="rounded-[10px] bg-[#F2F2F7] dark:bg-[#2C2C2E] px-2.5 py-2 text-[15px] outline-none cursor-pointer">
                    <option value="open">Open</option>
                    <option value="closed">Closed</option>
                    <option value="open_24h">Open 24 hours</option>
                  </select>
                  {d.mode === "open" && (
                    <>
                      <input type="time" aria-label={`${DAYS[i][1]} opening time`} disabled={!canUpdate} value={d.open_time}
                        onChange={(e) => setDay({ open_time: e.target.value })}
                        className="rounded-[10px] bg-[#F2F2F7] dark:bg-[#2C2C2E] px-2.5 py-2 text-[15px] outline-none" />
                      <span className="text-[#8E8E93]">–</span>
                      <input type="time" aria-label={`${DAYS[i][1]} closing time`} disabled={!canUpdate} value={d.close_time}
                        onChange={(e) => setDay({ close_time: e.target.value })}
                        className="rounded-[10px] bg-[#F2F2F7] dark:bg-[#2C2C2E] px-2.5 py-2 text-[15px] outline-none" />
                    </>
                  )}
                </div>
              );
            })}
          </div>
          <button type="button" className={`${btnCls} mt-4 w-full`} disabled={!canUpdate || busy === "profile-save"} onClick={saveProfile}>
            {busy === "profile-save" ? "Saving…" : "Save business profile"}
          </button>
          <p className="mt-2 text-xs text-gray-500 dark:text-slate-400">Profile photo is changed in Settings › Profile photo.</p>
        </>
      ))}

      {/* ---- Catalog ---- */}
      {show("catalog") && section("Catalog", "photo", "#FF9500", catalogError ? errorRow(catalogError) : !catalog ? (
        <p className="text-sm text-gray-500 dark:text-slate-400">Loading catalog…</p>
      ) : (
        <>
          {catalog.collections.length > 0 && (
            <div className="mb-3 flex flex-wrap gap-1.5" aria-label="Catalog collections">
              {catalog.collections.map((c, i) => (
                <span key={c.id ?? i} className="rounded-full bg-[#F2F2F7] dark:bg-[#2C2C2E] px-2.5 py-1 text-[13px]">
                  {c.name || `Collection ${i + 1}`}{Array.isArray(c.products) ? ` · ${c.products.length}` : ""}
                </span>
              ))}
            </div>
          )}
          {catalog.products.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-slate-400">
              No products in the WhatsApp Business catalog yet. Add the first one below — customers see it on the shop&apos;s WhatsApp profile.
            </p>
          ) : (
            <ul className="divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)]">
              {catalog.products.map((p) => (
                <li key={p.id || p.name} className="flex items-center gap-3 py-2.5">
                  {p.imageUrl
                    ? <img src={p.imageUrl} alt="" className="h-11 w-11 shrink-0 rounded-[8px] object-cover" />
                    : <span className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-[8px] bg-[#F2F2F7] dark:bg-[#2C2C2E] text-[#8E8E93]"><WaIcon name="photo" className="h-5 w-5" /></span>}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[16px]">{p.name}</span>
                    <span className="block truncate text-[13px] text-[#8E8E93]">
                      {[p.price !== "" ? `${p.currency} ${p.price}` : "", p.description].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <button type="button" aria-label={`Edit ${p.name}`} disabled={!canUpdate}
                    onClick={() => setProductForm({ ...p, price: String(p.price) })}
                    className="inline-flex h-9 w-9 items-center justify-center rounded-full text-[#008069] dark:text-[#25D366] hover:bg-[rgba(120,120,128,.12)] disabled:opacity-50 cursor-pointer">
                    <WaIcon name="edit" className="h-5 w-5" />
                  </button>
                  <button type="button" aria-label={`Delete ${p.name}`} disabled={!canUpdate || !p.id}
                    onClick={() => setDeleteProduct(p)}
                    className="inline-flex h-9 w-9 items-center justify-center rounded-full text-[#FF3B30] hover:bg-[rgba(120,120,128,.12)] disabled:opacity-50 cursor-pointer">
                    <WaIcon name="trash" className="h-5 w-5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {productForm ? (
            <div className="mt-3 rounded-[10px] bg-[#F2F2F7] dark:bg-black p-3">
              <p className="text-[15px] font-semibold">{productForm.id ? "Edit product" : "Add product"}</p>
              <label className={waLabelCls} htmlFor="wa-product-name">Product name</label>
              <input id="wa-product-name" className={waInputCls} value={productForm.name} disabled={!canUpdate}
                onChange={(e) => setProductForm({ ...productForm, name: e.target.value })} placeholder="e.g. Panadol Extra 100 tablets" />
              <div className="flex gap-2">
                <div className="flex-1">
                  <label className={waLabelCls} htmlFor="wa-product-price">Price</label>
                  <input id="wa-product-price" type="number" min="0" step="any" inputMode="decimal" className={waInputCls}
                    value={productForm.price} disabled={!canUpdate}
                    onChange={(e) => setProductForm({ ...productForm, price: e.target.value })} placeholder="0" />
                </div>
                <div className="w-24">
                  <label className={waLabelCls} htmlFor="wa-product-currency">Currency</label>
                  <input id="wa-product-currency" className={waInputCls} value={productForm.currency} disabled={!canUpdate}
                    onChange={(e) => setProductForm({ ...productForm, currency: e.target.value.toUpperCase() })} />
                </div>
              </div>
              <label className={waLabelCls} htmlFor="wa-product-description">Description</label>
              <textarea id="wa-product-description" className={waInputCls} rows={2} value={productForm.description} disabled={!canUpdate}
                onChange={(e) => setProductForm({ ...productForm, description: e.target.value })} placeholder="Pack size, use, notes" />
              <label className={waLabelCls} htmlFor="wa-product-url">Link (optional)</label>
              <input id="wa-product-url" className={waInputCls} value={productForm.url} disabled={!canUpdate}
                onChange={(e) => setProductForm({ ...productForm, url: e.target.value })} placeholder="https://…" />
              <div className="mt-3 flex gap-2">
                <button type="button" className={`${btnCls} flex-1`}
                  disabled={!canUpdate || busy === "product-save" || !productForm.name.trim() || !(Number(productForm.price) >= 0) || productForm.price === ""}
                  onClick={saveProduct}>
                  {busy === "product-save" ? "Saving…" : productForm.id ? "Save product" : "Add to catalog"}
                </button>
                <button type="button" className={ghostBtnCls} onClick={() => setProductForm(null)}>Cancel</button>
              </div>
            </div>
          ) : (
            <button type="button" className={`${ghostBtnCls} mt-3 inline-flex items-center gap-2`} disabled={!canUpdate}
              onClick={() => setProductForm({ id: "", name: "", price: "", currency: "PKR", description: "", url: "", imageUrl: "" })}>
              <WaIcon name="plus" className="h-[18px] w-[18px]" />Add product
            </button>
          )}
        </>
      ))}

      {/* ---- Business tools: quick replies ---- */}
      {show("quick-replies") && section("Quick replies", "chat", "#007AFF", (
        <>
          {quickReplies.length === 0 ? (
            <p className="text-sm text-gray-500 dark:text-slate-400">
              No quick replies saved from Karobar yet. The full list syncs from the WhatsApp Business app on the shop phone.
            </p>
          ) : (
            <ul className="divide-y divide-[rgba(60,60,67,.12)] dark:divide-[rgba(84,84,88,.35)]">
              {quickReplies.map((q) => (
                <li key={q.timestamp} className="flex items-center gap-3 py-2.5">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[16px]">/{q.shortcut}</span>
                    <span className="block truncate text-[13px] text-[#8E8E93]">{q.message}</span>
                  </span>
                  <button type="button" aria-label={`Remove quick reply ${q.shortcut}`} disabled={!canUpdate || busy === `qr-${q.timestamp}`}
                    onClick={() => run(`qr-${q.timestamp}`, async () => {
                      await waAction("quick-reply-remove", { timestamp: q.timestamp });
                      const next = quickReplies.filter((x) => x.timestamp !== q.timestamp);
                      setQuickReplies(next); writeLocal(QR_KEY, next);
                    }, "Quick reply removed.")}
                    className="inline-flex h-9 w-9 items-center justify-center rounded-full text-[#FF3B30] hover:bg-[rgba(120,120,128,.12)] disabled:opacity-50 cursor-pointer">
                    <WaIcon name="trash" className="h-5 w-5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <label className={waLabelCls} htmlFor="wa-qr-shortcut">Shortcut</label>
          <input id="wa-qr-shortcut" className={waInputCls} value={qrForm.shortcut} disabled={!canUpdate}
            onChange={(e) => setQrForm({ ...qrForm, shortcut: e.target.value.replace(/^\//, "") })} placeholder="e.g. timing" />
          <label className={waLabelCls} htmlFor="wa-qr-message">Message</label>
          <div className="flex gap-2">
            <input id="wa-qr-message" className={waInputCls} value={qrForm.message} disabled={!canUpdate}
              onChange={(e) => setQrForm({ ...qrForm, message: e.target.value })} placeholder="e.g. We are open 9am–11pm every day." />
            <button type="button" className={btnCls}
              disabled={!canUpdate || busy === "qr-save" || !qrForm.shortcut.trim() || !qrForm.message.trim()}
              onClick={() => run("qr-save", async () => {
                const res = await waAction("quick-reply-save", { shortcut: qrForm.shortcut.trim(), message: qrForm.message.trim() });
                const data = unwrap(res);
                const entry = {
                  shortcut: qrForm.shortcut.trim(), message: qrForm.message.trim(),
                  timestamp: data.timestamp ?? data.quick_reply?.timestamp ?? Date.now(),
                };
                const next = [...quickReplies.filter((x) => x.shortcut !== entry.shortcut), entry];
                setQuickReplies(next); writeLocal(QR_KEY, next);
                setQrForm({ shortcut: "", message: "" });
              }, "Quick reply saved.")}>
              {busy === "qr-save" ? "Saving…" : "Save"}
            </button>
          </div>
          <p className="mt-2 text-xs text-gray-500 dark:text-slate-400">
            Type /shortcut in a chat on the phone to insert it. Quick replies created in the WhatsApp Business app sync to the account; the list above shows the ones saved from Karobar on this device.
          </p>
        </>
      ))}

      {/* ---- Business tools: labels ---- */}
      {show("labels") && section("Labels", "saved", "#AF52DE", (
        <>
          {labels.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5" aria-label="Labels saved from Karobar">
              {labels.map((l) => (
                <span key={l.id} className="inline-flex items-center gap-1.5 rounded-full bg-[#F2F2F7] dark:bg-[#2C2C2E] px-2.5 py-1 text-[13px]">
                  <span className="h-2.5 w-2.5 rounded-full" style={{ background: l.color }} />{l.name}
                </span>
              ))}
            </div>
          )}
          <label className={waLabelCls} htmlFor="wa-label-name">New label name</label>
          <input id="wa-label-name" className={waInputCls} value={labelForm.name} disabled={!canUpdate}
            onChange={(e) => setLabelForm({ ...labelForm, name: e.target.value })} placeholder="e.g. Regular customer" />
          <p className={waLabelCls}>Label colour</p>
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Label colour">
            {LABEL_COLORS.map(([hex, name]) => (
              <button key={hex} type="button" role="radio" aria-checked={labelForm.color === hex} aria-label={name}
                disabled={!canUpdate} onClick={() => setLabelForm({ ...labelForm, color: hex })}
                className={`h-9 w-9 rounded-full cursor-pointer disabled:opacity-50 ${labelForm.color === hex ? "ring-2 ring-offset-2 ring-[#8E8E93] dark:ring-offset-[#1C1C1E]" : ""}`}
                style={{ background: hex }} />
            ))}
          </div>
          <button type="button" className={`${btnCls} mt-3`}
            disabled={!canUpdate || busy === "label-save" || !labelForm.name.trim()}
            onClick={() => run("label-save", async () => {
              const colorIndex = Math.max(0, LABEL_COLORS.findIndex(([hex]) => hex === labelForm.color));
              const res = await waAction("label-save", { name: labelForm.name.trim(), color: colorIndex });
              const data = unwrap(res);
              const id = data.id ?? data.label_id ?? data.label?.id;
              if (id !== undefined && id !== null) {
                const next = [...labels.filter((l) => String(l.id) !== String(id)),
                  { id, name: labelForm.name.trim(), color: labelForm.color }];
                setLabels(next); writeLocal(LABEL_KEY, next);
                setLabelChat((c) => ({ ...c, label_id: String(id) }));
              }
              setLabelForm({ ...labelForm, name: "" });
            }, "Label saved.")}>
            {busy === "label-save" ? "Saving…" : "Create label"}
          </button>

          <label className={waLabelCls} htmlFor="wa-label-phone">Chat phone (with country code)</label>
          <input id="wa-label-phone" inputMode="tel" className={waInputCls} value={labelChat.phone} disabled={!canUpdate}
            onChange={(e) => setLabelChat({ ...labelChat, phone: e.target.value })} placeholder="923001234567" />
          <label className={waLabelCls} htmlFor="wa-label-id">Label</label>
          {labels.length > 0 ? (
            <select id="wa-label-id" className={`${waInputCls} cursor-pointer`} value={labelChat.label_id} disabled={!canUpdate}
              onChange={(e) => setLabelChat({ ...labelChat, label_id: e.target.value })}>
              <option value="">Choose a label…</option>
              {labels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          ) : (
            <input id="wa-label-id" className={waInputCls} value={labelChat.label_id} disabled={!canUpdate}
              onChange={(e) => setLabelChat({ ...labelChat, label_id: e.target.value })}
              placeholder="Label ID from the WhatsApp Business app" />
          )}
          <div className="mt-3 flex gap-2">
            {[["label-chat-add", "Apply label"], ["label-chat-remove", "Remove label"]].map(([action, label]) => (
              <button key={action} type="button" className={action === "label-chat-add" ? btnCls : ghostBtnCls}
                disabled={!canUpdate || busy === action || labelChat.phone.replace(/\D/g, "").length < 7 || !String(labelChat.label_id).trim()}
                onClick={() => run(action, () => waAction(action, {
                  phone: labelChat.phone.replace(/\D/g, ""),
                  label_id: /^\d+$/.test(String(labelChat.label_id).trim())
                    ? Number(labelChat.label_id) : String(labelChat.label_id).trim(),
                }), action === "label-chat-add" ? "Label applied to chat." : "Label removed from chat.")}>
                {busy === action ? "Working…" : label}
              </button>
            ))}
          </div>
        </>
      ))}

      {/* ---- Greeting / away: honest note, no fake toggles ---- */}
      {show("greeting") && section("Greeting & away messages", "bell", "#FF3B30", (
        <div className="space-y-1">
          <WaGroupedRow icon="info" tile="#8E8E93" label="Auto-replies are off in Karobar" value="By design" />
          <p className="px-1 pt-1 text-[14px] leading-5 text-[#3A3A3C] dark:text-[#D1D1D6]">
            Karobar never sends automatic replies — every message to a customer is written by a person.
            Greeting and away messages are therefore not switched on here. If the shop wants them,
            set them in the WhatsApp Business app on the shop phone (Settings → Business tools → Greeting message / Away message);
            they will then run from the phone, not from Karobar.
          </p>
        </div>
      ))}

      {deleteProduct && (
        <ConfirmModal title={`Delete “${deleteProduct.name}” from the catalog?`}
          body="Customers will no longer see this product on the shop's WhatsApp Business profile."
          confirmLabel="Delete product" busy={busy === "product-delete"}
          onClose={() => setDeleteProduct(null)}
          onConfirm={() => run("product-delete", async () => {
            await waAction("product-delete", { id: deleteProduct.id, product_id: deleteProduct.id });
            setDeleteProduct(null);
            await load();
          }, "Product deleted.")} />
      )}
    </div>
  );
}
