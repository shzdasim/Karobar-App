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

export function formatRs(value) {
  return `Rs.${Number(value || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2, maximumFractionDigits: 2,
  })}`;
}
