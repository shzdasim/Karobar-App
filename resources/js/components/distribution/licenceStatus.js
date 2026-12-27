// Distribution Module 1 — pure helpers for customer licence/registration
// status, completeness, document validation and distribution context
// normalisation. No React, no network: unit-tested in
// tests/Frontend/distributionCustomerInvoice.test.mjs.

// Customer types are editable labels in Settings; the label itself is the
// stored value (matches the shell/backend customer_types list of labels).
export const DEFAULT_CUSTOMER_TYPES = [
  "Retail Pharmacy",
  "Wholesale",
  "Doctor",
  "Institute / Hospital",
  "Distributor",
  "Stockist",
].map((label) => ({ value: label, label }));

export const DEFAULT_DOCTOR_LABEL = "PMDC Registration";
export const DEFAULT_WARN_DAYS = 30;
export const DOCUMENT_MAX_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_ACCEPT = ".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf";

const truthy = (v) => v === true || v === 1 || v === "1" || v === "true";
const falsy = (v) => v === false || v === 0 || v === "0" || v === "false";

/** Normalise customer_types from settings/context: strings or {value,label}. */
export function normalizeCustomerTypes(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      out.push({ value: item.trim(), label: item.trim() });
    } else if (item && typeof item === "object") {
      const label = String(item.label || item.name || item.value || "").trim();
      const value = String(item.value || item.key || slugifyType(label)).trim();
      if (label && value) out.push({ value, label });
    }
  }
  return out.length ? out : [...DEFAULT_CUSTOMER_TYPES];
}

