// resources/js/pages/Bookers/OutForDelivery.jsx
// Out for Delivery tab inside Bookers: lists invoiced/dispatched/delivered
// booker order invoices so the desk can send invoiced orders out for delivery
// and mark dispatched invoices as delivered.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { IconTruck as TruckIcon, IconRefresh as ArrowPathIcon, IconSearch as MagnifyingGlassIcon, IconCircleCheck as CheckCircleIcon, IconFileText as DocumentTextIcon, IconClock as ClockIcon, IconCircleX as XCircleIcon } from "@tabler/icons-react";
import { GlassCard, GlassInput, GlassBtn } from "@/components/Glass.jsx";
import { usePermissions } from "@/api/usePermissions.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";

const DELIVERY_FILTERS = [
  { id: "dispatched", label: "Out for Delivery" },
  { id: "invoiced", label: "Ready to Dispatch (Invoiced)" },
  { id: "delivered", label: "Delivered" },
];

const DELIVERY_BADGE = {
  invoiced: "bg-violet-500/10 text-violet-700 dark:text-violet-300 border-violet-500/25",
  dispatched: "bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border-cyan-500/25",
  delivered: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25",
};

const DELIVERY_LABEL = {
  invoiced: "Ready to Dispatch",
  dispatched: "Out for Delivery",
  delivered: "Delivered",
};

