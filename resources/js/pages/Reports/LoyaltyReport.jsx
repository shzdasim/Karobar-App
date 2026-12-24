// resources/js/pages/Reports/LoyaltyReport.jsx
// Loyalty points report: outstanding point liability (points + rupee
// value), top customers by balance and points expiring soon.
//   GET /api/loyalty/report
//     -> { liability_points, liability_value,
//          top_customers: [{ customer_id|id, name|customer_name, phone,
//                            balance|points, value }],
//          expiring_soon: [{ customer_id|id, name|customer_name, phone,
//                            points|balance, value, expires_at }] }
// Only reachable from the Reports tabs when loyalty is enabled.
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { IconRefresh as ArrowPathIcon, IconGift as GiftIcon } from "@tabler/icons-react";

const fmtRs = (v) =>
  `Rs. ${Number(v || 0).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
const fmtPts = (v) => `${Number(v || 0).toLocaleString()} pts`;
const fmtDate = (v) => {
  if (!v) return "—";
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v);
};
const rowId = (r) => r?.customer_id ?? r?.id ?? null;
const rowName = (r) => r?.name || r?.customer_name || (rowId(r) ? `Customer #${rowId(r)}` : "—");
const rowPoints = (r) => Number(r?.balance ?? r?.points ?? 0) || 0;

function CustomerTable({ title, rows, showExpiry }) {
  return (
    <div className="rounded-2xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
      <h3 className="text-sm font-bold text-gray-900 dark:text-slate-100 mb-2">
        {title}
      </h3>
      {rows.length === 0 ? (
        <p className="text-xs text-gray-500 dark:text-slate-400">Nothing to show yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="index-table w-full text-xs">
            <thead>
              <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-800">
                <th className="py-1.5 pr-3 font-semibold">Customer</th>
                <th className="py-1.5 pr-3 font-semibold">Phone</th>
                <th className="py-1.5 pr-3 font-semibold text-right">Points</th>
                <th className="py-1.5 pr-3 font-semibold text-right">Value</th>
                {showExpiry && (
                  <th className="py-1.5 font-semibold">Expires</th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr
                  key={`${rowId(r) ?? i}-${i}`}
                  className="border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-300"
                >
                  <td className="py-1.5 pr-3 font-semibold">
                    {rowId(r) ? (
                      <Link
                        to={`/customers/${rowId(r)}`}
                        className="text-blue-600 dark:text-blue-400 hover:underline"
                      >
                        {rowName(r)}
                      </Link>
                    ) : (
                      rowName(r)
                    )}
                  </td>
                  <td className="py-1.5 pr-3">{r?.phone || "—"}</td>
                  <td className="py-1.5 pr-3 text-right font-mono font-bold">
                    {fmtPts(rowPoints(r))}
                  </td>
                  <td className="py-1.5 pr-3 text-right font-mono">
                    {r?.value !== undefined && r?.value !== null
                      ? fmtRs(r.value)
                      : "—"}
                  </td>
                  {showExpiry && (
                    <td className="py-1.5 whitespace-nowrap">
                      {fmtDate(r?.expires_at || r?.expiry_date)}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function LoyaltyReport() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const res = await axios.get("/api/loyalty/report");
      setData(res.data || null);
    } catch (err) {
      setError(true);
      toast.error(
        err?.response?.data?.message || "Failed to load loyalty report"
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const topCustomers = Array.isArray(data?.top_customers)
    ? data.top_customers
    : [];
  const expiringSoon = Array.isArray(data?.expiring_soon)
    ? data.expiring_soon
    : [];

  return (
    <div className="space-y-4" data-loyalty-report>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <div className="p-2 rounded-xl bg-amber-500 text-white">
            <GiftIcon className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-slate-100">
              Loyalty Points Liability
            </h2>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Points customers can still redeem — a real amount the shop owes
              in future discounts.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={load}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border border-gray-300 dark:border-slate-700 text-gray-700 dark:text-slate-200 hover:bg-gray-100 dark:hover:bg-slate-800 disabled:opacity-50"
        >
          <ArrowPathIcon className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </button>
      </div>

      {loading ? (
        <p className="text-sm text-gray-500 dark:text-slate-400">
          Loading loyalty report…
        </p>
      ) : error ? (
        <p className="text-sm text-red-600 dark:text-red-400">
          Could not load the loyalty report.{" "}
          <button type="button" onClick={load} className="font-bold underline">
            Try again
          </button>
        </p>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="rounded-2xl border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/30 p-4">
              <div className="text-[11px] font-bold uppercase tracking-wide text-amber-800 dark:text-amber-200">
                Outstanding points
              </div>
              <div className="mt-1 text-2xl font-black text-amber-700 dark:text-amber-300">
                {fmtPts(data?.liability_points)}
              </div>
            </div>
            <div className="rounded-2xl border border-amber-300/70 dark:border-amber-700/60 bg-amber-50/80 dark:bg-amber-950/30 p-4">
              <div className="text-[11px] font-bold uppercase tracking-wide text-amber-800 dark:text-amber-200">
                Liability value
              </div>
              <div className="mt-1 text-2xl font-black text-amber-700 dark:text-amber-300">
                {fmtRs(data?.liability_value)}
              </div>
            </div>
            <div className="rounded-2xl border border-gray-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <div className="text-[11px] font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400">
                Expiring soon
              </div>
              <div className="mt-1 text-2xl font-black text-gray-900 dark:text-slate-100">
                {fmtPts(
                  expiringSoon.reduce((sum, r) => sum + rowPoints(r), 0)
                )}
              </div>
              <div className="text-[11px] text-gray-500 dark:text-slate-400">
                across {expiringSoon.length}{" "}
                {expiringSoon.length === 1 ? "entry" : "entries"}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <CustomerTable title="Top customers by points" rows={topCustomers} />
            <CustomerTable
              title="Points expiring soon"
              rows={expiringSoon}
              showExpiry
            />
          </div>
        </>
      )}
    </div>
  );
}