export function slugifyType(label) {
  return String(label || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function customerTypeLabel(value, types = DEFAULT_CUSTOMER_TYPES) {
  if (!value) return "";
  const found = (types || []).find((t) => String(t.value) === String(value));
  if (found) return found.label;
  return String(value)
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const typeHaystack = (customer) =>
  `${customer?.distribution_customer_type || ""} ${customer?.distribution_customer_type_label || ""}`.toLowerCase();

export function isDoctorType(customerOrValue) {
  const hay =
    typeof customerOrValue === "string"
      ? customerOrValue.toLowerCase()
      : typeHaystack(customerOrValue);
  return /doctor|pmdc|clinic|physician/.test(hay);
}

export function isInstituteType(customerOrValue) {
  const hay =
    typeof customerOrValue === "string"
      ? customerOrValue.toLowerCase()
      : typeHaystack(customerOrValue);
  return /institute|hospital/.test(hay);
}

/**
 * The primary licence/registration identity for a customer, type-aware:
 * doctor -> registration (label from Settings, default PMDC),
 * institute -> institute pharmacy licence, everyone else -> drug licence.
 */
export function licenceInfoForCustomer(customer, { doctorLabel } = {}) {
  const c = customer || {};
  if (isDoctorType(c)) {
    return {
      kind: "registration",
      label: doctorLabel || DEFAULT_DOCTOR_LABEL,
      shortLabel: (doctorLabel || DEFAULT_DOCTOR_LABEL).split(/\s+/)[0] || "Registration",
      number: c.registration_no || "",
      expiry: c.registration_expiry || "",
    };
  }
  if (isInstituteType(c)) {
    return {
      kind: "drug",
      label: "Institute Pharmacy Licence",
      shortLabel: "Licence",
      number: c.drug_licence_no || "",
      expiry: c.drug_licence_expiry || "",
    };
  }
  return {
    kind: "drug",
    label: "Drug Licence",
    shortLabel: "Licence",
    number: c.drug_licence_no || "",
    expiry: c.drug_licence_expiry || "",
  };
}

function startOfDay(d) {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

/**
 * Licence status for badges/banners.
 * missing: no licence/registration number on file.
 * expired: expiry date before today. expiring: within warnDays (incl. today).
 * valid: number on file and expiry beyond the warn window (or no expiry date
 * recorded — the number is on file, nothing says it lapses soon).
 */
export function licenceStatus(customer, { warnDays = DEFAULT_WARN_DAYS, today = new Date(), doctorLabel } = {}) {
  const info = licenceInfoForCustomer(customer, { doctorLabel });
  const warn = Number.isFinite(Number(warnDays)) && Number(warnDays) >= 0 ? Number(warnDays) : DEFAULT_WARN_DAYS;
  const expiry = info.expiry ? String(info.expiry).slice(0, 10) : "";
  let daysLeft = null;
  if (expiry) {
    const exp = startOfDay(`${expiry}T00:00:00`);
    if (!Number.isNaN(exp.getTime())) {
      daysLeft = Math.round((exp - startOfDay(today)) / 86400000);
    }
  }

  let status;
  if (!String(info.number || "").trim()) status = "missing";
  else if (daysLeft !== null && daysLeft < 0) status = "expired";
  else if (daysLeft !== null && daysLeft <= warn) status = "expiring";
  else status = "valid";

  const badgeLabel =
    status === "missing"
      ? `${info.shortLabel} missing`
      : status === "expired"
        ? `${info.shortLabel} expired`
        : status === "expiring"
          ? daysLeft === 0
            ? `${info.shortLabel} expires today`
            : `${info.shortLabel} expires in ${daysLeft} day${daysLeft === 1 ? "" : "s"}`
          : `${info.shortLabel} valid`;

  return { ...info, expiry, daysLeft, status, badgeLabel, warnDays: warn };
}

/** Plain-words warning for the invoice banner; null when nothing to warn. */
export function licenceWarningText(customer, opts = {}) {
  if (!customer) return null;
  const s = licenceStatus(customer, opts);
  const name = customer.name || "This customer";
  const parts = [];
  if (s.status === "missing") parts.push(`${name} has no ${s.label} number on file`);
  else if (s.status === "expired") parts.push(`${name} ${s.label.toLowerCase()} expired on ${s.expiry}`);
  else if (s.status === "expiring")
    parts.push(
      s.daysLeft === 0
        ? `${name} ${s.label.toLowerCase()} expires today (${s.expiry})`
        : `${name} ${s.label.toLowerCase()} expires in ${s.daysLeft} day${s.daysLeft === 1 ? "" : "s"} (${s.expiry})`
    );
  if (!String(customer.tax_number || "").trim()) parts.push("NTN is missing");
  return parts.length ? parts.join(". ") + "." : null;
}

/**
 * Completeness over the distribution identity fields for the customer's
 * type. Shows what is missing; never blocks saving.
 */
export function distributionCompleteness(form, { doctorLabel } = {}) {
  const f = form || {};
  const doctor = isDoctorType(f);
  const institute = isInstituteType(f);
  const fields = [
    ["Customer type", f.distribution_customer_type],
    [doctor ? "Specialisation" : institute ? "Contact person" : "Proprietor / owner name",
      doctor ? f.specialisation : institute ? f.contact_person : f.proprietor_name],
    ["Full address", f.address],
    ["Town", f.town_id],
    ["Mobile number", f.mobile || f.phone],
    [doctor ? `${doctorLabel || DEFAULT_DOCTOR_LABEL} number` : "Licence number",
      doctor ? f.registration_no : f.drug_licence_no],
    [doctor ? "Registration expiry date" : "Licence expiry date",
      doctor ? f.registration_expiry : f.drug_licence_expiry],
    ["NTN", f.tax_number],
    ["Salesman", f.distribution_salesman_id],
  ];
  const missing = fields.filter(([, v]) => v === null || v === undefined || String(v).trim() === "").map(([label]) => label);
  const total = fields.length;
  const filled = total - missing.length;
  return { percent: total ? Math.round((filled / total) * 100) : 100, missing, filled, total };
}

/** Client-side document check: JPG/PNG/PDF, max 10 MB. Returns error or null. */
export function validateDocumentFile(file) {
  if (!file) return "Choose a file first.";
  const name = String(file.name || "").toLowerCase();
  const type = String(file.type || "").toLowerCase();
  const okType =
    ["image/jpeg", "image/png", "application/pdf"].includes(type) ||
    /\.(jpe?g|png|pdf)$/.test(name);
  if (!okType) return "Only a photo (JPG/PNG) or PDF file can be uploaded.";
  if (Number(file.size || 0) > DOCUMENT_MAX_BYTES)
    return "This file is bigger than 10 MB. Please upload a smaller photo or PDF.";
  if (Number(file.size || 0) === 0) return "This file is empty.";
  return null;
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function documentSlotLabel(slot, customer, { doctorLabel } = {}) {
  if (slot === "ntn_certificate") return "NTN Certificate";
  if (isDoctorType(customer)) return `${doctorLabel || DEFAULT_DOCTOR_LABEL} Copy`;
  if (isInstituteType(customer)) return "Institute Licence Copy";
  return "Drug Licence Copy";
}

/** Snapshot fields copied from a customer onto a distribution invoice. */
export function distributionSnapshotFromCustomer(customer) {
  const c = customer || {};
  return {
    distribution_town_id: c.town_id ?? "",
    distribution_area_id: c.area_id ?? "",
    distribution_salesman_id: c.distribution_salesman_id ?? "",
  };
}

export function normalizeLicenceMode(raw) {
  const v = String(raw || "").toLowerCase();
  return ["off", "warn", "enforce"].includes(v) ? v : "warn";
}

/**
 * Merge distribution context from useSaleSystem() (shell agent) and/or
 * GET /api/distribution/context (backend agent), defensively: either may
 * be absent, and field spellings may vary while the slices land.
 */
export function normalizeDistributionContext(saleSystem = {}, contextResponse = null) {
  const ctx = contextResponse?.data && typeof contextResponse.data === "object" && !Array.isArray(contextResponse.data)
    ? contextResponse.data
    : contextResponse || {};
  const s = saleSystem || {};
  const dist = s.distribution && typeof s.distribution === "object" ? s.distribution : {};

  const businessModeRaw =
    s.businessMode || s.business_mode || dist.business_mode || dist.businessMode ||
    ctx.business_mode || ctx.businessMode || "";
  const businessMode = String(businessModeRaw || "").toLowerCase().replace(/[\s-]+/g, "_");
  const entitledRaw =
    s.distributionEntitled ?? s.distribution_entitled ?? dist.entitled ??
    ctx.distribution_entitled ?? ctx.entitled ?? ctx.addon_active;
  const entitled = entitledRaw === undefined || entitledRaw === null ? null : truthy(entitledRaw);

  let hasDistribution;
  if (typeof s.hasDistribution === "boolean") hasDistribution = s.hasDistribution;
  else if (typeof dist.has_distribution === "boolean") hasDistribution = dist.has_distribution;
  else if (typeof ctx.has_distribution === "boolean") hasDistribution = ctx.has_distribution;
  else if (businessMode) hasDistribution = ["distribution", "both", "retail_distribution", "retail_and_distribution"].includes(businessMode);
  else hasDistribution = false;
  // Entitlement is the paid gate: an explicit "not entitled" hides everything.
  if (entitled === false) hasDistribution = false;

  const licenceMode = normalizeLicenceMode(
    s.licenceMode || s.licence_mode || dist.licence_mode || ctx.licence_mode || ctx.license_mode
  );
  const warnDaysRaw = s.licenceWarnDays ?? dist.warn_days ?? ctx.warn_days ?? ctx.licence_warn_days;
  const warnDays = Number.isFinite(Number(warnDaysRaw)) && Number(warnDaysRaw) >= 0
    ? Number(warnDaysRaw)
    : DEFAULT_WARN_DAYS;

  const printRaw =
    ctx.print_licence_ntn ?? ctx.print_customer_licence_ntn ??
    ctx.print_licence_and_ntn ?? s.printLicenceNtn ?? dist.print_licence_ntn;
  const printLicenceNtn = printRaw === undefined || printRaw === null ? true : !falsy(printRaw);

  return {
    businessMode: businessMode || (hasDistribution ? "distribution" : "retail"),
    hasDistribution,
    distributionEntitled: entitled,
    licenceMode,
    warnDays,
    customerTypes: normalizeCustomerTypes(
      s.customerTypes || dist.customer_types || ctx.customer_types
    ),
    // Settings label may carry a trailing "No." ("PMDC Registration No.");
    // strip it so field labels can add "No."/"Copy" without doubling.
    doctorLabel: String(s.doctorLabel || dist.doctor_label || ctx.doctor_label || DEFAULT_DOCTOR_LABEL)
      .replace(/\s+No\.?$/i, "")
      .trim() || DEFAULT_DOCTOR_LABEL,
    printLicenceNtn,
  };
}

/** True when a save 422 is the licence/NTN Enforce block (manager PIN retry). */
export function isLicenceEnforceBlock(err) {
  const data = err?.response?.data || {};
  if (err?.response?.status !== 422) return false;
  if (
    data.requires_distribution_licence_override ||
    data.requires_licence_override ||
    data.requires_license_override ||
    data.requires_distribution_override ||
    data.requires_manager_pin
  )
    return true;
  const code = String(data.code || data.error_code || "").toLowerCase();
  if (/licen[cs]e|distribution/.test(code) && /override|enforce|pin/.test(code)) return true;
  const message = String(data.message || "").toLowerCase();
  return (
    /licen[cs]e|registration|ntn/.test(message) &&
    /manager pin|override|enforce/.test(message)
  );
}