function formatDateTime(v) {
  if (!v) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export default function BookerOutForDelivery({ embedded = false, onChanged = null } = {}) {
  const { loading: permsLoading, has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const canView = !permsLoading && (has("booker.orders.view") || has("booker.orders.manage"));
  const canManage = !permsLoading && has("booker.orders.manage");

  const [statusFilter, setStatusFilter] = useState("dispatched");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [rows, setRows] = useState([]);
  const [lastPage, setLastPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [counts, setCounts] = useState({ dispatched: null, invoiced: null, delivered: null });

  const fetchRows = useCallback(async (st, pg) => {
    setLoading(true);
    try {
      const res = await axios.get("/api/booker/desk/order-requests", {
        params: { per_page: 25, page: pg, status: st },
      });
      setRows(Array.isArray(res.data?.data) ? res.data.data : []);
      setLastPage(Math.max(1, Number(res.data?.last_page || 1)));
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to load delivery invoices");
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchCounts = useCallback(async () => {
    try {
      const [dRes, iRes, delRes] = await Promise.all([
        axios.get("/api/booker/desk/order-requests", { params: { per_page: 1, status: "dispatched" } }),
        axios.get("/api/booker/desk/order-requests", { params: { per_page: 1, status: "invoiced" } }),
        axios.get("/api/booker/desk/order-requests", { params: { per_page: 1, status: "delivered" } }),
      ]);
      setCounts({
        dispatched: Number(dRes.data?.total || 0),
        invoiced: Number(iRes.data?.total || 0),
        delivered: Number(delRes.data?.total || 0),
      });
    } catch {
      /* ignore */
    }
  }, []);

  const refresh = useCallback(() => {
    fetchRows(statusFilter, page);
    fetchCounts();
  }, [fetchRows, fetchCounts, statusFilter, page]);

  useEffect(() => {
    if (!embedded) document.title = "Out for Delivery - Karobar App";
  }, [embedded]);

  useEffect(() => {
    if (canView) refresh();
  }, [canView, refresh]);

  const moveStage = async (order, nextStage, successMsg) => {
    if (!canManage) return;
    setBusyId(order.id);
    try {
      await axios.post(`/api/booker/desk/order-requests/${order.id}/stage`, { stage: nextStage });
      toast.success(successMsg);
      refresh();
      if (onChanged) onChanged();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to update delivery status");
    } finally {
      setBusyId(null);
    }
  };

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (o) =>
        String(o.sale_invoice?.posted_number || "").toLowerCase().includes(q) ||
        String(o.reference || "").toLowerCase().includes(q) ||
        String(o.shop?.name || "").toLowerCase().includes(q) ||
        String(o.booker?.name || "").toLowerCase().includes(q)
    );
  }, [rows, search]);

  if (permsLoading) {
    return <div className="p-6 text-sm text-gray-500 dark:text-slate-400">Loading delivery invoices…</div>;
  }
  if (!canView) {
    return (
      <GlassCard className="p-8 text-center">
        <XCircleIcon className="w-10 h-10 mx-auto text-rose-500 mb-2" />
        <h2 className="text-base font-bold text-gray-900 dark:text-white">Access Restricted</h2>
        <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
          You don&apos;t have permission to view order deliveries.
        </p>
      </GlassCard>
    );
  }

  return (
    <div className="w-full max-w-none space-y-5">
      {/* KPI Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        <GlassCard
          className="p-4 cursor-pointer hover:border-cyan-400/50 transition"
          onClick={() => { setStatusFilter("dispatched"); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Out for Delivery</span>
            <TruckIcon className="w-4 h-4 text-cyan-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {counts.dispatched === null ? "—" : counts.dispatched}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Invoices currently on delivery
          </div>
        </GlassCard>

        <GlassCard
          className="p-4 cursor-pointer hover:border-violet-400/50 transition"
          onClick={() => { setStatusFilter("invoiced"); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Ready to Dispatch</span>
            <ClockIcon className="w-4 h-4 text-violet-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {counts.invoiced === null ? "—" : counts.invoiced}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Invoiced orders waiting for dispatch
          </div>
        </GlassCard>

        <GlassCard
          className="p-4 cursor-pointer hover:border-emerald-400/50 transition"
          onClick={() => { setStatusFilter("delivered"); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Delivered</span>
            <CheckCircleIcon className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {counts.delivered === null ? "—" : counts.delivered}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Completed deliveries
          </div>
        </GlassCard>
      </div>

      {/* Delivery Table */}
      <GlassCard className="p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <MagnifyingGlassIcon className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <GlassInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by invoice #, order ref, shop, or booker…"
              className="w-full pl-9 text-xs sm:text-sm"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {DELIVERY_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => { setStatusFilter(f.id); setPage(1); }}
                className={`karobar-tab px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                  statusFilter === f.id
                    ? "is-active border border-transparent"
                    : "text-gray-500 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800 border border-transparent"
                }`}
              >
                {f.label}
              </button>
            ))}
            <GlassBtn onClick={refresh} disabled={loading}>
              <ArrowPathIcon className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </GlassBtn>
          </div>
        </div>

        <div className="overflow-x-auto rounded-xl border border-gray-200/80 dark:border-slate-700/80">
          <table className="index-table w-full text-sm">
            <thead>
              <tr className="bg-gray-50/80 dark:bg-slate-800/70 border-b border-gray-200/80 dark:border-slate-700 text-left text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                <th className="px-4 py-3">Invoice #</th>
                <th className="px-4 py-3">Order Ref</th>
                <th className="px-4 py-3">Shop / Customer</th>
                <th className="px-4 py-3">Booker</th>
                <th className="px-4 py-3 text-right">Amount</th>
                <th className="px-4 py-3">Updated</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
              {filteredRows.map((o) => (
                <tr key={o.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40 transition-colors">
                  <td className="px-4 py-3 font-mono text-xs font-semibold">
                    {o.sale_invoice?.id ? (
                      <Link
                        to={`/wholesale-invoices/${o.sale_invoice.id}`}
                        className="text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                      >
                        <DocumentTextIcon className="w-3.5 h-3.5" />
                        {o.sale_invoice.posted_number || `#${o.sale_invoice.id}`}
                      </Link>
                    ) : (
                      <span className="text-gray-400">—</span>
                    )}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-gray-700 dark:text-slate-300">
                    {o.reference}
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-gray-900 dark:text-white">{o.shop?.name || "—"}</div>
                    {o.shop?.phone && (
                      <div className="text-xs text-gray-500 dark:text-slate-400">{o.shop.phone}</div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-700 dark:text-slate-300">
                    {o.booker?.name || "—"}
                  </td>
                  <td className="px-4 py-3 text-right font-semibold text-gray-900 dark:text-white whitespace-nowrap">
                    {formatCurrency(o.sale_invoice?.total ?? o.estimated_total ?? 0)}
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-500 dark:text-slate-400 whitespace-nowrap">
                    {formatDateTime(o.dispatched_at || o.delivered_at || o.invoiced_at || o.updated_at)}
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${
                        DELIVERY_BADGE[o.status] || DELIVERY_BADGE.invoiced
                      }`}
                    >
                      {DELIVERY_LABEL[o.status] || o.status}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-right whitespace-nowrap">
                    <div className="flex items-center justify-end gap-2">
                      {o.status === "invoiced" && canManage && (
                        <GlassBtn
                          variant="primary"
                          disabled={busyId === o.id}
                          onClick={() =>
                            moveStage(o, "dispatched", `Invoice ${o.sale_invoice?.posted_number || o.reference} marked Out for Delivery.`)
                          }
                        >
                          <TruckIcon className="w-3.5 h-3.5" />
                          {busyId === o.id ? "Updating…" : "Out for Delivery"}
                        </GlassBtn>
                      )}
                      {o.status === "dispatched" && canManage && (
                        <GlassBtn
                          variant="primary"
                          disabled={busyId === o.id}
                          onClick={() =>
                            moveStage(o, "delivered", `Invoice ${o.sale_invoice?.posted_number || o.reference} marked Delivered.`)
                          }
                        >
                          <CheckCircleIcon className="w-3.5 h-3.5" />
                          {busyId === o.id ? "Updating…" : "Mark Delivered"}
                        </GlassBtn>
                      )}
                      {o.sale_invoice?.id && (
                        <Link
                          to={`/wholesale-invoices/${o.sale_invoice.id}`}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800"
                        >
                          View
                        </Link>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {!filteredRows.length && !loading && (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center">
                    <TruckIcon className="w-9 h-9 mx-auto text-gray-300 dark:text-slate-600 mb-2" />
                    <div className="text-sm font-semibold text-gray-700 dark:text-slate-300">
                      No invoices in {DELIVERY_LABEL[statusFilter] || statusFilter}
                    </div>
                    <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                      {statusFilter === "dispatched"
                        ? "Invoiced orders marked as Out for Delivery will appear here."
                        : "Switch filters above to view other delivery stages."}
                    </p>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {lastPage > 1 && (
          <div className="flex items-center justify-between pt-1 text-xs text-gray-500 dark:text-slate-400">
            <span>
              Page {page} of {lastPage}
            </span>
            <div className="flex items-center gap-2">
              <GlassBtn disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                Previous
              </GlassBtn>
              <GlassBtn disabled={page >= lastPage || loading} onClick={() => setPage((p) => Math.min(lastPage, p + 1))}>
                Next
              </GlassBtn>
            </div>
          </div>
        )}
      </GlassCard>
    </div>
  );
}
