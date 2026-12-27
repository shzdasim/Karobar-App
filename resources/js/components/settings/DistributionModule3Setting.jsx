import React from "react";
import { Link } from "react-router-dom";
import { IconTruck as TruckIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";

// Settings → Distribution (Module 3, Malik decisions 2026-12-27):
// gatepass / supply board and schemes & rates. Defaults: cartons and
// freight Warn, challan print A4 x2 + thermal x1, scheme approval
// OFF, rest-bonus carry forward, late-discount approval ON. Stock
// always deducts on the invoice; a gatepass never re-deducts.
export default function DistributionModule3Setting({ form, setForm, disableInputs }) {
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));
  const inputCls = "g-input w-full py-2 text-sm";
  const labelCls = "block text-sm font-medium mb-1";
  const hintCls = "text-xs text-gray-500 dark:text-slate-400 mt-1";

  const ToggleRow = ({ field, title, hint }) => (
    <div className="flex items-start justify-between gap-3">
      <div>
        <p className="text-sm font-medium">{title}</p>
        <p className={hintCls}>{hint}</p>
      </div>
      <div className="flex items-center gap-2 shrink-0">
        <span className="text-xs font-bold">{form[field] ? "On" : "Off"}</span>
        <ClinicalToggle
          checked={Boolean(form[field])}
          disabled={disableInputs}
          label={title}
          onChange={(v) => set(field, v)}
        />
      </div>
    </div>
  );

  const ModeSelect = ({ field, title, hint }) => (
    <div>
      <label className={labelCls} htmlFor={field.replaceAll("_", "-")}>
        {title}
      </label>
      <select
        id={field.replaceAll("_", "-")}
        className={inputCls}
        disabled={disableInputs}
        value={form[field] || "warn"}
        onChange={(e) => set(field, e.target.value)}
      >
        <option value="off">Off — do not check</option>
        <option value="warn">Warn — show warning, still allow</option>
        <option value="enforce">Enforce — block until filled</option>
      </select>
      <p className={hintCls}>{hint}</p>
    </div>
  );

  return (
    <div data-distribution-module3-setting className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-5">
      <div className="flex gap-2.5">
        <span className="p-2 rounded-[5px] bg-[#0e7490] text-white h-fit">
          <TruckIcon className="w-5 h-5" aria-hidden="true" />
        </span>
        <div>
          <h4 className="text-sm font-bold">Distribution — Supply / Gatepass & Schemes</h4>
          <p className="text-xs text-gray-600 dark:text-slate-300">
            Stock always deducts on the invoice — a gatepass never
            deducts again. One scheme per line unless marked combinable.
            Rate order: customer, then customer type, then company,
            then default rate.
          </p>
        </div>
      </div>

      <section className="space-y-3" aria-label="Gatepass settings">
        <h5 className="text-sm font-bold">Supply / Gatepass</h5>
        <ToggleRow
          field="distribution_gatepass_enabled"
          title="Supply / Gatepass"
          hint="Gatepass, packing, supply board, load sheet and challan printing."
        />
        <div className="grid md:grid-cols-2 gap-3">
          <ModeSelect
            field="distribution_gatepass_cartons_mode"
            title="Carton count before gatepass issue"
            hint="Checked when the gatepass is issued, before goods go out."
          />
          <ModeSelect
            field="distribution_gatepass_freight_mode"
            title="Transporter + builty before gatepass issue"
            hint="Freight details checked when the gatepass is issued."
          />
          <div>
            <label className={labelCls} htmlFor="distribution-gatepass-number-prefix">
              Gatepass number prefix
            </label>
            <input
              id="distribution-gatepass-number-prefix"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_gatepass_number_prefix ?? "GP"}
              onChange={(e) => set("distribution_gatepass_number_prefix", e.target.value)}
            />
            <p className={hintCls}>For example GP gives GP-2026-00001.</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="distribution-gatepass-number-next">
              Gatepass next number
            </label>
            <input
              id="distribution-gatepass-number-next"
              type="number" min="1"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_gatepass_number_next ?? 1}
              onChange={(e) => set("distribution_gatepass_number_next", e.target.value)}
            />
            <p className={hintCls}>The system also skips numbers already used.</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="distribution-gatepass-print-a4-copies">
              Challan A4 print copies
            </label>
            <input
              id="distribution-gatepass-print-a4-copies"
              type="number" min="0" max="10"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_gatepass_print_a4_copies ?? 2}
              onChange={(e) => set("distribution_gatepass_print_a4_copies", e.target.value)}
            />
            <p className={hintCls}>Default 2 — one for customer, one for shop.</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="distribution-gatepass-print-thermal-copies">
              Challan thermal print copies
            </label>
            <input
              id="distribution-gatepass-print-thermal-copies"
              type="number" min="0" max="10"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_gatepass_print_thermal_copies ?? 1}
              onChange={(e) => set("distribution_gatepass_print_thermal_copies", e.target.value)}
            />
            <p className={hintCls}>Default 1 thermal copy.</p>
          </div>
        </div>
      </section>

      <section className="space-y-3" aria-label="Scheme settings">
        <h5 className="text-sm font-bold">Schemes & Rates</h5>
        <ToggleRow
          field="distribution_schemes_enabled"
          title="Schemes & Rates"
          hint="Bonus, percent, rupees-off and special-rate declarations."
        />
        <ToggleRow
          field="distribution_scheme_auto_apply"
          title="Apply scheme automatically on invoice"
          hint="Scheme applies when the distribution invoice is saved. Bonus units go at Rs 0 and deduct stock once."
        />
        <ToggleRow
          field="distribution_scheme_approval_required"
          title="Manager approval before a scheme goes live"
          hint="Off: a declared scheme works at once. On: it waits as draft until approved."
        />
        <div className="grid md:grid-cols-2 gap-3">
          <div>
            <label className={labelCls} htmlFor="distribution-scheme-manual-override-permission">
              Manual rate override permission
            </label>
            <input
              id="distribution-scheme-manual-override-permission"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_scheme_manual_override_permission ?? "schemes.manual-override"}
              onChange={(e) => set("distribution_scheme_manual_override_permission", e.target.value)}
            />
            <p className={hintCls}>Only users with this permission can type a manual rate over a scheme rate. Every override is recorded.</p>
          </div>
          <div>
            <label className={labelCls} htmlFor="distribution-scheme-rest-end-rule">
              Rest-bonus at scheme end
            </label>
            <select
              id="distribution-scheme-rest-end-rule"
              className={inputCls}
              disabled={disableInputs}
              value={form.distribution_scheme_rest_end_rule || "carry_forward"}
              onChange={(e) => set("distribution_scheme_rest_end_rule", e.target.value)}
            >
              <option value="carry_forward">Carry forward to next scheme</option>
              <option value="expire">Expire (progress cleared)</option>
              <option value="give_discount">Give as discount credit</option>
            </select>
            <p className={hintCls}>What happens to leftover progress, like 5 of 10 packs, when a scheme ends.</p>
          </div>
        </div>
        <ToggleRow
          field="distribution_late_discount_approval_required"
          title="Manager approval before late discount posts"
          hint="On: late discount waits for approval. The credit posts once; the old invoice never changes."
        />
      </section>

      <p className="text-xs text-gray-600 dark:text-slate-300">
        Open{" "}
        <Link to="/distribution/supply" className="underline font-semibold">Supply / Gatepass</Link>{" "}
        or <Link to="/distribution/schemes" className="underline font-semibold">Schemes & Rates</Link>{" "}
        from the sidebar.
      </p>
    </div>
  );
}
