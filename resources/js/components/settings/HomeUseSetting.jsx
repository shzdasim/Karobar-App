// Home / Personal Use settings — Sales & POS tab. Categories are managed
// on the Home Use page itself (user-configurable); here only the manager
// PIN approval threshold (owner/Admin exempt).
import React from "react";
import { Link } from "react-router-dom";
import { IconHome as HomeIcon } from "@tabler/icons-react";

export default function HomeUseSetting({ form, setForm, disableInputs }) {
  return (
    <div
      data-home-use-setting
      className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-3"
    >
      <div className="flex items-start gap-2.5">
        <span className="p-2 rounded-xl bg-emerald-600 text-white shrink-0">
          <HomeIcon className="w-5 h-5" />
        </span>
        <div className="min-w-0">
          <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100">
            Home / Personal Use
          </h3>
          <p className="text-xs leading-snug text-gray-600 dark:text-slate-300">
            Items taken home, given to staff, doctor samples or used in the
            shop leave stock at cost — never as a fake sale to a “home”
            customer. Make your own categories on the{" "}
            <Link to="/home-use" className="font-bold text-emerald-700 dark:text-emerald-300 underline">
              Home Use
            </Link>{" "}
            page.
          </p>
        </div>
      </div>
      <label className="block max-w-xs">
        <span className="text-xs font-bold text-gray-700 dark:text-slate-200">
          Manager PIN required above (Rs. at cost)
        </span>
        <input
          type="number"
          min="0"
          step="100"
          disabled={disableInputs}
          value={form.home_issue_pin_threshold ?? 2000}
          onChange={(e) => setForm((s) => ({ ...s, home_issue_pin_threshold: e.target.value }))}
          className="mt-1 w-full h-10 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 text-sm font-semibold text-gray-900 dark:text-slate-100"
        />
        <span className="mt-1 block text-[11px] text-gray-500 dark:text-slate-400">
          Owner/Admin never needs a PIN. Set 0 to require a PIN for every issue.
        </span>
      </label>
    </div>
  );
}
