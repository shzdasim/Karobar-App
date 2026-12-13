// resources/js/components/settings/LoyaltySetting.jsx
// Loyalty points settings — lives in the Sales & POS tab (Setting.jsx owns
// load/save; this component only edits `form`). Fields map 1:1 to the
// loyalty_* settings keys. When loyalty is off, no loyalty UI appears on
// the POS, sale forms, customer page or reports — the fields below stay
// editable so the scheme can be configured before switching it on.
import React, { useEffect, useState } from "react";
import axios from "axios";
import { GiftIcon } from "@heroicons/react/24/solid";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";
import {
  DEFAULT_LOYALTY_WHATSAPP_TEMPLATE,
  fillLoyaltyTemplate,
  parseExcludedCategoryIds,
} from "@/utils/loyalty.js";

const inputClass =
  "w-full h-9 border rounded-lg px-2.5 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100 disabled:opacity-50";
const labelClass =
  "block text-xs font-bold text-gray-700 dark:text-slate-300 mb-1";
const hintClass = "mt-1 text-[11px] leading-snug text-gray-500 dark:text-slate-400";

function NumberField({ label, hint, name, value, onChange, disabled, min, max, step }) {
  return (
    <div>
      <label className={labelClass} htmlFor={`loyalty-${name}`}>{label}</label>
      <input
        id={`loyalty-${name}`}
        type="number"
        inputMode="decimal"
        name={name}
        value={value ?? ""}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(e) => onChange(name, e.target.value)}
        className={inputClass}
      />
      {hint && <p className={hintClass}>{hint}</p>}
    </div>
  );
}

