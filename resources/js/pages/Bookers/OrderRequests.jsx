// resources/js/pages/Bookers/OrderRequests.jsx
// Order Booker desk queue: order requests submitted by booker phones,
// listed for the order desk with accept / reject / stage / convert-to-
// invoice actions. Every action calls the existing desk API
// (server/src/routes/booker.js, /api/booker/desk/order-requests/*) —
// this page adds no server behaviour of its own.
//
// Statuses (server, bookerOrders.js ORDER_STATUSES): received ->
// under_review -> accepted / rejected -> packing -> invoiced ->
// dispatched -> delivered; 'cancelled' is the booker's own cancel.
// Stage transitions the desk API allows (DESK_STAGE_TRANSITIONS):
// received -> under_review, accepted -> packing, invoiced ->
// dispatched, dispatched -> delivered. Packing -> invoiced happens
// only through convert-to-invoice, never through /stage.
// Convert is idempotent server-side: a second convert returns the
// existing invoice with already_converted: true, never a second one.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { HistoryIcon, ReceiptsIcon, ViewIcon } from "@/components/ActionIcons.jsx";
import { IconClipboardList as ClipboardDocumentListIcon, IconRefresh as ArrowPathIcon, IconCircleX as XCircleIcon, IconCircleCheck as CheckCircleIcon, IconSearch as MagnifyingGlassIcon, IconX as XMarkIcon, IconAlertTriangle as ExclamationTriangleIcon, IconTruck as TruckIcon } from "@tabler/icons-react";
import { GlassCard, GlassInput, GlassBtn } from "@/components/Glass.jsx";
import { usePermissions } from "@/api/usePermissions.js";
import { mapDeskOrderToInvoiceRequest } from "./orderRequestInvoiceItems.js";
import { useCurrency } from "@/context/CurrencyContext.jsx";

const STATUS_FILTERS = [
  { id: "", label: "All" },
  { id: "received", label: "Received" },
  { id: "under_review", label: "Under Review" },
  { id: "accepted", label: "Accepted" },
  { id: "packing", label: "Packing" },
  { id: "invoiced", label: "Invoiced" },
  { id: "dispatched", label: "Dispatched" },
  { id: "delivered", label: "Delivered" },
  { id: "rejected", label: "Rejected" },
  { id: "cancelled", label: "Cancelled" },
];

// The one stage move the desk API allows out of each status.
const NEXT_STAGE = {
  received: { stage: "under_review", label: "Mark Under Review" },
  accepted: { stage: "packing", label: "Mark Packing" },
  invoiced: { stage: "dispatched", label: "Mark Out for Delivery" },
  dispatched: { stage: "delivered", label: "Mark Delivered" },
};

const STATUS_BADGE = {
  received: "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25",
  under_review: "bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-500/25",
  accepted: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25",
  packing: "bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border-indigo-500/25",
  invoiced: "bg-violet-500/10 text-violet-700 dark:text-violet-300 border-violet-500/25",
  dispatched: "bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 border-cyan-500/25",
  delivered: "bg-emerald-600/10 text-emerald-800 dark:text-emerald-200 border-emerald-600/25",
  rejected: "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25",
  cancelled: "bg-slate-500/10 text-slate-600 dark:text-slate-300 border-slate-500/25",
};

const TIMELINE_LABELS = {
  received: "Received",
  under_review: "Under review",
  accepted: "Accepted",
  packing: "Packing",
  invoiced: "Invoiced",
  dispatched: "Dispatched",
  delivered: "Delivered",
  rejected: "Rejected",
  cancelled: "Cancelled",
};

function formatDateTime(v) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
}

