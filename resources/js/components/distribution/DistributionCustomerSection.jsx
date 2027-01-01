import React, { useMemo } from "react";
import { GlassInput } from "@/components/Glass.jsx";
import CustomerDocuments from "./CustomerDocuments.jsx";
import LicenceBadge from "./LicenceBadge.jsx";
import {
  distributionCompleteness,
  isDoctorType,
  isInstituteType,
} from "./licenceStatus.js";
import { townAreas, townDefaultSalesmanId } from "./useDistribution.js";

// Distribution identity section of the customer form (Module 1). Rendered
// only when the Distribution add-on is active; every field is optional and
// nothing here blocks saving. Sections change by Customer Type: pharmacy /
// wholesale / distributor / stockist -> drug licence, doctor -> registration
// (label from Settings), institute -> institute pharmacy licence.

const LICENCE_CATEGORIES = [
  { value: "", label: "Select category (optional)" },
  { value: "retail_sale", label: "Retail Sale" },
  { value: "wholesale", label: "Wholesale" },
  { value: "distributor", label: "Distributor" },
  { value: "institute_pharmacy", label: "Institute Pharmacy" },
];

const SUPPLY_DAYS = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];

const PRICE_LISTS = [
  { value: "", label: "Default price" },
  { value: "distribution", label: "Distribution price" },
  { value: "wholesale", label: "Wholesale price" },
  { value: "retail", label: "Retail price" },
];

const labelCls = "block text-xs font-semibold text-slate-700 dark:text-slate-200 mb-1";
const selectCls =
  "w-full h-[38px] px-2 text-xs rounded-[5px] border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-[#0E7490]";
const hintCls = "mt-1 text-[11px] leading-snug text-slate-500 dark:text-slate-400";
const sectionCls =
  "rounded-[5px] border border-slate-200 dark:border-slate-700 bg-white/60 dark:bg-slate-900/40 p-4 space-y-3";
const sectionTitleCls = "text-sm font-bold text-slate-900 dark:text-slate-100";
const sectionSubCls = "text-xs text-slate-500 dark:text-slate-400 mt-0.5";

function Field({ id, label, children, hint }) {
  return (
    <div>
      <label htmlFor={id} className={labelCls}>
        {label}
      </label>
      {children}
      {hint && <p className={hintCls}>{hint}</p>}
    </div>
  );
}

