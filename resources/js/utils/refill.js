// Refill automation helpers (gap #10). Pure functions, unit-tested.
export const DEFAULT_REFILL_TEMPLATE =
  "Assalam-o-Alaikum {customer_name}, your {product_name} refill is due on {due_date} at {store_name}. Reply to this message and we will keep it ready for you.";

export function parseRefillSettings(data = {}) {
  const truthy = (v, dflt) => (v === undefined || v === null ? dflt
    : v === true || v === 1 || v === "1" || String(v).toLowerCase() === "true");
  return {
    enabled: truthy(data.refill_enabled, false),
    excludeControlled: truthy(data.refill_exclude_controlled, true),
    excludeAntibiotics: truthy(data.refill_exclude_antibiotics, true),
    defaultCycleDays: Number(data.refill_default_cycle_days) || 30,
    reminderLeadDays: data.refill_reminder_lead_days === undefined
      ? 3 : Number(data.refill_reminder_lead_days) || 0,
    whatsappTemplate: data.refill_whatsapp_template || DEFAULT_REFILL_TEMPLATE,
  };
}

export function dueLabel(plan) {
  const d = plan?.days_until_due;
  if (d === null || d === undefined) return "No due date";
  if (d < 0) return `${-d} day${d === -1 ? "" : "s"} overdue`;
  if (d === 0) return "Due today";
  if (d === 1) return "Due tomorrow";
  return `Due in ${d} days`;
}

export const BUCKET_LABELS = {
  worklist: "Due & overdue", due: "Due soon", overdue: "Overdue",
  upcoming: "Upcoming", all: "All active",
};