function StatusBadge({ status }) {
  return (
    <span
      className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${
        STATUS_BADGE[status] || STATUS_BADGE.cancelled
      }`}
    >
      {String(status || "").replace(/_/g, " ")}
    </span>
  );
}

export default function BookerOrderRequests({ embedded = false } = {}) {
  const navigate = useNavigate();
  const { loading: permsLoading, has } = usePermissions();
  const { formatCurrency } = useCurrency();
  const canView = !permsLoading && (has("booker.orders.view") || has("booker.orders.manage"));
  const canManage = !permsLoading && has("booker.orders.manage");

  const [statusFilter, setStatusFilter] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [orders, setOrders] = useState([]);
  const [total, setTotal] = useState(0);
  const [lastPage, setLastPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [counts, setCounts] = useState(null);

  // Detail modal
  const [selected, setSelected] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [actionBusy, setActionBusy] = useState(null); // 'accept' | 'stage' | 'convert' | 'reject' | null

  // Reject modal
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");

  const fetchOrders = useCallback(async (status, pg) => {
    setLoading(true);
    try {
      const res = await axios.get("/api/booker/desk/order-requests", {
        params: { per_page: 25, page: pg, ...(status ? { status } : {}) },
      });
      setOrders(Array.isArray(res.data?.data) ? res.data.data : []);
      setTotal(Number(res.data?.total || 0));
      setLastPage(Math.max(1, Number(res.data?.last_page || 1)));
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to load order requests");
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchCounts = useCallback(async () => {
    try {
      const statuses = ["received", "under_review", "accepted", "invoiced"];
      const results = await Promise.all(
        statuses.map((s) =>
          axios
            .get("/api/booker/desk/order-requests", { params: { per_page: 1, status: s } })
            .then((r) => Number(r.data?.total || 0))
            .catch(() => 0)
        )
      );
      setCounts({
        received: results[0],
        under_review: results[1],
        accepted: results[2],
        invoiced: results[3],
      });
    } catch {
      // Counts are a nicety; the queue still works without them.
    }
  }, []);

  const refresh = useCallback(() => {
    fetchOrders(statusFilter, page);
    fetchCounts();
  }, [fetchOrders, fetchCounts, statusFilter, page]);

  useEffect(() => {
    if (!embedded) document.title = "Order Requests - Karobar App";
  }, [embedded]);

  useEffect(() => {
    if (canView) refresh();
  }, [canView, refresh]);

  const openDetail = async (order) => {
    setSelected(order);
    setDetailLoading(true);
    try {
      const res = await axios.get(`/api/booker/desk/order-requests/${order.id}`);
      setSelected(res.data || order);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to load order detail");
    } finally {
      setDetailLoading(false);
    }
  };

  const closeDetail = () => {
    setSelected(null);
    setRejectOpen(false);
    setRejectReason("");
  };

  // After any mutation, re-fetch the detail (if open) and the queue.
  const afterMutation = async (updated) => {
    if (updated?.id) {
      try {
        const res = await axios.get(`/api/booker/desk/order-requests/${updated.id}`);
        setSelected(res.data || updated);
      } catch {
        setSelected(updated);
      }
    }
    fetchOrders(statusFilter, page);
    fetchCounts();
  };

  const handleAccept = async () => {
    if (!selected || !canManage) return;
    setActionBusy("accept");
    try {
      const res = await axios.post(`/api/booker/desk/order-requests/${selected.id}/accept`, {});
      toast.success(`Order ${res.data?.reference || selected.reference} accepted.`);
      await afterMutation(res.data);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to accept order");
    } finally {
      setActionBusy(null);
    }
  };

  const handleStage = async () => {
    if (!selected || !canManage) return;
    const next = NEXT_STAGE[selected.status];
    if (!next) return;
    setActionBusy("stage");
    try {
      const res = await axios.post(`/api/booker/desk/order-requests/${selected.id}/stage`, {
        stage: next.stage,
      });
      toast.success(`Order moved to ${next.stage.replace(/_/g, " ")}.`);
      await afterMutation(res.data);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to move order stage");
    } finally {
      setActionBusy(null);
    }
  };

  const handleConvert = () => {
    if (!selected || !canManage) return;
    if (selected.sale_invoice?.id) {
      navigate(`/wholesale-invoices/${selected.sale_invoice.id}`);
      return;
    }
    // The desk API returns the order lines as `lines` (serializeOrder) — the
    // old code read `selected.items`, which is never present, so the form
    // opened with no products. Mirror the PO receive flow: carry the lines in
    // location.state AND in ?order_request_id= so the form can refetch them
    // if the state is lost (refresh).
    navigate(`/sale-invoices/create/wholesale?order_request_id=${selected.id}`, {
      state: { fromOrderRequest: mapDeskOrderToInvoiceRequest(selected) },
    });
  };

  const handleReject = async (e) => {
    e?.preventDefault();
    if (!selected || !canManage) return;
    const reason = rejectReason.trim();
    if (!reason) {
      toast.error("A rejection reason is required.");
      return;
    }
    setActionBusy("reject");
    try {
      const res = await axios.post(`/api/booker/desk/order-requests/${selected.id}/reject`, {
        rejected_reason: reason,
      });
      toast.success(`Order ${res.data?.reference || selected.reference} rejected.`);
      setRejectOpen(false);
      setRejectReason("");
      await afterMutation(res.data);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to reject order");
    } finally {
      setActionBusy(null);
    }
  };

  const filteredOrders = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return orders;
    return orders.filter(
      (o) =>
        String(o.reference || "").toLowerCase().includes(q) ||
        String(o.shop?.name || "").toLowerCase().includes(q) ||
        String(o.booker?.name || "").toLowerCase().includes(q)
    );
  }, [orders, search]);

  if (permsLoading) {
    return <div className="p-6 text-sm text-gray-500 dark:text-slate-400">Loading order requests…</div>;
  }
  if (!canView) {
    return (
      <GlassCard className="p-8 text-center">
        <XCircleIcon className="w-10 h-10 mx-auto text-rose-500 mb-2" />
        <h2 className="text-base font-bold text-gray-900 dark:text-white">Access Restricted</h2>
        <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
          You don&apos;t have permission to view order requests.
        </p>
      </GlassCard>
    );
  }

  const awaitingAction = (counts?.received || 0) + (counts?.under_review || 0);
  const nextStage = selected ? NEXT_STAGE[selected.status] : null;
  const canConvert = selected && ["accepted", "packing"].includes(selected.status);

  return (
    <div className="w-full max-w-none space-y-5">
      {/* Header */}
      {!embedded && (
        <GlassCard className="p-4 sm:p-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex items-start sm:items-center gap-3.5 min-w-0">
              <div className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 bg-blue-500/15 text-blue-600 dark:text-blue-400">
                <ClipboardDocumentListIcon className="w-6 h-6" />
              </div>
              <div className="min-w-0">
                <h1 className="text-lg sm:text-xl font-extrabold tracking-tight text-gray-900 dark:text-white">
                  Order Requests
                </h1>
                <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 mt-0.5">
                  Orders submitted by field bookers. Accept, reject, or convert an accepted order to a sale invoice.
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <GlassBtn onClick={refresh} disabled={loading}>
                <ArrowPathIcon className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
                Refresh
              </GlassBtn>
            </div>
          </div>
        </GlassCard>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <GlassCard
          className={`p-4 cursor-pointer hover:border-amber-400/50 transition ${statusFilter === "received,under_review" ? "ring-2 ring-amber-500/40" : ""}`}
          onClick={() => { setStatusFilter("received,under_review"); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Awaiting Action</span>
            <HistoryIcon className="w-4 h-4 text-amber-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {counts === null ? "—" : awaitingAction}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Received + under review
          </div>
        </GlassCard>
        <GlassCard
          className={`p-4 cursor-pointer hover:border-emerald-400/50 transition ${statusFilter === "accepted" ? "ring-2 ring-emerald-500/40" : ""}`}
          onClick={() => { setStatusFilter("accepted"); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Accepted</span>
            <CheckCircleIcon className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {counts === null ? "—" : counts.accepted}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Ready to pack / convert
          </div>
        </GlassCard>
        <GlassCard
          className={`p-4 cursor-pointer hover:border-violet-400/50 transition ${statusFilter === "invoiced" ? "ring-2 ring-violet-500/40" : ""}`}
          onClick={() => { setStatusFilter("invoiced"); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Invoiced</span>
            <ReceiptsIcon className="w-4 h-4 text-violet-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {counts === null ? "—" : counts.invoiced}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Converted to sale invoices
          </div>
        </GlassCard>
        <GlassCard
          className={`p-4 cursor-pointer hover:border-blue-400/50 transition ${statusFilter === "" ? "ring-2 ring-blue-500/40" : ""}`}
          onClick={() => { setStatusFilter(""); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Total Requests</span>
            <ClipboardDocumentListIcon className="w-4 h-4 text-blue-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">{total}</div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            All statuses, newest first
          </div>
        </GlassCard>
      </div>

      {/* Queue */}
      <GlassCard className="p-4 sm:p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <MagnifyingGlassIcon className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <GlassInput
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by reference, shop, or booker…"
              className="w-full pl-9 text-xs sm:text-sm"
            />
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_FILTERS.map((f) => (
              <button
                key={f.id || "all"}
                type="button"
                onClick={() => {
                  setStatusFilter(f.id);
                  setPage(1);
                }}
                className={`karobar-tab px-3 py-1.5 rounded-lg text-xs font-semibold transition ${
                  statusFilter === f.id
                    ? "is-active border border-transparent"
                    : "text-gray-500 dark:text-slate-400 hover:bg-gray-100 dark:hover:bg-slate-800 border border-transparent"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto rounded-xl border border-gray-200/80 dark:border-slate-700/80">
          <table className="index-table w-full text-sm">
            <thead>
              <tr className="bg-gray-50/80 dark:bg-slate-800/70 border-b border-gray-200/80 dark:border-slate-700 text-left text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                <th className="px-4 py-3">Reference</th>
                <th className="px-4 py-3">Shop</th>
                <th className="px-4 py-3">Booker</th>
                <th className="px-4 py-3 text-right">Lines</th>
                <th className="px-4 py-3 text-right">Total</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Received</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
              {filteredOrders.map((o) => (
                <tr
                  key={o.id}
                  className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40 transition-colors cursor-pointer"
                  onClick={() => openDetail(o)}
                >
                  <td className="px-4 py-3 font-mono text-xs font-semibold text-gray-900 dark:text-white">
                    {o.reference}
                    {o.over_stock && (
                      <span className="ml-2 inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25">
                        <ExclamationTriangleIcon className="w-3 h-3" />
                        Needs stock confirmation
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-gray-900 dark:text-white">{o.shop?.name || "—"}</div>
                    {o.shop?.phone && (
                      <div className="text-xs text-gray-500 dark:text-slate-400">{o.shop.phone}</div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-gray-700 dark:text-slate-300">{o.booker?.name || "—"}</td>
                  <td className="px-4 py-3 text-right text-gray-700 dark:text-slate-300">
                    {o.lines_count ?? (o.lines || []).length}
                  </td>
                  <td className="px-4 py-3 text-right font-semibold text-gray-900 dark:text-white">
                    {formatCurrency(o.estimated_total)}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={o.status} />
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-500 dark:text-slate-400">
                    {formatDateTime(o.received_at || o.created_at)}
                  </td>
                  <td className="px-4 py-3 text-right" onClick={(e) => e.stopPropagation()}>
                    <GlassBtn onClick={() => openDetail(o)}>
                      <ViewIcon className="w-3.5 h-3.5" />
                      View
                    </GlassBtn>
                  </td>
                </tr>
              ))}
              {!filteredOrders.length && !loading && (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center">
                    <ClipboardDocumentListIcon className="w-9 h-9 mx-auto text-gray-300 dark:text-slate-600 mb-2" />
                    <div className="text-sm font-semibold text-gray-700 dark:text-slate-300">
                      {total === 0 ? "No order requests yet" : "No matching orders"}
                    </div>
                    <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                      {total === 0
                        ? "Orders submitted from a booker phone will appear here."
                        : "Try clearing your search or status filter."}
                    </p>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination */}
        <div className="mt-3 flex items-center justify-between text-xs">
          <span className="text-slate-500">
            Page {page} of {lastPage} — {total} order{total === 1 ? "" : "s"}
          </span>
          <div className="flex items-center gap-1">
            <GlassBtn disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
              Previous
            </GlassBtn>
            <span className="mx-1 px-2 py-0.5 rounded bg-slate-100 dark:bg-slate-700 font-medium">{page}</span>
            <GlassBtn disabled={page >= lastPage} onClick={() => setPage((p) => Math.min(lastPage, p + 1))}>
              Next
            </GlassBtn>
          </div>
        </div>
      </GlassCard>

      {/* DETAIL MODAL */}
      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !actionBusy) closeDetail();
          }}
        >
          <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-base font-bold text-gray-900 dark:text-white">
                    {selected.reference}
                  </h3>
                  <StatusBadge status={selected.status} />
                  {selected.over_stock && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25">
                      <ExclamationTriangleIcon className="w-3.5 h-3.5" />
                      Needs stock confirmation
                    </span>
                  )}
                </div>
                <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                  {selected.shop?.name || "—"}
                  {selected.shop?.phone ? ` · ${selected.shop.phone}` : ""} · Booker{" "}
                  {selected.booker?.name || "—"} · Received {formatDateTime(selected.received_at || selected.created_at)}
                </p>
                {selected.delivery_note && (
                  <p className="text-xs text-gray-600 dark:text-slate-300 mt-1">
                    Delivery note: {selected.delivery_note}
                  </p>
                )}
                {selected.status === "rejected" && selected.rejected_reason && (
                  <p className="text-xs text-rose-600 dark:text-rose-400 mt-1">
                    Rejected: {selected.rejected_reason}
                  </p>
                )}
                {selected.sale_invoice && (
                  <p className="text-xs mt-1">
                    <a
                      href={`/sale-invoices/${selected.sale_invoice.id}`}
                      className="text-blue-600 dark:text-blue-400 hover:underline font-semibold"
                    >
                      Invoice {selected.sale_invoice.posted_number || `#${selected.sale_invoice.id}`}
                    </a>
                    <span className="text-gray-500 dark:text-slate-400"> — created from this order.</span>
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => !actionBusy && closeDetail()}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 shrink-0"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            {detailLoading ? (
              <p className="text-sm text-gray-500 dark:text-slate-400">Loading order detail…</p>
            ) : (
              <>
                {/* Lines */}
                <div className="overflow-x-auto rounded-xl border border-gray-200/80 dark:border-slate-700/80">
                  <table className="index-table w-full text-sm">
                    <thead>
                      <tr className="bg-gray-50/80 dark:bg-slate-800/70 border-b border-gray-200/80 dark:border-slate-700 text-left text-[11px] font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                        <th className="px-4 py-3">Product</th>
                        <th className="px-4 py-3 text-right">Pack Size</th>
                        <th className="px-4 py-3 text-right">Packs</th>
                        <th className="px-4 py-3 text-right">Units</th>
                        <th className="px-4 py-3 text-right">Pack Price</th>
                        <th className="px-4 py-3 text-right">Line Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                      {(selected.lines || []).map((l) => (
                        <tr key={l.id}>
                          <td className="px-4 py-3">
                            <div className="font-medium text-gray-900 dark:text-white">
                              {l.product_name || `Product #${l.product_id}`}
                            </div>
                            {l.product_code && (
                              <div className="text-xs text-gray-500 dark:text-slate-400">{l.product_code}</div>
                            )}
                            {l.needs_stock_confirmation && (
                              <span className="inline-flex items-center gap-1 mt-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-500/25">
                                <ExclamationTriangleIcon className="w-3 h-3" />
                                Needs stock confirmation
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right text-gray-700 dark:text-slate-300">{l.pack_size}</td>
                          <td className="px-4 py-3 text-right text-gray-700 dark:text-slate-300">{l.pack_quantity}</td>
                          <td className="px-4 py-3 text-right text-gray-700 dark:text-slate-300">{l.unit_quantity}</td>
                          <td className="px-4 py-3 text-right text-gray-700 dark:text-slate-300">
                            {formatCurrency(l.pack_price)}
                          </td>
                          <td className="px-4 py-3 text-right font-semibold text-gray-900 dark:text-white">
                            {formatCurrency(l.line_total)}
                          </td>
                        </tr>
                      ))}
                      {!(selected.lines || []).length && (
                        <tr>
                          <td colSpan={6} className="px-4 py-6 text-center text-xs text-gray-500 dark:text-slate-400">
                            No lines on this order.
                          </td>
                        </tr>
                      )}
                    </tbody>
                    <tfoot>
                      <tr className="border-t border-gray-200 dark:border-slate-700">
                        <td colSpan={5} className="px-4 py-3 text-right text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400">
                          Estimated Total
                        </td>
                        <td className="px-4 py-3 text-right font-extrabold text-gray-900 dark:text-white">
                          {formatCurrency(selected.estimated_total)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                </div>

                {/* Stage timeline (server timestamps only) */}
                {(selected.timeline || []).length > 0 && (
                  <div>
                    <h4 className="text-xs font-bold uppercase tracking-wider text-gray-500 dark:text-slate-400 mb-2">
                      Stage Timeline
                    </h4>
                    <ol className="space-y-1.5">
                      {(selected.timeline || []).map((t) => (
                        <li key={`${t.status}-${t.at}`} className="flex items-center gap-2.5 text-xs">
                          <span className="w-2 h-2 rounded-full bg-blue-500 shrink-0" />
                          <span className="font-semibold text-gray-800 dark:text-slate-200">
                            {TIMELINE_LABELS[t.status] || t.status}
                          </span>
                          <span className="text-gray-500 dark:text-slate-400">{formatDateTime(t.at)}</span>
                        </li>
                      ))}
                    </ol>
                  </div>
                )}

                {/* Actions */}
                <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-gray-200/80 dark:border-slate-700/80">
                  {["received", "under_review"].includes(selected.status) && (
                    <>
                      <GlassBtn
                        variant="primary"
                        disabled={!canManage || actionBusy !== null}
                        onClick={handleAccept}
                      >
                        <CheckCircleIcon className="w-4 h-4" />
                        {actionBusy === "accept" ? "Accepting…" : "Accept Order"}
                      </GlassBtn>
                      <GlassBtn
                        disabled={!canManage || actionBusy !== null}
                        onClick={() => {
                          setRejectReason("");
                          setRejectOpen(true);
                        }}
                        className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                      >
                        <XCircleIcon className="w-4 h-4" />
                        Reject
                      </GlassBtn>
                    </>
                  )}
                  {nextStage && (
                    <GlassBtn disabled={!canManage || actionBusy !== null} onClick={handleStage}>
                      <TruckIcon className="w-4 h-4" />
                      {actionBusy === "stage" ? "Moving…" : nextStage.label}
                    </GlassBtn>
                  )}
                  {canConvert && (
                    <GlassBtn
                      variant="primary"
                      disabled={!canManage || actionBusy !== null}
                      onClick={handleConvert}
                    >
                      <ReceiptsIcon className="w-4 h-4" />
                      Send to Wholesale Invoice
                    </GlassBtn>
                  )}
                  {selected.sale_invoice && (
                    <a
                      href={`/sale-invoices/${selected.sale_invoice.id}`}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-blue-600 dark:text-blue-400 hover:bg-blue-500/10"
                    >
                      <ReceiptsIcon className="w-4 h-4" />
                      View Invoice {selected.sale_invoice.posted_number || ""}
                    </a>
                  )}
                  {!canManage && (
                    <span className="text-xs text-gray-500 dark:text-slate-400">
                      You can view orders but need the order-manage permission to act on them.
                    </span>
                  )}
                </div>

                {/* Reject reason form */}
                {rejectOpen && (
                  <form onSubmit={handleReject} className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50/60 dark:bg-rose-950/25 p-4 space-y-3">
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                      Rejection reason (required — shown to the booker)
                    </label>
                    <GlassInput
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      placeholder="e.g. Out of stock this week — please re-order on Monday"
                      className="w-full text-xs sm:text-sm"
                      autoFocus
                    />
                    <div className="flex items-center gap-2">
                      <GlassBtn
                        type="submit"
                        disabled={actionBusy !== null}
                        className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                      >
                        {actionBusy === "reject" ? "Rejecting…" : "Reject Order"}
                      </GlassBtn>
                      <GlassBtn type="button" disabled={actionBusy !== null} onClick={() => setRejectOpen(false)}>
                        Cancel
                      </GlassBtn>
                    </div>
                  </form>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
