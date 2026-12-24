// Online Orders management tabs (Malik 2026-12-19): Deals, Coupons and
// App Content moved here from Settings -> Customer App so day-to-day
// app management lives beside the order desk; Settings keeps true
// settings only (ordering, catalogue, relay, fulfilment, shop profile,
// anti-abuse). No duplicate homes: these sections exist only here.
// Same APIs and same gate as before — every endpoint below requires
// customer_app.settings, and OnlineOrders.jsx only shows these tabs
// with that permission, so access is not widened.
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconUpload as ArrowUpTrayIcon, IconPlus as PlusIcon, IconTrash as TrashIcon, IconArrowUp as ArrowUpIcon, IconArrowDown as ArrowDownIcon } from "@tabler/icons-react";
import {
  ToggleField, NumberField, TextField, Section,
  inputClass, labelClass, hintClass, smallButtonClass,
} from "@/components/customerAppFields.jsx";
import {
  apiErrorMessages, CUSTOMER_APP_GREEN,
  parseDeliverySettings, buildDeliverySettingsPayload,
  CUSTOMER_APP_MAX_BANNERS, CUSTOMER_APP_MAX_CATEGORY_ORDER,
  emptyMerchandising, emptyMerchandisingBanner, moveListItem,
  parseMerchandising, buildMerchandisingPayload,
} from "@/utils/customerApp.js";

