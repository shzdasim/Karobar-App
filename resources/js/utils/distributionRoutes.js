// Block & Zone Routes (proposal Module 2) — pure frontend helpers.
// Hierarchy Zone -> Block -> Town -> Area -> Customer, every level
// optional; Unassigned is always a visible bucket, never dropped.

export const ROUTES_PERM = "distribution.routes";
export const ROUTE_MODES = ["off", "warn", "enforce"];
export const ROUTE_MODE_LABELS = {
  off: "Off — block/zone optional (old behaviour)",
  warn: "Warn — remind on distribution invoice, never block",
  enforce: "Enforce — distribution invoice needs block + zone",
};
export function normalizeRouteMode(raw) {
  const v = String(raw || "").trim().toLowerCase();
  return ROUTE_MODES.includes(v) ? v : "off";
}

// Paste rows for PD2010 preview: one row per line,
// area,town,block,zone[,customer_id] (header line optional).
export function parsePd2010Paste(text) {
  const lines = String(text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const rows = [];
  for (const line of lines) {
    const parts = line.split(/[,\t;]/).map((p) => p.trim());
    if (/^area$/i.test(parts[0] || "") && /town/i.test(parts[1] || "")) continue;
    const [area, town, block, zone, customerId] = parts;
    if (!town && !block && !zone) continue;
    rows.push({
      area: area || null, town: town || null,
      block: block || null, zone: zone || null,
      ...(customerId && /^\d+$/.test(customerId)
        ? { customer_id: Number(customerId) } : {}),
    });
  }
  return rows;
}

// Reconcile check for the recovery strip: zone buckets (incl.
// Unassigned) and block buckets must each add to the total due.
export function reconcileOk(routeReconcile) {
  if (!routeReconcile) return null;
  const total = Math.round(Number(routeReconcile.total_due || 0) * 100);
  const sum = (list) => (list || []).reduce(
    (s, x) => s + Math.round(Number(x.total_due || 0) * 100), 0);
  return sum(routeReconcile.zones) === total
    && sum(routeReconcile.blocks) === total
    && sum(routeReconcile.towns) === total;
}

export function routeLabel({ zone_name, block_name, town_name } = {}) {
  const parts = [zone_name, block_name, town_name].filter(Boolean);
  return parts.length ? parts.join(" › ") : "Unassigned";
}