export default function LoyaltySetting({ form, setForm, disableInputs }) {
  const [categories, setCategories] = useState([]);
  const [categoriesError, setCategoriesError] = useState(false);

  useEffect(() => {
    let cancelled = false;
    axios
      .get("/api/categories")
      .then(({ data }) => {
        if (cancelled) return;
        const list = Array.isArray(data) ? data : data?.data || [];
        setCategories(list.filter((c) => c && c.id !== undefined));
      })
      .catch(() => {
        if (!cancelled) setCategoriesError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const set = (name, value) => setForm((s) => ({ ...s, [name]: value }));
  const enabled = Boolean(form.loyalty_enabled);
  const excludedIds = parseExcludedCategoryIds(form.loyalty_excluded_category_ids);

  const toggleCategory = (id) => {
    const next = excludedIds.includes(id)
      ? excludedIds.filter((v) => v !== id)
      : [...excludedIds, id];
    set("loyalty_excluded_category_ids", next);
  };

  const preview = fillLoyaltyTemplate(
    form.loyalty_whatsapp_template || DEFAULT_LOYALTY_WHATSAPP_TEMPLATE,
    {
      name: "Ahmed Khan",
      balance: 250,
      value: 250 * (Number(form.loyalty_point_value) || 0),
      shop: form.store_name || "our shop",
    }
  );

  return (
    <div className="settings-panel" data-loyalty-settings>
      <div className="settings-body space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="p-2.5 rounded-xl bg-amber-500/15 text-amber-600 dark:text-amber-300 shrink-0">
              <GiftIcon className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-bold text-gray-900 dark:text-slate-100">
                Loyalty Points
              </h3>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Named customers earn points on sales and redeem them for a
                rupee discount at the counter. Redeemed points reduce the
                amount due — they are never counted as cash received.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span className="text-xs font-bold text-gray-700 dark:text-slate-300">
              {enabled ? "On" : "Off"}
            </span>
            <ClinicalToggle
              checked={enabled}
              disabled={disableInputs}
              label="Enable loyalty points"
              onChange={(v) => set("loyalty_enabled", v)}
            />
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
          <NumberField
            label="Earn: 1 point per Rs."
            hint="Customer earns 1 point for every this many rupees spent."
            name="loyalty_earn_rs_per_point"
            value={form.loyalty_earn_rs_per_point}
            onChange={set}
            disabled={disableInputs}
            min="1"
            step="1"
          />
          <NumberField
            label="Point value (Rs.)"
            hint="Rupees one point is worth when redeemed."
            name="loyalty_point_value"
            value={form.loyalty_point_value}
            onChange={set}
            disabled={disableInputs}
            min="0"
            step="0.25"
          />
          <NumberField
            label="Points expire after (months)"
            hint="0 = points never expire."
            name="loyalty_expiry_months"
            value={form.loyalty_expiry_months}
            onChange={set}
            disabled={disableInputs}
            min="0"
            step="1"
          />
          <NumberField
            label="Minimum redeem (points)"
            hint="Smallest redemption allowed on one bill."
            name="loyalty_min_redeem_points"
            value={form.loyalty_min_redeem_points}
            onChange={set}
            disabled={disableInputs}
            min="0"
            step="1"
          />
          <NumberField
            label="Max redeem (% of bill)"
            hint="Points can cover at most this share of a bill."
            name="loyalty_max_redeem_percent"
            value={form.loyalty_max_redeem_percent}
            onChange={set}
            disabled={disableInputs}
            min="0"
            max="100"
            step="1"
          />
          <div>
            <span className={labelClass}>Controlled / Rx items</span>
            <div className="flex items-center gap-2 h-9">
              <ClinicalToggle
                checked={Boolean(form.loyalty_exclude_controlled)}
                disabled={disableInputs}
                label="Exclude controlled items from earning points"
                onChange={(v) => set("loyalty_exclude_controlled", v)}
              />
              <span className="text-xs font-semibold text-gray-700 dark:text-slate-300">
                Exclude from earning
              </span>
            </div>
            <p className={hintClass}>
              Controlled / prescription items earn no points.
            </p>
          </div>
        </div>

        <div>
          <span className={labelClass}>Excluded categories (earn no points)</span>
          {categoriesError ? (
            <p className={hintClass}>
              Categories could not be loaded — excluded category ids are kept
              as saved{excludedIds.length ? ` (${excludedIds.join(", ")})` : ""}.
            </p>
          ) : categories.length === 0 ? (
            <p className={hintClass}>No categories found.</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {categories.map((c) => {
                const id = Number(c.id);
                const active = excludedIds.includes(id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    disabled={disableInputs}
                    aria-pressed={active}
                    onClick={() => toggleCategory(id)}
                    className={`px-2.5 py-1 rounded-full text-xs font-semibold border transition-colors disabled:opacity-50 ${
                      active
                        ? "bg-red-500 border-red-500 text-white"
                        : "bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-700 dark:text-slate-300 hover:border-red-400"
                    }`}
                    title={active ? "Excluded — click to include" : "Click to exclude"}
                  >
                    {c.name || `Category #${c.id}`}
                  </button>
                );
              })}
            </div>
          )}
          <p className={hintClass}>
            Selected categories earn no points (red = excluded).
          </p>
        </div>

        <div>
          <label className={labelClass} htmlFor="loyalty-whatsapp-template">
            WhatsApp message template
          </label>
          <textarea
            id="loyalty-whatsapp-template"
            name="loyalty_whatsapp_template"
            rows={3}
            disabled={disableInputs}
            value={form.loyalty_whatsapp_template ?? ""}
            placeholder={DEFAULT_LOYALTY_WHATSAPP_TEMPLATE}
            onChange={(e) => set("loyalty_whatsapp_template", e.target.value)}
            className="w-full border rounded-lg px-2.5 py-2 text-sm bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100 disabled:opacity-50"
          />
          <p className={hintClass}>
            Staff send this from the customer page (opens WhatsApp prefilled —
            nothing is sent automatically). Placeholders: {"{name}"}{" "}
            {"{balance}"} {"{value}"} {"{shop}"}.
          </p>
          <p className="mt-1.5 text-xs rounded-lg bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 px-2.5 py-2 text-emerald-900 dark:text-emerald-100">
            {preview}
          </p>
        </div>
      </div>
    </div>
  );
}