// Publish action shared by the three management tabs (same endpoint
// Settings uses for the catalogue). Deals/coupons/app content only
// reach the phone on publish, so the button sits at the top of each
// tab and the workflow completes on this page.
function PublishCatalogueRow() {
  const [publishing, setPublishing] = useState(false);
  const publish = async () => {
    if (publishing) return;
    setPublishing(true);
    try {
      const { data } = await axios.post("/api/customer-app/publish", {});
      toast.success(
        `Catalogue published — ${data?.product_count ?? 0} products (version ${data?.version || "—"}).`,
      );
    } catch (err) {
      apiErrorMessages(err, "Could not publish the catalogue.")
        .forEach((m) => toast.error(m));
    } finally {
      setPublishing(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3">
      <button
        type="button" onClick={publish} disabled={publishing}
        className="products-action shrink-0"
        style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
      >
        <ArrowUpTrayIcon className="w-4 h-4" aria-hidden="true" />
        <span>{publishing ? "Publishing…" : "Publish catalogue now"}</span>
      </button>
      <span className="text-sm text-gray-600 dark:text-slate-400">
        Changes on this tab reach the customer app only after publishing.
      </span>
    </div>
  );
}

// ---- Deals builder (DVAGO Phase 2/3, Malik 2026-12-18) ------------------
// Desktop-built offers for the customer app. Deals save immediately via
// /api/customer-app/deals (not with the settings Save button); press
// "Publish catalogue now" afterwards so the app shows them. The server
// applies deals itself when an order arrives — the app only advertises.

function isNarcoticProduct(product) {
  return ["yes", "1", "true"].includes(
    String(product?.narcotic ?? "").trim().toLowerCase())
    || String(product?.drug_schedule ?? "").trim().toLowerCase() === "narcotic";
}

function ProductPicker({ label, value, onPick, disabled }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const timer = useRef(null);
  const search = (term) => {
    setQuery(term);
    if (timer.current) clearTimeout(timer.current);
    if (!term.trim()) { setResults([]); return; }
    timer.current = setTimeout(async () => {
      try {
        const { data } = await axios.get("/api/products/search", {
          params: { q: term.trim(), limit: 20 },
        });
        setResults(Array.isArray(data) ? data : []);
      } catch { setResults([]); }
    }, 220);
  };
  if (value?.product_id) {
    return (
      <div>
        <span className={labelClass}>{label}</span>
        <div className="flex items-center gap-2 h-10 rounded-lg border border-gray-300 dark:border-slate-600 px-2.5 bg-white dark:bg-slate-800">
          <span className="flex-1 min-w-0 truncate text-sm font-semibold text-gray-900 dark:text-slate-100">
            {value.name || `Product #${value.product_id}`}
            {value.requires_prescription ? " · narcotic — prescription required" : ""}
          </span>
          <button
            type="button" className={smallButtonClass} disabled={disabled}
            onClick={() => { onPick(null); setQuery(""); setResults([]); }}
          >
            Change
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="relative">
      <label className={labelClass}>{label}</label>
      <input
        type="text" value={query} disabled={disabled}
        placeholder="Type the start of the product name…"
        onChange={(e) => search(e.target.value)} className={inputClass}
      />
      {results.length > 0 && (
        <ul className="absolute z-20 mt-1 max-h-56 w-full overflow-auto rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 shadow-lg">
          {results.map((product) => (
            <li key={product.id}>
              <button
                type="button"
                className="block w-full px-3 py-2 text-left text-sm font-semibold text-gray-900 dark:text-slate-100 hover:bg-gray-100 dark:hover:bg-slate-700"
                onClick={() => {
                  onPick({
                    product_id: Number(product.id),
                    name: product.name,
                    requires_prescription: isNarcoticProduct(product),
                  });
                  setQuery("");
                  setResults([]);
                }}
              >
                {product.name}
                {isNarcoticProduct(product)
                  ? " · narcotic — prescription required" : ""}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function dealSummary(deal) {
  if (!deal) return "";
  if (deal.type === "buy_x_get_y" && deal.buy && deal.get) {
    const kind = (k) => (k === "pack" ? "pack(s)" : "unit(s)");
    return `Buy ${deal.buy.qty} ${kind(deal.buy.kind)} of ${deal.buy.name || "…"}`
      + ` → get ${deal.get.qty} ${kind(deal.get.kind)} of ${deal.get.name || "…"} FREE`;
  }
  if (deal.type === "bundle_percent" && deal.bundle) {
    const names = (deal.bundle.products || [])
      .map((x) => x.name || `#${x.product_id}`).join(" + ");
    return `Buy ${names || "the bundle"} together → extra ${deal.bundle.percent}% off those items`;
  }
  return deal.title || "";
}

const emptyDealDraft = () => ({
  title: "",
  type: "buy_x_get_y",
  buy: null, buyQty: "2", buyKind: "unit",
  get: null, getQty: "1", getKind: "unit",
  bundleProducts: [], percent: "10",
  starts_at: "", ends_at: "", active: true,
});

function draftFromDeal(deal) {
  const side = (s) => (s ? {
    product_id: s.product_id, name: s.name,
    requires_prescription: Boolean(s.requires_prescription),
  } : null);
  return {
    title: deal.title || "",
    type: deal.type,
    buy: side(deal.buy),
    buyQty: String(deal.buy?.qty ?? 2),
    buyKind: deal.buy?.kind || "unit",
    get: side(deal.get),
    getQty: String(deal.get?.qty ?? 1),
    getKind: deal.get?.kind || "unit",
    bundleProducts: (deal.bundle?.products || []).map((x) => ({
      product_id: x.product_id, name: x.name,
    })),
    percent: String(deal.bundle?.percent ?? 10),
    starts_at: deal.starts_at ? String(deal.starts_at).slice(0, 10) : "",
    ends_at: deal.ends_at ? String(deal.ends_at).slice(0, 10) : "",
    active: Boolean(deal.active),
  };
}

export function DealsSection() {
  const [deals, setDeals] = useState([]);
  const [loadError, setLoadError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState(null); // null | "new" | id
  const [draft, setDraft] = useState(emptyDealDraft);
  const [formErrors, setFormErrors] = useState([]);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/customer-app/deals");
      setDeals(Array.isArray(data?.data) ? data.data : []);
      setLoadError(null);
    } catch (err) {
      setLoadError(apiErrorMessages(err, "Could not load deals.")[0]);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const setD = (patch) => setDraft((d) => ({ ...d, ...patch }));

  const saveDeal = async () => {
    if (busy) return;
    const body = {
      title: draft.title.trim(),
      type: draft.type,
      active: draft.active,
      starts_at: draft.starts_at || null,
      ends_at: draft.ends_at || null,
      buy: draft.type === "buy_x_get_y" ? {
        product_id: draft.buy?.product_id || null,
        qty: Number(draft.buyQty), kind: draft.buyKind,
      } : null,
      get: draft.type === "buy_x_get_y" ? {
        product_id: draft.get?.product_id || null,
        qty: Number(draft.getQty), kind: draft.getKind,
      } : null,
      bundle: draft.type === "bundle_percent" ? {
        product_ids: draft.bundleProducts.map((x) => x.product_id),
        percent: Number(draft.percent),
      } : null,
    };
    setBusy(true);
    setFormErrors([]);
    try {
      if (editingId === "new") {
        await axios.post("/api/customer-app/deals", body);
        toast.success("Deal created — publish the catalogue so the app shows it.");
      } else {
        await axios.put(`/api/customer-app/deals/${editingId}`, body);
        toast.success("Deal saved — publish the catalogue so the app shows the change.");
      }
      setEditingId(null);
      setDraft(emptyDealDraft());
      load();
    } catch (err) {
      const messages = apiErrorMessages(err, "Could not save the deal.");
      setFormErrors(messages);
      messages.forEach((m) => toast.error(m));
    } finally {
      setBusy(false);
    }
  };

  const toggleDeal = async (deal) => {
    if (busy) return;
    setBusy(true);
    try {
      await axios.put(`/api/customer-app/deals/${deal.id}`,
        { active: !deal.active });
      toast.success(deal.active
        ? "Deal switched off — publish to remove it from the app."
        : "Deal switched on — publish so the app shows it.");
      load();
    } catch (err) {
      apiErrorMessages(err, "Could not change the deal.")
        .forEach((m) => toast.error(m));
    } finally {
      setBusy(false);
    }
  };

  const deleteDeal = async (deal) => {
    if (busy) return;
    if (!window.confirm(`Delete the deal "${deal.title}"? Orders already placed keep their deal.`)) return;
    setBusy(true);
    try {
      await axios.delete(`/api/customer-app/deals/${deal.id}`);
      toast.success("Deal deleted — publish to remove it from the app.");
      if (editingId === deal.id) setEditingId(null);
      load();
    } catch (err) {
      apiErrorMessages(err, "Could not delete the deal.")
        .forEach((m) => toast.error(m));
    } finally {
      setBusy(false);
    }
  };

  const kindSelect = (value, onChange, label) => (
    <div>
      <label className={labelClass}>{label}</label>
      <select value={value} disabled={busy} className={inputClass}
        onChange={(e) => onChange(e.target.value)}>
        <option value="unit">Unit (single strip/item)</option>
        <option value="pack">Full pack</option>
      </select>
    </div>
  );

  return (
    <Section
      title="Deals — offers in the app"
      note="Build an offer here and customers see it in the app after you publish. The shop computer applies the deal itself when the order arrives — free items and bundle discounts appear on the Online Orders desk, never typed by hand. Minimum order and free delivery are judged on what the customer pays after the deal."
    >
      <PublishCatalogueRow />
      {loadError && (
        <p className="text-sm font-semibold text-rose-700 dark:text-rose-300" role="alert">
          {loadError}
        </p>
      )}
      {deals.length === 0 ? (
        <p className="text-sm text-gray-600 dark:text-slate-400">
          No deals yet — the app shows no offers. Add your first deal below,
          for example “Buy 2 get 1 free”.
        </p>
      ) : (
        <ul className="divide-y divide-gray-200 dark:divide-slate-700 rounded-lg border border-gray-200 dark:border-slate-700">
          {deals.map((deal) => (
            <li key={deal.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
                  {deal.title}
                </span>
                <span className={`ml-2 inline-block px-2 py-0.5 rounded-full text-[11px] font-bold border ${deal.active
                  ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                  : "bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/30"}`}>
                  {deal.active ? "On" : "Off"}
                </span>
                {deal.get?.requires_prescription && (
                  <span className="ml-2 inline-block px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/30">
                    Free item is narcotic — prescription still required
                  </span>
                )}
                <span className="block text-[13px] text-gray-600 dark:text-slate-400">
                  {dealSummary(deal)}
                  {deal.starts_at || deal.ends_at
                    ? ` · ${deal.starts_at ? String(deal.starts_at).slice(0, 10) : "now"} → ${deal.ends_at ? String(deal.ends_at).slice(0, 10) : "no end date"}`
                    : " · always on while switched on"}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={smallButtonClass} disabled={busy}
                  onClick={() => toggleDeal(deal)}>
                  {deal.active ? "Switch off" : "Switch on"}
                </button>
                <button type="button" className={smallButtonClass} disabled={busy}
                  onClick={() => { setEditingId(deal.id); setDraft(draftFromDeal(deal)); setFormErrors([]); }}>
                  Edit
                </button>
                <button type="button" className={smallButtonClass} disabled={busy}
                  onClick={() => deleteDeal(deal)}>
                  <TrashIcon className="w-4 h-4" aria-hidden="true" />
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {editingId === null ? (
        <button
          type="button" className="products-action"
          style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
          onClick={() => { setEditingId("new"); setDraft(emptyDealDraft()); setFormErrors([]); }}
        >
          <PlusIcon className="w-4 h-4" aria-hidden="true" />
          <span>Add a deal</span>
        </button>
      ) : (
        <div className="rounded-2xl border border-gray-200 dark:border-slate-700 p-4 space-y-4">
          <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
            {editingId === "new" ? "New deal" : "Edit deal"}
          </span>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className={labelClass}>Deal type</label>
              <select value={draft.type} disabled={busy} className={inputClass}
                onChange={(e) => setD({ type: e.target.value })}>
                <option value="buy_x_get_y">Buy some, get some FREE (e.g. Buy 2 get 1 free)</option>
                <option value="bundle_percent">Buy these together, extra % off (e.g. 3 items, 10% off)</option>
              </select>
              <p className={hintClass}>
                {draft.type === "buy_x_get_y"
                  ? "Example: buy 2 units of Panadol, get 1 unit free. The free product can be the same or a different one."
                  : "Example: buy these 3 products together and get an extra 10% off those 3 items."}
              </p>
            </div>
            <TextField
              label="Title customers see *"
              placeholder={draft.type === "buy_x_get_y" ? "e.g. Buy 2 Get 1 Free" : "e.g. Winter Care Bundle — 10% Off"}
              value={draft.title} disabled={busy}
              onChange={(v) => setD({ title: v })}
            />
          </div>

          {draft.type === "buy_x_get_y" ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <ProductPicker label="Customer buys *" value={draft.buy} disabled={busy}
                  onPick={(p) => setD({ buy: p })} />
                <NumberField label="Buy quantity *" value={draft.buyQty} min="1" max="50"
                  disabled={busy} onChange={(v) => setD({ buyQty: v })} />
                {kindSelect(draft.buyKind, (v) => setD({ buyKind: v }), "Buy as")}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <ProductPicker label="Customer gets FREE *" value={draft.get} disabled={busy}
                  onPick={(p) => setD({ get: p })} />
                <NumberField label="Free quantity *" value={draft.getQty} min="1" max="50"
                  disabled={busy} onChange={(v) => setD({ getQty: v })} />
                {kindSelect(draft.getKind, (v) => setD({ getKind: v }), "Free as")}
              </div>
              {draft.get?.requires_prescription && (
                <p className="text-sm rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800 px-3 py-2 text-rose-900 dark:text-rose-100" role="alert">
                  The free item is a narcotic. The order will still be held
                  until a prescription is accepted — free never means
                  without a prescription.
                </p>
              )}
              <p className={hintClass}>
                Every full set counts: buy 4 when the deal is “buy 2 get 1”
                and the customer gets 2 free.
              </p>
            </>
          ) : (
            <>
              <div className="space-y-2">
                <span className={labelClass}>Bundle products (pick at least 2) *</span>
                {draft.bundleProducts.map((product) => (
                  <div key={product.product_id} className="flex items-center gap-2">
                    <span className="flex-1 min-w-0 truncate text-sm font-semibold text-gray-900 dark:text-slate-100">
                      {product.name || `Product #${product.product_id}`}
                    </span>
                    <button type="button" className={smallButtonClass} disabled={busy}
                      onClick={() => setD({
                        bundleProducts: draft.bundleProducts
                          .filter((x) => x.product_id !== product.product_id),
                      })}>
                      Remove
                    </button>
                  </div>
                ))}
                <ProductPicker
                  label="Add a product to the bundle"
                  value={null} disabled={busy}
                  onPick={(p) => {
                    if (!p) return;
                    if (draft.bundleProducts
                      .some((x) => x.product_id === p.product_id)) {
                      toast.error("That product is already in the bundle.");
                      return;
                    }
                    setD({ bundleProducts: [...draft.bundleProducts, p] });
                  }}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <NumberField
                  label="Extra discount % *"
                  hint="Taken off these bundle items only, when all of them are in the order."
                  value={draft.percent} min="1" max="90" disabled={busy}
                  onChange={(v) => setD({ percent: v })}
                />
              </div>
            </>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <TextField label="Starts (optional)" type="date" value={draft.starts_at}
              disabled={busy} onChange={(v) => setD({ starts_at: v })} />
            <TextField label="Ends (optional)" type="date" value={draft.ends_at}
              disabled={busy} onChange={(v) => setD({ ends_at: v })} />
            <ToggleField label="Deal on" checked={draft.active} disabled={busy}
              hint="Off deals never show in the app and never apply."
              onChange={(v) => setD({ active: v })} />
          </div>

          {formErrors.length > 0 && (
            <div className="rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 p-3" role="alert">
              <ul className="list-disc pl-5 text-sm text-rose-800 dark:text-rose-200">
                {formErrors.map((m, i) => <li key={i}>{m}</li>)}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button" onClick={saveDeal} disabled={busy}
              className="products-action"
              style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
            >
              <span>{busy ? "Saving…" : editingId === "new" ? "Create deal" : "Save deal"}</span>
            </button>
            <button
              type="button" className={smallButtonClass} disabled={busy}
              onClick={() => { setEditingId(null); setDraft(emptyDealDraft()); setFormErrors([]); }}
            >
              Cancel
            </button>
          </div>
          <p className={hintClass}>
            After saving, press “Publish catalogue now” above
            so the app shows the deal.
          </p>
        </div>
      )}
    </Section>
  );
}


// ---- Coupons / vouchers (Phase 3, Malik 2026-12-18) -----------------------
// Desk-built codes, saved immediately via /api/customer-app/coupons.
// Codes are NEVER shown in the app (anyone could use a published
// code) — share a code yourself (WhatsApp, counter, flyer). The app
// only shows a voucher field; the shop computer checks the code when
// the order arrives and applies it after deals. Press "Publish
// catalogue now" after adding/removing the last active coupon so the
// app shows/hides the voucher field.

function couponSummary(coupon) {
  if (!coupon) return "";
  const base = coupon.type === "flat"
    ? `Rs. ${Number(coupon.value).toLocaleString()} off`
    : `${Number(coupon.value)}% off${coupon.max_discount
      ? ` (max Rs. ${Number(coupon.max_discount).toLocaleString()})` : ""}`;
  const parts = [base];
  if (Number(coupon.min_order) > 0) {
    parts.push(`min order Rs. ${Number(coupon.min_order).toLocaleString()}`);
  }
  parts.push(`used ${Number(coupon.used_count) || 0}`
    + (coupon.usage_limit_total ? ` of ${coupon.usage_limit_total}` : ""));
  if (coupon.usage_limit_per_phone) {
    parts.push(`max ${coupon.usage_limit_per_phone} per phone`);
  }
  if (coupon.starts_at || coupon.ends_at) {
    parts.push(`${coupon.starts_at ? String(coupon.starts_at).slice(0, 10) : "now"}`
      + ` → ${coupon.ends_at ? String(coupon.ends_at).slice(0, 10) : "no end date"}`);
  }
  return parts.join(" · ");
}

const emptyCouponDraft = () => ({
  code: "", title: "", type: "percent", value: "", min_order: "",
  max_discount: "", starts_at: "", ends_at: "",
  usage_limit_total: "", usage_limit_per_phone: "", active: true,
});

function draftFromCoupon(coupon) {
  return {
    code: coupon.code || "",
    title: coupon.title || "",
    type: coupon.type || "percent",
    value: String(coupon.value ?? ""),
    min_order: Number(coupon.min_order) > 0 ? String(coupon.min_order) : "",
    max_discount: coupon.max_discount ? String(coupon.max_discount) : "",
    starts_at: coupon.starts_at ? String(coupon.starts_at).slice(0, 10) : "",
    ends_at: coupon.ends_at ? String(coupon.ends_at).slice(0, 10) : "",
    usage_limit_total: coupon.usage_limit_total
      ? String(coupon.usage_limit_total) : "",
    usage_limit_per_phone: coupon.usage_limit_per_phone
      ? String(coupon.usage_limit_per_phone) : "",
    active: Boolean(coupon.active),
  };
}

export function CouponsSection() {
  const [coupons, setCoupons] = useState([]);
  const [loadError, setLoadError] = useState(null);
  const [editingId, setEditingId] = useState(null); // null | "new" | id
  const [draft, setDraft] = useState(emptyCouponDraft);
  const [formErrors, setFormErrors] = useState([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/customer-app/coupons");
      setCoupons(Array.isArray(data?.data) ? data.data : []);
      setLoadError(null);
    } catch (err) {
      setLoadError(apiErrorMessages(err, "Could not load coupons.")[0]);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const setD = (patch) => setDraft((d) => ({ ...d, ...patch }));

  const saveCoupon = async () => {
    setBusy(true);
    setFormErrors([]);
    const body = {
      code: draft.code.trim().toUpperCase(),
      title: draft.title.trim() || null,
      type: draft.type,
      value: draft.value === "" ? null : Number(draft.value),
      min_order: draft.min_order === "" ? 0 : Number(draft.min_order),
      max_discount: draft.type === "percent" && draft.max_discount !== ""
        ? Number(draft.max_discount) : null,
      starts_at: draft.starts_at || null,
      ends_at: draft.ends_at || null,
      usage_limit_total: draft.usage_limit_total === ""
        ? null : Number(draft.usage_limit_total),
      usage_limit_per_phone: draft.usage_limit_per_phone === ""
        ? null : Number(draft.usage_limit_per_phone),
      active: draft.active,
    };
    try {
      if (editingId === "new") {
        await axios.post("/api/customer-app/coupons", body);
        toast.success(`Coupon ${body.code} created. Share the code yourself — it is never shown in the app.`);
      } else {
        await axios.put(`/api/customer-app/coupons/${editingId}`, body);
        toast.success(`Coupon ${body.code} saved.`);
      }
      setEditingId(null);
      load();
    } catch (err) {
      const messages = apiErrorMessages(err, "Could not save the coupon.");
      setFormErrors(messages);
      messages.forEach((m) => toast.error(m));
    } finally {
      setBusy(false);
    }
  };

  const toggleCoupon = async (coupon) => {
    setBusy(true);
    try {
      await axios.put(`/api/customer-app/coupons/${coupon.id}`,
        { active: !coupon.active });
      toast.success(coupon.active
        ? `Coupon ${coupon.code} switched off — new orders cannot use it.`
        : `Coupon ${coupon.code} switched on.`);
      load();
    } catch (err) {
      apiErrorMessages(err, "Could not change the coupon.")
        .forEach((m) => toast.error(m));
    } finally {
      setBusy(false);
    }
  };

  const deleteCoupon = async (coupon) => {
    if (!window.confirm(`Delete coupon "${coupon.code}"? Orders already placed keep their discount.`)) return;
    setBusy(true);
    try {
      await axios.delete(`/api/customer-app/coupons/${coupon.id}`);
      toast.success(`Coupon ${coupon.code} deleted.`);
      if (editingId === coupon.id) setEditingId(null);
      load();
    } catch (err) {
      apiErrorMessages(err, "Could not delete the coupon.")
        .forEach((m) => toast.error(m));
    } finally {
      setBusy(false);
    }
  };

  const numField = (label, key, hint, step = "1") => (
    <div>
      <label className={labelClass}>{label}</label>
      <input
        type="number" inputMode="decimal" min="0" step={step}
        value={draft[key]} disabled={busy} className={inputClass}
        onChange={(e) => setD({ [key]: e.target.value })}
      />
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );

  return (
    <Section
      title="Coupons — voucher codes"
      note="Create a code here and share it yourself (WhatsApp, counter, flyer) — codes are never shown in the app, so only customers you tell can use one. The customer types the code at checkout; the shop computer checks it when the order arrives and applies it after any deal. An invalid or expired code stops the order with a clear message instead of silently charging full price."
    >
      <PublishCatalogueRow />
      {loadError && (
        <p className="text-sm font-semibold text-rose-700 dark:text-rose-300" role="alert">
          {loadError}
        </p>
      )}
      {coupons.length === 0 ? (
        <p className="text-sm text-gray-600 dark:text-slate-400">
          No coupons yet — the app shows no voucher field. Add your first
          coupon below, for example “EID10” for 10% off.
        </p>
      ) : (
        <ul className="divide-y divide-gray-200 dark:divide-slate-700 rounded-lg border border-gray-200 dark:border-slate-700">
          {coupons.map((coupon) => (
            <li key={coupon.id} className="flex flex-wrap items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <span className="text-sm font-bold tracking-wide text-gray-900 dark:text-slate-100">
                  {coupon.code}
                </span>
                {coupon.title && (
                  <span className="text-sm text-gray-600 dark:text-slate-400">
                    {" — "}{coupon.title}
                  </span>
                )}
                <span className={`ml-2 inline-block px-2 py-0.5 rounded-full text-[11px] font-bold border ${coupon.active
                  ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                  : "bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/30"}`}>
                  {coupon.active ? "On" : "Off"}
                </span>
                <span className="block text-[13px] text-gray-600 dark:text-slate-400">
                  {couponSummary(coupon)}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="button" className={smallButtonClass} disabled={busy}
                  onClick={() => toggleCoupon(coupon)}>
                  {coupon.active ? "Switch off" : "Switch on"}
                </button>
                <button type="button" className={smallButtonClass} disabled={busy}
                  onClick={() => { setEditingId(coupon.id); setDraft(draftFromCoupon(coupon)); setFormErrors([]); }}>
                  Edit
                </button>
                <button type="button" className={smallButtonClass} disabled={busy}
                  onClick={() => deleteCoupon(coupon)}>
                  <TrashIcon className="w-4 h-4" aria-hidden="true" />
                  Delete
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {editingId === null ? (
        <button
          type="button" className="products-action"
          style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
          onClick={() => { setEditingId("new"); setDraft(emptyCouponDraft()); setFormErrors([]); }}
        >
          <PlusIcon className="w-4 h-4" aria-hidden="true" />
          <span>Add a coupon</span>
        </button>
      ) : (
        <div className="rounded-2xl border border-gray-200 dark:border-slate-700 p-4 space-y-4">
          <span className="text-sm font-bold text-gray-900 dark:text-slate-100">
            {editingId === "new" ? "New coupon" : "Edit coupon"}
          </span>
          {formErrors.length > 0 && (
            <div role="alert" className="text-sm font-semibold text-rose-700 dark:text-rose-300">
              {formErrors.map((m) => <p key={m}>{m}</p>)}
            </div>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div>
              <label className={labelClass}>Coupon code</label>
              <input
                type="text" value={draft.code} disabled={busy}
                placeholder="e.g. EID10" maxLength={32}
                className={`${inputClass} uppercase tracking-wide`}
                onChange={(e) => setD({ code: e.target.value.toUpperCase() })}
              />
              <p className={hintClass}>
                What the customer types. Letters, numbers, dash or
                underscore. Never shown in the app.
              </p>
            </div>
            <div>
              <label className={labelClass}>Title (for your desk only)</label>
              <input
                type="text" value={draft.title} disabled={busy}
                placeholder="e.g. Eid offer for regulars" maxLength={255}
                className={inputClass}
                onChange={(e) => setD({ title: e.target.value })}
              />
            </div>
            <div>
              <label className={labelClass}>Discount type</label>
              <select value={draft.type} disabled={busy} className={inputClass}
                onChange={(e) => setD({ type: e.target.value })}>
                <option value="percent">Percent off</option>
                <option value="flat">Flat Rs. off</option>
              </select>
            </div>
            {numField(
              draft.type === "flat" ? "Amount off (Rs.)" : "Percent off (%)",
              "value",
              draft.type === "flat"
                ? "Taken off the goods total after deals. Delivery fee is not discounted."
                : "Percent of the goods total after deals.",
              draft.type === "flat" ? "1" : "0.5")}
            {draft.type === "percent" && numField(
              "Maximum discount cap (Rs., optional)", "max_discount",
              "Blank = no cap. Example: 10% off up to Rs. 500.")}
            {numField("Minimum order (Rs., optional)", "min_order",
              "Goods total after deals must reach this. Blank = no minimum.")}
            <div>
              <label className={labelClass}>Starts (optional)</label>
              <input type="date" value={draft.starts_at} disabled={busy}
                className={inputClass}
                onChange={(e) => setD({ starts_at: e.target.value })} />
            </div>
            <div>
              <label className={labelClass}>Ends (optional)</label>
              <input type="date" value={draft.ends_at} disabled={busy}
                className={inputClass}
                onChange={(e) => setD({ ends_at: e.target.value })} />
              <p className={hintClass}>The coupon still works on the end date.</p>
            </div>
            {numField("Total usage limit (optional)", "usage_limit_total",
              "Blank = unlimited. Rejected/cancelled orders do not count.")}
            {numField("Max uses per phone (optional)", "usage_limit_per_phone",
              "Blank = unlimited. Example: 1 = once per customer.")}
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <ToggleField
              label="Coupon on" checked={draft.active} disabled={busy}
              onChange={(v) => setD({ active: v })}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button" disabled={busy}
              className="products-action"
              style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
              onClick={saveCoupon}
            >
              {editingId === "new" ? "Create coupon" : "Save coupon"}
            </button>
            <button type="button" className={smallButtonClass} disabled={busy}
              onClick={() => { setEditingId(null); setFormErrors([]); }}>
              Cancel
            </button>
          </div>
          <p className={hintClass}>
            After adding your first coupon (or switching the last one
            off), press “Publish catalogue now” above
            so the app shows or hides the voucher field. The code
            itself is never published.
          </p>
        </div>
      )}
    </Section>
  );
}

// ---- App Content (Malik 2026-12-19: moved from Settings) ------------------
// Standalone merchandising editor: loads GET /api/customer-app/settings
// and saves ONLY { merchandising: ... } (the server partial-patches, so
// true settings are never touched from here — and the Settings save
// never sends merchandising, so the two homes cannot overwrite each
// other). Publish button above completes the workflow on this page.
export function AppContentSection() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [saveErrors, setSaveErrors] = useState([]);
  const [merchandising, setMerchandisingState] = useState(emptyMerchandising);
  // Delivery charges live here (their one home — removed from
  // Settings). Loaded from the same settings GET; saved alone via
  // buildDeliverySettingsPayload (server partial-patch).
  const [delivery, setDelivery] = useState(() => parseDeliverySettings(null));
  const [deliverySaving, setDeliverySaving] = useState(false);
  const [deliveryErrors, setDeliveryErrors] = useState([]);
  const [categoryNames, setCategoryNames] = useState([]);
  const [newCategoryOrderName, setNewCategoryOrderName] = useState("");

  const setMerchandising = (patch) => setMerchandisingState((s) => ({
    ...s, ...patch,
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

  useEffect(() => {
    let cancelled = false;
    axios.get("/api/customer-app/settings")
      .then(({ data }) => {
        if (cancelled) return;
        setMerchandisingState(parseMerchandising(data?.merchandising));
        setDelivery(parseDeliverySettings(data));
        setLoadError(null);
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(apiErrorMessages(err, "Could not load app content.")[0]);
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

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

  const saveDelivery = async () => {
    if (deliverySaving) return;
    setDeliverySaving(true);
    setDeliveryErrors([]);
    try {
      const { data } = await axios.put("/api/customer-app/settings",
        buildDeliverySettingsPayload(delivery));
      setDelivery(parseDeliverySettings(data));
      toast.success("Delivery charges saved — publish the catalogue so the app shows them.");
      window.dispatchEvent(new CustomEvent("customer-app-settings-changed"));
    } catch (err) {
      const messages = apiErrorMessages(err, "Could not save delivery charges.");
      setDeliveryErrors(messages);
      messages.forEach((m) => toast.error(m));
    } finally {
      setDeliverySaving(false);
    }
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setSaveErrors([]);
    try {
      const { data } = await axios.put("/api/customer-app/settings", {
        merchandising: buildMerchandisingPayload(merchandising),
      });
      setMerchandisingState(parseMerchandising(data?.merchandising));
      toast.success("App content saved — publish the catalogue so the app shows it.");
    } catch (err) {
      const messages = apiErrorMessages(err, "Could not save app content.");
      setSaveErrors(messages);
      messages.forEach((m) => toast.error(m));
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <Section title="App Content — home screen banners & categories">
        <p className="text-sm text-gray-600 dark:text-slate-400">Loading app content…</p>
      </Section>
    );
  }
  if (loadError) {
    return (
      <Section title="App Content — home screen banners & categories">
        <p className="text-sm font-semibold text-rose-700 dark:text-rose-300" role="alert">
          {loadError}
        </p>
      </Section>
    );
  }

  return (
    <Section
      title="App Content — home screen banners & categories"
      note="What customers see first in the app: a short promise line, offer banners, and the order of category tiles. Everything is optional — leave it blank and the app shows none of it. Save app content below, then press “Publish catalogue now” so the app picks it up."
    >
      <PublishCatalogueRow />
      <datalist id="customer-app-category-names">
        {categoryNames.map((name) => (
          <option key={name} value={name} />
        ))}
      </datalist>

      {/* Delivery charges — their one home (moved from Settings).
          Save here, then Publish (top of tab) so the app shows them. */}
      <div className="rounded-2xl border border-gray-300 dark:border-slate-600 p-4 space-y-4">
        <div>
          <span className="settings-note-title">Delivery charges</span>
          <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
            What customers pay for home delivery. Save delivery charges,
            then press “Publish catalogue now” above so the app shows
            the new charges. Orders already placed keep the charges
            they were placed with.
          </p>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <NumberField
            label="Delivery fee (Rs.)"
            hint="Charged on delivery orders below the free-delivery amount."
            value={delivery.delivery_fee} min="0" step="1"
            disabled={deliverySaving}
            onChange={(v) => setDelivery((s) => ({ ...s, delivery_fee: v }))}
          />
          <NumberField
            label="Minimum order (Rs.)"
            hint="Smallest goods total for an order. Prescription-photo-only orders are exempt — the pharmacist builds those at the desk."
            value={delivery.min_order} min="0" step="1"
            disabled={deliverySaving}
            onChange={(v) => setDelivery((s) => ({ ...s, min_order: v }))}
          />
          <NumberField
            label="Free delivery above (Rs.)"
            hint="0 = delivery is never free."
            value={delivery.free_delivery_above} min="0" step="1"
            disabled={deliverySaving}
            onChange={(v) => setDelivery((s) => ({ ...s, free_delivery_above: v }))}
          />
        </div>
        {deliveryErrors.length > 0 && (
          <div className="rounded-lg border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 p-3" role="alert">
            <ul className="list-disc pl-5 text-sm text-rose-800 dark:text-rose-200">
              {deliveryErrors.map((m, i) => <li key={i}>{m}</li>)}
            </ul>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button" onClick={saveDelivery} disabled={deliverySaving}
            className="products-action"
            style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
          >
            <span>{deliverySaving ? "Saving…" : "Save delivery charges"}</span>
          </button>
          <span className="text-sm text-gray-600 dark:text-slate-400">
            Saving alone does not change the app — publish afterwards.
          </span>
        </div>
      </div>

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
        <div>
          <label className={labelClass} htmlFor="customer-app-pharmacist-hours">
            Pharmacist hours (optional)
          </label>
          <input
            id="customer-app-pharmacist-hours" type="text" maxLength={120}
            value={merchandising.pharmacist_hours || ""}
            placeholder="e.g. Pharmacist available 9am – 11pm"
            onChange={(e) => setMerchandising({ pharmacist_hours: e.target.value })}
            className={inputClass}
          />
          <p className={hintClass}>
            Shown in the app so customers know when a pharmacist
            can review prescriptions. Blank shows nothing.
          </p>
        </div>
        <div className="sm:col-span-2">
          <label className={labelClass} htmlFor="customer-app-google-review-url">
            Google review link (optional)
          </label>
          <input
            id="customer-app-google-review-url" type="url" maxLength={500}
            value={merchandising.google_review_url || ""}
            placeholder="Paste your shop's Google review link, e.g. https://g.page/…"
            onChange={(e) => setMerchandising({ google_review_url: e.target.value })}
            className={inputClass}
          />
          <p className={hintClass}>
            Your own Google Business / Google Maps review link.
            After an order is delivered or collected, the app
            invites the customer to review City Pharmacy on
            Google. Leave blank and the app never asks. Only
            Google links are accepted.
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
            className="products-action"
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
                <span className="text-sm font-bold text-gray-600 dark:text-slate-400 w-6">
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
              className="products-action"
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
          {saveErrors.length > 0 && (
        <div className="rounded-2xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 p-4" role="alert">
          <p className="text-sm font-bold text-rose-800 dark:text-rose-200">
            App content could not be saved:
          </p>
          <ul className="mt-1 list-disc pl-5 text-sm text-rose-800 dark:text-rose-200">
            {saveErrors.map((m, i) => <li key={i}>{m}</li>)}
          </ul>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button" onClick={save} disabled={saving}
          className="products-action"
          style={{ backgroundColor: CUSTOMER_APP_GREEN, color: "#fff" }}
        >
          <span>{saving ? "Saving…" : "Save app content"}</span>
        </button>
        <span className="text-sm text-gray-600 dark:text-slate-400">
          Saving alone does not change the app — publish the catalogue
          afterwards (button at the top of this tab).
        </span>
      </div>
    </Section>
  );
}
