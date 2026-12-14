// Clinical checks (gap #6) — shared pure helpers for the sale screens,
// customer allergy profile and interaction-rule editor.
//
// Backend contract:
//   settings.clinical_check_mode: "off" | "warn" | "enforce" (default off)
//   GET/POST/PUT/DELETE /api/clinical/interaction-rules[/:id]
//   GET/PUT /api/customers/:id/allergies
//     { allergies: [{ allergen, allergen_type, severity, reaction, notes }] }
//   customer date_of_birth / pregnancy_status
//   product drug_class / pregnancy_warning / min_age_years / max_age_years
//   warn-mode sale response: clinical_warning { message, findings }
//   enforce-mode 422: { requires_clinical_override, clinical_findings, message }
//   override retry fields: clinical_override, clinical_override_reason,
//     clinical_override_pin, supervisor_password
//
// Coverage is deliberately honest: checks only see the interaction rules,
// drug classes and allergy profiles entered in this app. No warning does
// NOT mean a combination is safe.

export const CLINICAL_CHECK_MODES = ["off", "warn", "enforce"];

export const normalizeClinicalCheckMode = (value) =>
  CLINICAL_CHECK_MODES.includes(value) ? value : "off";

export const ALLERGEN_TYPES = [
  { value: "drug", label: "Drug / Medicine" },
  { value: "drug_class", label: "Drug Class" },
  { value: "food", label: "Food" },
  { value: "environment", label: "Environment" },
  { value: "other", label: "Other" },
];

export const ALLERGY_SEVERITIES = [
  { value: "mild", label: "Mild" },
  { value: "moderate", label: "Moderate" },
  { value: "severe", label: "Severe" },
];

export const PREGNANCY_STATUSES = [
  { value: "", label: "Not recorded" },
  { value: "not_pregnant", label: "Not pregnant" },
  { value: "pregnant", label: "Pregnant" },
  { value: "breastfeeding", label: "Breastfeeding" },
  { value: "unknown", label: "Unknown" },
];

export const INTERACTION_SEVERITIES = [
  { value: "minor", label: "Minor" },
  { value: "moderate", label: "Moderate" },
  { value: "major", label: "Major" },
  { value: "contraindicated", label: "Contraindicated" },
];

// Severity presentation: label + tailwind classes. Unknown severities fall
// back to a neutral "check" badge rather than hiding the finding.
export function clinicalSeverityMeta(severity) {
  const key = String(severity || "").trim().toLowerCase();
  switch (key) {
    case "contraindicated":
    case "critical":
    case "severe":
    case "life_threatening":
    case "anaphylaxis":
      return {
        key: key || "severe",
        label: key === "contraindicated" ? "CONTRAINDICATED" : "SEVERE",
        badgeClass:
          "bg-red-600 text-white dark:bg-red-500 dark:text-white",
        rowClass:
          "border-red-300 bg-red-50 dark:border-red-800 dark:bg-red-950/40",
      };
    case "major":
    case "high":
      return {
        key,
        label: "MAJOR",
        badgeClass:
          "bg-orange-600 text-white dark:bg-orange-500 dark:text-white",
        rowClass:
          "border-orange-300 bg-orange-50 dark:border-orange-800 dark:bg-orange-950/40",
      };
    case "moderate":
    case "medium":
      return {
        key: "moderate",
        label: "MODERATE",
        badgeClass:
          "bg-amber-400 text-amber-950 dark:bg-amber-500 dark:text-amber-950",
        rowClass:
          "border-amber-300 bg-amber-50 dark:border-amber-800 dark:bg-amber-950/40",
      };
    case "minor":
    case "low":
    case "mild":
      return {
        key: key === "mild" ? "mild" : "minor",
        label: key === "mild" ? "MILD" : "MINOR",
        badgeClass:
          "bg-sky-100 text-sky-800 dark:bg-sky-900/60 dark:text-sky-200",
        rowClass:
          "border-sky-200 bg-sky-50 dark:border-sky-800 dark:bg-sky-950/40",
      };
    default:
      return {
        key: key || "unknown",
        label: key ? key.replace(/_/g, " ").toUpperCase() : "CHECK",
        badgeClass:
          "bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100",
        rowClass:
          "border-slate-300 bg-slate-50 dark:border-slate-600 dark:bg-slate-800/60",
      };
  }
}

const asArray = (value) => {
  if (Array.isArray(value)) return value;
  if (Array.isArray(value?.data)) return value.data;
  if (Array.isArray(value?.findings)) return value.findings;
  if (Array.isArray(value?.clinical_findings)) return value.clinical_findings;
  if (Array.isArray(value?.allergies)) return value.allergies;
  if (Array.isArray(value?.rules)) return value.rules;
  return [];
};

