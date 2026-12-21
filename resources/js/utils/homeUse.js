// Home / Personal Use helpers (HU- series).
export const TREATMENT_LABELS = {
  drawings: "Owner's Drawings",
  welfare: "Staff Welfare (free)",
  salary_advance: "Staff Salary Advance (deduct)",
  promotion: "Samples & Promotion",
  consumables: "Store Consumables",
};

export const TREATMENT_HINTS = {
  drawings: "Charged to owner drawings — not an expense, profit untouched.",
  welfare: "Free for staff — welfare expense.",
  salary_advance: "Recovered from the employee's salary (advance balance).",
  promotion: "Doctor samples / promotion expense.",
  consumables: "Used inside the shop — consumables expense.",
};

export function lineUnits(line, packSize) {
  const pack = Number(line?.pack_qty) || 0;
  const unit = Number(line?.unit_qty) || 0;
  return Math.round(pack * Math.max(1, Number(packSize) || 1) + unit);
}

export function lineCostEstimate(line) {
  const units = lineUnits(line, line?.product?.pack_size);
  const unitCost = Number(line?.product?.avg_price)
    || Number(line?.product?.unit_purchase_price) || 0;
  return Math.round(units * unitCost * 100) / 100;
}

export function needsPin(totalCost, threshold, isAdmin) {
  if (isAdmin) return false;
  return Number(totalCost) > Number(threshold ?? 2000);
}

// Normalise GET /api/sale-invoices/:id/home-use-preview into the plain
// numbers the convert modal shows. Field aliases are accepted so a
// server-side rename does not silently turn a money figure into Rs.0.
const num = (...values) => {
  for (const v of values) {
    if (v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v))) {
      return Math.round(Number(v) * 100) / 100;
    }
  }
  return 0;
};
const truthy = (v) => v === true || v === 1 || v === "1" || v === "true"
  || (Array.isArray(v) && v.length > 0);

export function normalizeConvertPreview(raw) {
  const root = raw?.data && typeof raw.data === "object" && !Array.isArray(raw.data)
    ? raw.data : (raw || {});
  const p = { ...(root.invoice || {}), ...root, ...(root.preview || {}) };
  const rawItems = p.items || p.lines || p.invoice_items || [];
  const items = (Array.isArray(rawItems) ? rawItems : []).map((it) => ({
    name: it.product_name || it.name || it.product?.name || `Item #${it.product_id || it.id || ""}`,
    quantity: num(it.quantity_units, it.quantity, it.qty, it.units),
    cost: num(it.total_cost, it.cost_total, it.cost),
    retail: num(it.total_retail, it.retail_total, it.line_total, it.amount, it.total),
    controlled: truthy(it.controlled ?? it.is_controlled),
  }));
  const itemsCost = items.reduce((s, i) => s + i.cost, 0);
  const itemsRetail = items.reduce((s, i) => s + i.retail, 0);
  return {
    invoiceNumber: p.posted_number || p.invoice_number || p.invoice?.posted_number || "",
    customerName: p.customer_name || p.customer?.name || "",
    items,
    costTotal: num(p.total_cost, p.cost_total, p.items_cost_total, p.home_use_cost,
      itemsCost || undefined),
    billTotal: num(p.bill_total, p.invoice_total, p.total_retail, p.retail_total,
      p.total, itemsRetail || undefined),
    moneyToReturn: num(p.money_to_return, p.amount_to_return, p.refund_amount,
      p.refund, p.cash_to_return, p.paid_to_return, p.money_return),
    outstandingRemoved: num(p.outstanding_removed, p.outstanding_amount,
      p.outstanding, p.balance_removed, p.remaining_removed, p.due_removed),
    controlled: truthy(p.controlled ?? p.has_controlled ?? p.controlled_items
      ?? p.requires_note ?? p.note_required)
      || items.some((i) => i.controlled),
    requiresPin: truthy(p.requires_pin ?? p.pin_required ?? p.requiresPin),
  };
}

export function formatRs(value) {
  return `Rs.${Number(value || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })}`;
}
