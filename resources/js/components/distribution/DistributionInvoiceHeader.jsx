import React from "react";
import { IconAlertTriangle } from "@tabler/icons-react";
import { licenceStatus, licenceWarningText } from "./licenceStatus.js";
import { townAreas } from "./useDistribution.js";

// Distribution header additions on the wholesale invoice form: Town / Area /
// Salesman snapshot selects (auto-filled from the customer, editable) plus
// the licence warning banner. Warn mode never blocks billing; Enforce mode
// warns here and the server asks for a manager PIN on save. Product entry
// is untouched — this only renders above the existing line items.

const labelCls =
  "block text-[9.5px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-0.5";
const selectCls =
  "w-full h-7 border border-gray-300 dark:border-slate-600 rounded-[5px] px-2 text-xs bg-white dark:bg-slate-700 text-gray-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-[#0E7490]";

export default function DistributionInvoiceHeader({
  customer,
  value,
  onChange,
  towns,
  salesmen,
  medReps = [],
  doctors = [],
  licenceMode,
  warnDays,
  doctorLabel,
  // Design D: the wholesale form shows the licence/NTN warning as a
  // one-line expandable chip in its Payment card instead of this banner.
  showLicenceWarning = true,
}) {
  const selectedTown = (towns || []).find(
    (t) => String(t.id) === String(value.distribution_town_id)
  );
  const areas = townAreas(selectedTown);
  const warning =
    customer && licenceMode !== "off"
      ? licenceWarningText(customer, { warnDays, doctorLabel })
      : null;
  const status = customer
    ? licenceStatus(customer, { warnDays, doctorLabel }).status
    : null;

  return (
    <div data-distribution-invoice-header className="space-y-2">
      {showLicenceWarning && warning && (
        <div
          role="alert"
          className={`px-3 py-2 rounded-[5px] border text-[11px] leading-snug ${
            status === "expired" || status === "missing"
              ? "bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800 text-rose-900 dark:text-rose-200"
              : "bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-200"
          }`}
        >
          <span className="inline-flex items-start gap-1.5">
            <IconAlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              <strong>Licence warning:</strong> {warning}{" "}
              {licenceMode === "enforce" ? (
                <>
                  Settings → Sales is set to <strong>Enforce</strong> — saving
                  will ask for a manager PIN.
                </>
              ) : (
                <>
                  Billing is <strong>not blocked</strong> — Settings → Sales
                  is set to <strong>Warn</strong>. Ask the customer for the
                  renewed licence copy.
                </>
              )}
            </span>
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <div>
          <label htmlFor="distribution-invoice-town" className={labelCls}>
            Town
          </label>
          <select
            id="distribution-invoice-town"
            name="distribution_town_id"
            value={value.distribution_town_id ?? ""}
            onChange={(e) => {
              const town = (towns || []).find((t) => String(t.id) === e.target.value);
              const patch = { distribution_town_id: e.target.value };
              if (!townAreas(town).some((a) => String(a.id) === String(value.distribution_area_id))) {
                patch.distribution_area_id = "";
              }
              onChange(patch);
            }}
            className={selectCls}
          >
            <option value="">Select town (optional)</option>
            {(towns || []).map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
          <p className="mt-0.5 text-[10px] text-gray-400 dark:text-gray-500">
            Auto from customer
            {selectedTown && (
              <> · Block/Zone: {[selectedTown.zone_name, selectedTown.block_name].filter(Boolean).join(" › ") || "Unassigned"}</>
            )}
          </p>
        </div>
        <div>
          <label htmlFor="distribution-invoice-area" className={labelCls}>
            Area
          </label>
          <select
            id="distribution-invoice-area"
            name="distribution_area_id"
            value={value.distribution_area_id ?? ""}
            onChange={(e) => onChange({ distribution_area_id: e.target.value })}
            className={selectCls}
          >
            <option value="">
              {customer?.area_name && !value.distribution_area_id
                ? `${customer.area_name} (from customer)`
                : "Select area (optional)"}
            </option>
            {areas.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <p className="mt-0.5 text-[10px] text-gray-400 dark:text-gray-500">Auto from customer</p>
        </div>
        <div>
          <label htmlFor="distribution-invoice-salesman" className={labelCls}>
            Salesman
          </label>
          <select
            id="distribution-invoice-salesman"
            name="distribution_salesman_id"
            value={value.distribution_salesman_id ?? ""}
            onChange={(e) => onChange({ distribution_salesman_id: e.target.value })}
            className={selectCls}
          >
            <option value="">Select salesman (optional)</option>
            {(salesmen || []).map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <p className="mt-0.5 text-[10px] text-gray-400 dark:text-gray-500">
            Remembered on this invoice
          </p>
        </div>
      </div>

      {/* Med Rep / Doctor tags (proposal row 3): optional unless
          Settings > Distribution requires them. Product entry and the
          product search modal are untouched. */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <div>
          <label htmlFor="distribution-invoice-med-rep" className={labelCls}>
            Med Rep
          </label>
          <select
            id="distribution-invoice-med-rep"
            name="distribution_med_rep_id"
            value={value.distribution_med_rep_id ?? ""}
            onChange={(e) => onChange({ distribution_med_rep_id: e.target.value })}
            className={selectCls}
          >
            <option value="">Select med rep (optional)</option>
            {(medReps || []).map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}{r.company_name ? ` — ${r.company_name}` : ""}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor="distribution-invoice-doctor" className={labelCls}>
            Doctor
          </label>
          <select
            id="distribution-invoice-doctor"
            name="distribution_doctor_id"
            value={value.distribution_doctor_id ?? ""}
            onChange={(e) => onChange({ distribution_doctor_id: e.target.value })}
            className={selectCls}
          >
            <option value="">Select doctor (optional)</option>
            {(doctors || []).map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}{d.clinic ? ` — ${d.clinic}` : ""}
              </option>
            ))}
          </select>
        </div>
      </div>
    </div>
  );
}
