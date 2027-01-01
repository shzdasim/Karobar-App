import React from "react";
import { Link } from "react-router-dom";
import { IconRoute as RouteIcon } from "@tabler/icons-react";
import { ROUTE_MODE_LABELS, normalizeRouteMode } from "@/utils/distributionRoutes.js";

// Settings → Distribution → Block & Zone Routes (proposal row 2).
// Off (default) = old behaviour, block/zone optional everywhere.
// Warn = remind on a distribution invoice. Enforce = a wholesale
// invoice needs block + zone. The retail counter is never blocked.
export default function DistributionRoutesSetting({ form, setForm, disableInputs }) {
  const mode = normalizeRouteMode(form.distribution_require_route_mode);
  const inputCls = "g-input w-full py-2 text-sm";
  const labelCls = "block text-sm font-medium mb-1";
  const hintCls = "text-xs text-gray-500 dark:text-slate-400 mt-1";
  return (
    <div data-distribution-routes-setting className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-4">
      <div className="flex gap-2.5">
        <span className="p-2 rounded-[5px] bg-[#0e7490] text-white h-fit">
          <RouteIcon className="w-5 h-5" aria-hidden="true" />
        </span>
        <div>
          <h4 className="text-sm font-bold">Distribution — Block &amp; Zone Routes</h4>
          <p className="text-xs text-gray-600 dark:text-slate-300">
            Zone › Block › Town › Area for route, recovery and gatepass.
            Every level is optional; unassigned customers stay visible in
            totals, never dropped.
          </p>
        </div>
      </div>
      <div>
        <label className={labelCls} htmlFor="distribution-require-route-mode">
          Block / Zone on distribution invoice
        </label>
        <select
          id="distribution-require-route-mode"
          className={inputCls}
          disabled={disableInputs}
          value={mode}
          onChange={(e) => setForm((s) => ({
            ...s, distribution_require_route_mode: e.target.value,
          }))}
        >
          <option value="off">{ROUTE_MODE_LABELS.off}</option>
          <option value="warn">{ROUTE_MODE_LABELS.warn}</option>
          <option value="enforce">{ROUTE_MODE_LABELS.enforce}</option>
        </select>
        <p className={hintCls}>
          Applies only to wholesale (distribution) invoices in
          Distribution / Retail + Distribution mode. A retail bill is
          never blocked or warned.
        </p>
      </div>
      <p className="text-xs text-gray-600 dark:text-slate-300">
        Open{" "}
        <Link to="/distribution/towns" className="underline font-semibold">
          Towns, Blocks &amp; Zones
        </Link>{" "}
        to build the route tree and preview the PD2010 AREA › TOWN › BLOCK mapping.
      </p>
    </div>
  );
}
