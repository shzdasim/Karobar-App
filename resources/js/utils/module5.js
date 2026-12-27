// Distribution Module 5 — pure frontend helpers (licence packaging,
// start-empty trial, setup wizard, help). No price is ever hardcoded
// here or in any customer screen; the WhatsApp request number and
// message are blank configurable settings.

export const ADDON_STATUSES = [
  "grandfathered", "active", "trial", "grace", "read_only", "not_included",
];

export const ADDON_STATUS_LABELS = {
  grandfathered: "Included for your shop",
  active: "Active",
  trial: "Free trial — your own data",
  grace: "Expired — 7-day grace",
  read_only: "Read-only",
  not_included: "Not included yet",
};

export function normalizeAddonStatus(value) {
  const s = String(value || "").trim().toLowerCase();
  return ADDON_STATUSES.includes(s) ? s : "not_included";
}

// Warning copy for 30/7/1-day expiry warnings. Dashboard shows all
// levels quietly; the License page shows 7 and 1 clearly; counter
// staff are never nagged and billing is never interrupted.
export function expiryWarningText({ status, daysLeft, warningLevel } = {}) {
  const s = normalizeAddonStatus(status);
  if (s === "grace") {
    return "Distribution add-on expired — 7-day grace, everything still works. Please renew.";
  }
  if (s === "read_only") {
    return "Distribution is read-only. View, print, export and collect old dues still work; retail is not affected.";
  }
  if (!warningLevel) return null;
  const what = s === "trial" ? "Free trial" : "Distribution add-on";
  if (warningLevel === 1) return `${what} ends in 1 day. Renew to keep distribution working.`;
  return `${what} ends in ${daysLeft} days.`;
}

export function trialDayText(trial) {
  if (!trial || !trial.day) return null;
  return `Trial day ${trial.day} of ${trial.of_days || 30}`;
}

// WhatsApp request link from configurable settings only. Returns
// null when no number is set (button hidden, never a fake number).
export function whatsappRequestLink({ number, message, shopName, licenceMasked } = {}) {
  const digits = String(number || "").replace(/[^\d]/g, "");
  if (!digits) return null;
  const fallback = `Assalam o Alaikum, I want the Karobar Distribution add-on for ${shopName || "our shop"}`
    + `${licenceMasked ? ` (licence ${licenceMasked})` : ""}. Please share price and payment details.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(message || fallback)}`;
}

export const WIZARD_STEP_IDS = [
  "business_mode", "towns_salesmen", "companies",
  "customer_types", "opening_balances", "done",
];

export function nextWizardStep(step, direction = 1) {
  const i = WIZARD_STEP_IDS.indexOf(step);
  const at = i < 0 ? 0 : i;
  const next = Math.min(WIZARD_STEP_IDS.length - 1, Math.max(0, at + direction));
  return WIZARD_STEP_IDS[next];
}

export function setupProgressText(progress) {
  if (!progress) return "";
  return `${progress.done} of ${progress.of}`;
}

// Help search accepts English and Urdu words (backend does the same
// over its topic list; this mirrors it for instant filtering).
export function filterHelpTopics(topics, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return topics || [];
  return (topics || []).filter((t) => [t.title, t.title_ur, t.summary,
    t.summary_ur, t.category, t.keywords].join(" ").toLowerCase().includes(q));
}

export function isUrdu(lang) {
  return String(lang || "").toLowerCase() === "urdu";
}