// One finding, whatever shape the server used, rendered as
// { severity, title, detail } without inventing clinical facts.
export function normalizeClinicalFinding(finding, index = 0) {
  if (typeof finding === "string") {
    return { id: `finding-${index}`, severity: "", title: finding, detail: "" };
  }
  const f = finding || {};
  const products = asArray(f.products)
    .map((p) => (typeof p === "string" ? p : p?.name || p?.product_name || ""))
    .filter(Boolean);
  const title =
    f.title ||
    f.message ||
    f.description ||
    f.detail ||
    [f.product_name, f.allergen, f.drug_a, f.drug_b].filter(Boolean).join(" + ") ||
    "Clinical check finding";
  const detailParts = [
    f.detail && f.detail !== title ? f.detail : "",
    f.description && f.description !== title ? f.description : "",
    f.reaction ? `Recorded reaction: ${f.reaction}` : "",
    f.allergen && !String(title).includes(f.allergen)
      ? `Allergen: ${f.allergen}`
      : "",
    products.length ? `Products: ${products.join(", ")}` : "",
    f.type || f.kind || f.check_type
      ? `Check: ${String(f.type || f.kind || f.check_type).replace(/_/g, " ")}`
      : "",
  ].filter(Boolean);
  return {
    id: f.id ?? `finding-${index}`,
    severity: f.severity || f.level || "",
    title: String(title),
    detail: detailParts.join(" · "),
  };
}

export function normalizeClinicalFindings(data) {
  const raw =
    data?.clinical_findings ??
    data?.findings ??
    data?.clinical_warning?.findings ??
    [];
  return asArray(raw).map(normalizeClinicalFinding);
}

export const isClinicalOverrideBlock = (err) =>
  err?.response?.status === 422 &&
  Boolean(err?.response?.data?.requires_clinical_override);

// Warn-mode success payload -> one readable toast line (message + first
// findings). Returns "" when there is nothing to warn about.
export function clinicalWarningText(responseData) {
  const warning = responseData?.clinical_warning;
  if (!warning) return "";
  const findings = normalizeClinicalFindings(warning);
  const message =
    (typeof warning === "string" ? warning : warning.message) ||
    "Clinical check warning — review before handing over the medicines.";
  if (!findings.length) return message;
  const shown = findings
    .slice(0, 3)
    .map((f) => `[${clinicalSeverityMeta(f.severity).label}] ${f.title}`)
    .join("; ");
  const more = findings.length > 3 ? ` (+${findings.length - 3} more)` : "";
  return `${message} ${shown}${more}`;
}

// Manager override fields for the retry. Reason is required; PIN and/or
// supervisor password are only sent when actually entered.
export function buildClinicalOverrideFields({ reason, pin, supervisorPassword } = {}) {
  const fields = {
    clinical_override: true,
    clinical_override_reason: String(reason || "").trim(),
  };
  const cleanPin = String(pin || "").replace(/\D/g, "");
  if (cleanPin) fields.clinical_override_pin = cleanPin;
  if (supervisorPassword) fields.supervisor_password = supervisorPassword;
  return fields;
}

export const emptyAllergyRow = () => ({
  allergen: "",
  allergen_type: "drug",
  severity: "moderate",
  reaction: "",
  notes: "",
});

export function normalizeAllergyRow(row) {
  const r = row || {};
  return {
    ...(r.id != null ? { id: r.id } : {}),
    allergen: String(r.allergen || r.name || "").trim(),
    allergen_type: r.allergen_type === "class" ? "drug_class"
      : ALLERGEN_TYPES.some((t) => t.value === r.allergen_type)
        ? r.allergen_type
        : "drug",
    severity: ALLERGY_SEVERITIES.some((s) => s.value === r.severity)
      ? r.severity
      : "moderate",
    reaction: String(r.reaction || "").trim(),
    notes: String(r.notes || "").trim(),
  };
}

// Rows the cashier actually filled in. A row with reaction/notes but no
// allergen is a data-entry mistake, reported via `incomplete`.
export function cleanAllergyRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const allergies = [];
  let incomplete = false;
  for (const row of list) {
    const clean = normalizeAllergyRow(row);
    if (!clean.allergen) {
      if (clean.reaction || clean.notes) incomplete = true;
      continue;
    }
    allergies.push(clean);
  }
  return { allergies, incomplete };
}

export const allergiesFromResponse = (data) =>
  asArray(data).map(normalizeAllergyRow);

// Interaction rules: tolerate the plausible server key spellings on read,
// send the contract names (plus ingredient aliases) on write.
export function normalizeInteractionRule(rule) {
  const r = rule || {};
  const activeRaw = r.is_active ?? r.active ?? r.enabled ?? 1;
  return {
    id: r.id ?? null,
    drug_a: String(
      r.drug_a || r.ingredient_a || r.substance_a || r.class_a || r.product_a || ""
    ).trim(),
    drug_b: String(
      r.drug_b || r.ingredient_b || r.substance_b || r.class_b || r.product_b || ""
    ).trim(),
    drug_a_type: r.drug_a_type === "class" ? "class" : "drug",
    drug_b_type: r.drug_b_type === "class" ? "class" : "drug",
    severity: INTERACTION_SEVERITIES.some((s) => s.value === r.severity)
      ? r.severity
      : "moderate",
    description: String(r.description || r.message || r.notes || "").trim(),
    is_active: !(activeRaw === false || activeRaw === 0 || activeRaw === "0"),
  };
}

export const interactionRulesFromResponse = (data) =>
  asArray(data).map(normalizeInteractionRule);

export function buildInteractionRulePayload(rule) {
  const r = normalizeInteractionRule(rule);
  return {
    drug_a: r.drug_a,
    drug_b: r.drug_b,
    drug_a_type: r.drug_a_type,
    drug_b_type: r.drug_b_type,
    ingredient_a: r.drug_a,
    ingredient_b: r.drug_b,
    severity: r.severity,
    description: r.description,
    message: r.description,
    is_active: r.is_active ? 1 : 0,
    active: r.is_active ? 1 : 0,
  };
}