export default function DistributionCustomerSection({
  form,
  setForm,
  customerId,
  customerTypes,
  doctorLabel,
  warnDays,
  towns,
  salesmen,
  pendingDocuments,
  onPendingDocumentsChange,
}) {
  const set = (patch) => setForm((p) => ({ ...p, ...patch }));
  const doctor = isDoctorType(form);
  const institute = isInstituteType(form);

  const completeness = useMemo(
    () => distributionCompleteness(form, { doctorLabel }),
    [form, doctorLabel]
  );

  const selectedTown = (towns || []).find((t) => String(t.id) === String(form.town_id));
  const areas = townAreas(selectedTown);

  const onTownChange = (townId) => {
    const town = (towns || []).find((t) => String(t.id) === String(townId));
    const patch = { town_id: townId };
    // Area must belong to the new town; salesman auto-fills from the
    // town's default (still editable afterwards).
    if (!townAreas(town).some((a) => String(a.id) === String(form.area_id))) {
      patch.area_id = "";
      patch.area_name = "";
    }
    const defaultSalesman = townDefaultSalesmanId(town);
    if (defaultSalesman) patch.distribution_salesman_id = defaultSalesman;
    set(patch);
  };

  const categoryOptions = useMemo(() => {
    const current = form.drug_licence_category || "";
    if (current && !LICENCE_CATEGORIES.some((o) => o.value === current)) {
      return [...LICENCE_CATEGORIES, { value: current, label: current }];
    }
    return LICENCE_CATEGORIES;
  }, [form.drug_licence_category]);

  const priceListOptions = useMemo(() => {
    const current = form.price_list || "";
    if (current && !PRICE_LISTS.some((o) => o.value === current)) {
      return [...PRICE_LISTS, { value: current, label: current }];
    }
    return PRICE_LISTS;
  }, [form.price_list]);

  const textInput = (id, field, placeholder, extra = {}) => (
    <GlassInput
      id={id}
      name={field}
      type="text"
      autoCorrect="off"
      spellCheck={false}
      placeholder={placeholder}
      value={form[field] ?? ""}
      onChange={(e) => set({ [field]: e.target.value })}
      className="w-full h-[38px]"
      {...extra}
    />
  );

  return (
    <fieldset data-distribution-customer-section className="space-y-4">
      <div>
        <legend className="text-sm font-bold text-slate-800 dark:text-slate-100 border-b border-slate-200/70 dark:border-slate-700/70 pb-2 w-full">
          Distribution Customer Details
        </legend>
        <p className={sectionSubCls}>
          Licence, NTN and address details for distribution supply. All
          optional — empty fields never block saving or billing.
        </p>
      </div>

      {/* Completeness bar */}
      <div className="rounded-[5px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-3 py-2.5 flex flex-wrap items-center gap-3">
        <span className="text-xs font-bold text-slate-800 dark:text-slate-100 whitespace-nowrap">
          Customer details {completeness.percent}% complete
        </span>
        <div
          className="flex-1 min-w-[120px] h-2 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden"
          role="progressbar"
          aria-valuenow={completeness.percent}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Distribution customer details completeness"
        >
          <div
            className="h-full bg-[#0E7490] transition-all"
            style={{ width: `${completeness.percent}%` }}
          />
        </div>
        <span className="text-[11px] text-slate-500 dark:text-slate-400">
          {completeness.missing.length
            ? `Missing: ${completeness.missing.join(", ")}`
            : "All key details filled."}
        </span>
      </div>

      {/* Type + proprietor / specialisation */}
      <div className={sectionCls}>
        <div>
          <h3 className={sectionTitleCls}>Customer Type</h3>
          <p className={sectionSubCls}>The sections below change by type. Types are editable in Settings.</p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          <Field id="customer-distribution-type" label="Customer Type">
            <select
              id="customer-distribution-type"
              name="distribution_customer_type"
              value={form.distribution_customer_type || ""}
              onChange={(e) => set({ distribution_customer_type: e.target.value })}
              className={selectCls}
            >
              <option value="">Select type (optional)</option>
              {(customerTypes || []).map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
              {form.distribution_customer_type &&
                !(customerTypes || []).some((t) => t.value === form.distribution_customer_type) && (
                  <option value={form.distribution_customer_type}>
                    {form.distribution_customer_type}
                  </option>
                )}
            </select>
          </Field>
          {doctor ? (
            <Field id="customer-specialisation" label="Specialisation (optional)">
              {textInput("customer-specialisation", "specialisation", "e.g. Cardiologist, GP")}
            </Field>
          ) : (
            <Field
              id="customer-proprietor"
              label={institute ? "Authorised Person (optional)" : "Proprietor / Owner Name (optional)"}
            >
              {textInput("customer-proprietor", "proprietor_name", "Owner name")}
            </Field>
          )}
          <Field id="customer-mobile" label="Mobile Number">
            {textInput("customer-mobile", "mobile", "e.g. 0300-1234567", { type: "tel" })}
          </Field>
        </div>
      </div>

      {/* Address & contact */}
      <div className={sectionCls}>
        <div>
          <h3 className={sectionTitleCls}>Address &amp; Contact</h3>
          <p className={sectionSubCls}>Where supply goes, and who to call for order and recovery.</p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          <Field id="customer-landmark" label="Landmark / Near (optional)">
            {textInput("customer-landmark", "landmark", "e.g. Near main chowk")}
          </Field>
          <Field id="customer-town" label="Town">
            <select
              id="customer-town"
              name="town_id"
              value={form.town_id ?? ""}
              onChange={(e) => onTownChange(e.target.value)}
              className={selectCls}
            >
              <option value="">Select town (optional)</option>
              {(towns || []).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </Field>
          <Field id="customer-area" label="Area (optional)">
            {areas.length ? (
              <select
                id="customer-area"
                name="area_id"
                value={form.area_id ?? ""}
                onChange={(e) => {
                  const area = areas.find((a) => String(a.id) === e.target.value);
                  set({ area_id: e.target.value, area_name: area?.name || "" });
                }}
                className={selectCls}
              >
                <option value="">Select area (optional)</option>
                {areas.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            ) : (
              textInput("customer-area", "area_name", "Area name (optional)")
            )}
          </Field>
          <Field id="customer-route" label="Block / Zone (from town)"
            hint="Set on the town under Towns, Blocks & Zones — shown here, never typed twice.">
            <input id="customer-route" readOnly className={selectCls}
              value={[selectedTown?.zone_name, selectedTown?.block_name].filter(Boolean).join(" › ")
                || (form.town_id ? "Unassigned" : "Pick a town first")} />
          </Field>
          <Field id="customer-route-sequence" label="Route Sequence (optional)"
            hint="Visit order on the route: 1, 2, 3…">
            {textInput("customer-route-sequence", "route_sequence", "e.g. 5", { type: "number", min: "0" })}
          </Field>
          <Field id="customer-route-day" label="Route Day Override (optional)"
            hint="Leave empty to use the supply day / block route day.">
            <select id="customer-route-day" name="route_day" className={selectCls}
              value={form.route_day || ""}
              onChange={(e) => set({ route_day: e.target.value })}>
              {SUPPLY_DAYS.map((d) => (
                <option key={d || "none"} value={d}>{d || "Use supply day"}</option>
              ))}
            </select>
          </Field>
          <Field
            id="customer-contact-person"
            label={institute ? "Contact Person (purchase officer)" : "Contact Person (optional)"}
          >
            {textInput(
              "customer-contact-person",
              "contact_person",
              doctor ? "Clinic assistant" : "Manager / contact name"
            )}
          </Field>
          <Field id="customer-contact-mobile" label="Contact Mobile (optional)">
            {textInput("customer-contact-mobile", "contact_mobile", "e.g. 0300-1234567", { type: "tel" })}
          </Field>
        </div>
      </div>

      {/* Licence & tax — type-aware */}
      <div className={sectionCls}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className={sectionTitleCls}>
              {doctor
                ? `${doctorLabel} & Tax`
                : institute
                  ? "Licence & Tax — Institute / Hospital"
                  : "Licence & Tax"}
            </h3>
            <p className={sectionSubCls}>
              Needed for distribution sale records and company claims. All
              optional to save — warning only, billing never blocked unless
              Settings says Enforce.
            </p>
          </div>
          <LicenceBadge customer={form} warnDays={warnDays} doctorLabel={doctorLabel} />
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {doctor ? (
            <>
              <Field id="customer-registration-no" label={`${doctorLabel} No.`}>
                {textInput("customer-registration-no", "registration_no", `${doctorLabel} number`)}
              </Field>
              <Field id="customer-registration-expiry" label="Registration Expiry Date">
                <GlassInput
                  id="customer-registration-expiry"
                  name="registration_expiry"
                  type="date"
                  value={String(form.registration_expiry || "").slice(0, 10)}
                  onChange={(e) => set({ registration_expiry: e.target.value })}
                  className="w-full h-[38px]"
                />
              </Field>
            </>
          ) : (
            <>
              <Field
                id="customer-drug-licence-no"
                label={institute ? "Institute Pharmacy Licence No." : "Drug Licence No."}
              >
                {textInput("customer-drug-licence-no", "drug_licence_no", "Licence number")}
              </Field>
              <Field id="customer-drug-licence-category" label="Licence Category">
                <select
                  id="customer-drug-licence-category"
                  name="drug_licence_category"
                  value={form.drug_licence_category || ""}
                  onChange={(e) => set({ drug_licence_category: e.target.value })}
                  className={selectCls}
                >
                  {categoryOptions.map((o) => (
                    <option key={o.value || "none"} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field id="customer-drug-licence-expiry" label="Licence Expiry Date">
                <GlassInput
                  id="customer-drug-licence-expiry"
                  name="drug_licence_expiry"
                  type="date"
                  value={String(form.drug_licence_expiry || "").slice(0, 10)}
                  onChange={(e) => set({ drug_licence_expiry: e.target.value })}
                  className="w-full h-[38px]"
                />
              </Field>
            </>
          )}
          <Field
            id="customer-ntn"
            label="NTN"
            hint="Same NTN as the Tax ID above — edit either place."
          >
            <GlassInput
              id="customer-ntn"
              name="tax_number"
              type="text"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder="NTN number"
              value={form.tax_number ?? ""}
              onChange={(e) => set({ tax_number: e.target.value })}
              className="w-full h-[38px]"
            />
          </Field>
          <Field id="customer-strn" label="STRN / GST No. (optional)">
            {textInput("customer-strn", "strn", "Sales tax registration number")}
          </Field>
          <Field
            id="customer-cnic"
            label={doctor ? "CNIC" : "Proprietor CNIC (optional)"}
            hint="Never printed on the invoice."
          >
            {textInput("customer-cnic", "cnic", "00000-0000000-0")}
          </Field>
        </div>
      </div>

      {/* Documents */}
      <div className={sectionCls}>
        <div>
          <h3 className={sectionTitleCls}>
            Documents <span className="font-normal text-slate-500">(optional — never compulsory)</span>
          </h3>
          <p className={sectionSubCls}>
            Upload the licence copy if the customer gives it. Saving and
            billing never wait for a document. Files are saved with this
            customer, included in backup, and only users with permission can
            view them — never shared outside.
          </p>
        </div>
        <CustomerDocuments
          customerId={customerId}
          customer={form}
          doctorLabel={doctorLabel}
          pending={pendingDocuments}
          onPendingChange={onPendingDocumentsChange}
        />
      </div>

      {/* Distribution details */}
      <div className="rounded-[5px] border border-dashed border-[#0E7490]/50 bg-cyan-50/40 dark:bg-cyan-950/10 p-4 space-y-3">
        <div>
          <h3 className="text-sm font-bold text-[#0E7490] dark:text-cyan-300">Distribution details</h3>
          <p className={sectionSubCls}>Town-wise / salesman-wise reports and recovery sheets use these. Optional.</p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          <Field
            id="customer-salesman"
            label="Salesman"
            hint="Auto-filled from town; change if needed."
          >
            <select
              id="customer-salesman"
              name="distribution_salesman_id"
              value={form.distribution_salesman_id ?? ""}
              onChange={(e) => set({ distribution_salesman_id: e.target.value })}
              className={selectCls}
            >
              <option value="">Select salesman (optional)</option>
              {(salesmen || []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </Field>
          <Field id="customer-supply-day" label="Supply Day">
            <select
              id="customer-supply-day"
              name="supply_day"
              value={form.supply_day || ""}
              onChange={(e) => set({ supply_day: e.target.value })}
              className={selectCls}
            >
              {SUPPLY_DAYS.map((d) => (
                <option key={d || "none"} value={d}>
                  {d || "Select day (optional)"}
                </option>
              ))}
              {form.supply_day && !SUPPLY_DAYS.includes(form.supply_day) && (
                <option value={form.supply_day}>{form.supply_day}</option>
              )}
            </select>
          </Field>
          <Field id="customer-price-list" label="Price List">
            <select
              id="customer-price-list"
              name="price_list"
              value={form.price_list || ""}
              onChange={(e) => set({ price_list: e.target.value })}
              className={selectCls}
            >
              {priceListOptions.map((o) => (
                <option key={o.value || "default"} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </Field>
        </div>
      </div>
    </fieldset>
  );
}
