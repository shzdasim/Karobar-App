// resources/js/pages/Bookers/ShopApprovals.jsx
// Order Booker desk page: approve / reject new shops a booker asked to
// add to their route. Wired to the existing desk API
// (server/src/routes/booker.js):
//   GET  /api/booker/desk/shops?status=   (pending first)
//   POST /api/booker/desk/shops/:id/approve
//   POST /api/booker/desk/shops/:id/reject  { rejected_reason (required) }
//
// Approving assigns the shop to the requesting booker (one shop, one
// booker — D7); rejecting needs a reason, shown to the booker. The list
// itself is readable with booker.orders.view / booker.orders.manage /
// booker.manage, but approve/reject enforce booker.manage server-side,
// so the action buttons are gated on booker.manage here too.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconBuildingStore as BuildingStorefrontIcon, IconRefresh as ArrowPathIcon, IconCircleX as XCircleIcon, IconCircleCheck as CheckCircleIcon, IconSearch as MagnifyingGlassIcon, IconX as XMarkIcon, IconMapPin as MapPinIcon } from "@tabler/icons-react";
import { GlassCard, GlassInput, GlassBtn } from "@/components/Glass.jsx";
import { usePermissions } from "@/api/usePermissions.js";

const STATUS_FILTERS = [
  { id: "pending", label: "Pending" },
  { id: "approved", label: "Approved" },
  { id: "rejected", label: "Rejected" },
  { id: "", label: "All" },
];

const STATUS_BADGE = {
  pending: "bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-500/25",
  approved: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/25",
  rejected: "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/25",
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
        STATUS_BADGE[status] || STATUS_BADGE.pending
      }`}
    >
      {String(status || "").replace(/_/g, " ")}
    </span>
  );
}

export default function BookerShopApprovals({ embedded = false } = {}) {
  const { loading: permsLoading, has } = usePermissions();
  const canView =
    !permsLoading &&
    (has("booker.orders.view") || has("booker.orders.manage") || has("booker.manage"));
  const canDecide = !permsLoading && has("booker.manage");

  const [statusFilter, setStatusFilter] = useState("pending");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [requests, setRequests] = useState([]);
  const [total, setTotal] = useState(0);
  const [lastPage, setLastPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(null);
  const [approvedCount, setApprovedCount] = useState(null);

  // Reject modal
  const [rejectTarget, setRejectTarget] = useState(null);
  const [rejectReason, setRejectReason] = useState("");
  const [actionBusy, setActionBusy] = useState(null); // `approve:<id>` | `reject:<id>` | null

  const fetchRequests = useCallback(async (status, pg) => {
    setLoading(true);
    try {
      const res = await axios.get("/api/booker/desk/shops", {
        params: { per_page: 25, page: pg, ...(status ? { status } : {}) },
      });
      setRequests(Array.isArray(res.data?.data) ? res.data.data : []);
      setTotal(Number(res.data?.total || 0));
      setLastPage(Math.max(1, Number(res.data?.last_page || 1)));
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to load shop approval requests");
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchStatusCounts = useCallback(async () => {
    try {
      const [pRes, aRes] = await Promise.all([
        axios.get("/api/booker/desk/shops", { params: { per_page: 1, status: "pending" } }),
        axios.get("/api/booker/desk/shops", { params: { per_page: 1, status: "approved" } }),
      ]);
      setPendingCount(Number(pRes.data?.total || 0));
      setApprovedCount(Number(aRes.data?.total || 0));
    } catch {
      // Counts are a nicety; the queue still works without them.
    }
  }, []);

  const refresh = useCallback(() => {
    fetchRequests(statusFilter, page);
    fetchStatusCounts();
  }, [fetchRequests, fetchStatusCounts, statusFilter, page]);

  useEffect(() => {
    if (!embedded) document.title = "New Shop Approvals - Karobar App";
  }, [embedded]);

  useEffect(() => {
    if (canView) refresh();
  }, [canView, refresh]);

  const handleApprove = async (req) => {
    if (!canDecide) return;
    if (
      !window.confirm(
        `Approve "${req.shop_name}" for ${req.booker_name}? The shop will be added to their route.`
      )
    ) {
      return;
    }
    setActionBusy(`approve:${req.id}`);
    try {
      await axios.post(`/api/booker/desk/shops/${req.id}/approve`, {});
      toast.success(`"${req.shop_name}" approved and added to ${req.booker_name}'s route.`);
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to approve shop");
    } finally {
      setActionBusy(null);
    }
  };

  const handleReject = async (e) => {
    e?.preventDefault();
    if (!rejectTarget || !canDecide) return;
    const reason = rejectReason.trim();
    if (!reason) {
      toast.error("A rejection reason is required.");
      return;
    }
    setActionBusy(`reject:${rejectTarget.id}`);
    try {
      await axios.post(`/api/booker/desk/shops/${rejectTarget.id}/reject`, {
        rejected_reason: reason,
      });
      toast.success(`Shop request for "${rejectTarget.shop_name}" rejected.`);
      setRejectTarget(null);
      setRejectReason("");
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to reject shop");
    } finally {
      setActionBusy(null);
    }
  };

  const filteredRequests = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return requests;
    return requests.filter(
      (r) =>
        String(r.shop_name || "").toLowerCase().includes(q) ||
        String(r.shop_phone || "").toLowerCase().includes(q) ||
        String(r.booker_name || "").toLowerCase().includes(q)
    );
  }, [requests, search]);

  if (permsLoading) {
    return <div className="p-6 text-sm text-gray-500 dark:text-slate-400">Loading shop approvals…</div>;
  }
  if (!canView) {
    return (
      <GlassCard className="p-8 text-center">
        <XCircleIcon className="w-10 h-10 mx-auto text-rose-500 mb-2" />
        <h2 className="text-base font-bold text-gray-900 dark:text-white">Access Restricted</h2>
        <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
          You don&apos;t have permission to view new-shop approvals.
        </p>
      </GlassCard>
    );
  }

  return (
    <div className="w-full max-w-none space-y-5">
      {/* Header */}
      {!embedded && (
        <GlassCard className="p-4 sm:p-5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="flex items-start sm:items-center gap-3.5 min-w-0">
              <div className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 bg-blue-500/15 text-blue-600 dark:text-blue-400">
                <BuildingStorefrontIcon className="w-6 h-6" />
              </div>
              <div className="min-w-0">
                <h1 className="text-lg sm:text-xl font-extrabold tracking-tight text-gray-900 dark:text-white">
                  New Shop Approvals
                </h1>
                <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 mt-0.5">
                  Shops a booker asked to add to their route. Approving adds the shop to that booker&apos;s route; rejecting needs a reason.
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
          className={`p-4 cursor-pointer hover:border-amber-400/50 transition ${statusFilter === "pending" ? "ring-2 ring-amber-500/40" : ""}`}
          onClick={() => { setStatusFilter("pending"); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Pending Approval</span>
            <BuildingStorefrontIcon className="w-4 h-4 text-amber-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {pendingCount === null ? "—" : pendingCount}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Shops waiting for a decision
          </div>
        </GlassCard>
        <GlassCard
          className={`p-4 cursor-pointer hover:border-emerald-400/50 transition ${statusFilter === "approved" ? "ring-2 ring-emerald-500/40" : ""}`}
          onClick={() => { setStatusFilter("approved"); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Approved</span>
            <CheckCircleIcon className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">
            {approvedCount === null ? "—" : approvedCount}
          </div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Shops added to booker routes
          </div>
        </GlassCard>
        <GlassCard
          className={`p-4 cursor-pointer hover:border-blue-400/50 transition ${statusFilter === "" ? "ring-2 ring-blue-500/40" : ""}`}
          onClick={() => { setStatusFilter(""); setPage(1); }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-gray-500 dark:text-slate-400">Showing</span>
            <CheckCircleIcon className="w-4 h-4 text-blue-500" />
          </div>
          <div className="mt-1.5 text-2xl font-extrabold text-gray-900 dark:text-white">{total}</div>
          <div className="mt-0.5 text-[11px] text-gray-500 dark:text-slate-400">
            Requests in this filter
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
              placeholder="Search by shop, phone, or booker…"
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
                <th className="px-4 py-3">Shop</th>
                <th className="px-4 py-3">Requested By</th>
                <th className="px-4 py-3">Requested</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3">Decided By</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
              {filteredRequests.map((r) => (
                <tr key={r.id} className="hover:bg-gray-50/60 dark:hover:bg-slate-800/40 transition-colors">
                  <td className="px-4 py-3">
                    <div className="font-semibold text-gray-900 dark:text-white">{r.shop_name}</div>
                    {r.shop_phone && (
                      <div className="text-xs text-gray-500 dark:text-slate-400">{r.shop_phone}</div>
                    )}
                    {r.shop_address && (
                      <div className="text-xs text-gray-500 dark:text-slate-400">{r.shop_address}</div>
                    )}
                    {r.latitude !== null && r.latitude !== undefined && r.longitude !== null && r.longitude !== undefined && (
                      <div className="text-xs text-gray-500 dark:text-slate-400 flex items-center gap-1 mt-0.5">
                        <MapPinIcon className="w-3 h-3" />
                        {Number(r.latitude)}, {Number(r.longitude)}
                      </div>
                    )}
                    {r.status === "rejected" && r.rejected_reason && (
                      <div className="text-xs text-rose-600 dark:text-rose-400 mt-1">
                        Rejected: {r.rejected_reason}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3">
                    <div className="font-medium text-gray-900 dark:text-white">{r.booker_name}</div>
                    {r.booker_email && (
                      <div className="text-xs text-gray-500 dark:text-slate-400">{r.booker_email}</div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-500 dark:text-slate-400">
                    {formatDateTime(r.created_at)}
                  </td>
                  <td className="px-4 py-3">
                    <StatusBadge status={r.status} />
                  </td>
                  <td className="px-4 py-3 text-xs text-gray-500 dark:text-slate-400">
                    {r.decided_by_name || "—"}
                    {r.decided_at && <div>{formatDateTime(r.decided_at)}</div>}
                  </td>
                  <td className="px-4 py-3 text-right">
                    {r.status === "pending" && (
                      <div className="flex items-center justify-end gap-2">
                        <GlassBtn
                          variant="primary"
                          disabled={!canDecide || actionBusy !== null}
                          onClick={() => handleApprove(r)}
                        >
                          <CheckCircleIcon className="w-3.5 h-3.5" />
                          {actionBusy === `approve:${r.id}` ? "Approving…" : "Approve"}
                        </GlassBtn>
                        <GlassBtn
                          disabled={!canDecide || actionBusy !== null}
                          onClick={() => {
                            setRejectTarget(r);
                            setRejectReason("");
                          }}
                          className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                        >
                          <XCircleIcon className="w-3.5 h-3.5" />
                          Reject
                        </GlassBtn>
                      </div>
                    )}
                    {r.status !== "pending" && !canDecide && (
                      <span className="text-xs text-gray-400 dark:text-slate-500">—</span>
                    )}
                  </td>
                </tr>
              ))}
              {!filteredRequests.length && !loading && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center">
                    <BuildingStorefrontIcon className="w-9 h-9 mx-auto text-gray-300 dark:text-slate-600 mb-2" />
                    <div className="text-sm font-semibold text-gray-700 dark:text-slate-300">
                      {total === 0 ? "No shop approval requests" : "No matching requests"}
                    </div>
                    <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                      {total === 0
                        ? "When a booker adds a new shop from their phone, it appears here for approval."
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
            Page {page} of {lastPage} — {total} request{total === 1 ? "" : "s"}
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

        {!canDecide && (
          <p className="text-xs text-gray-500 dark:text-slate-400">
            You can view requests but need the booker-manage permission to approve or reject them.
          </p>
        )}
      </GlassCard>

      {/* REJECT MODAL */}
      {rejectTarget && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget && !actionBusy) {
              setRejectTarget(null);
              setRejectReason("");
            }
          }}
        >
          <div className="w-full max-w-md rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-5 space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-gray-900 dark:text-white">
                Reject shop &ldquo;{rejectTarget.shop_name}&rdquo;
              </h3>
              <button
                type="button"
                onClick={() => !actionBusy && setRejectTarget(null)}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleReject} className="space-y-3">
              <div className="space-y-1">
                <label className="block text-xs font-semibold text-gray-700 dark:text-slate-300">
                  Rejection reason (required — shown to the booker)
                </label>
                <GlassInput
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="e.g. Not in our delivery area"
                  className="w-full text-xs sm:text-sm"
                  autoFocus
                />
              </div>
              <div className="flex items-center gap-2">
                <GlassBtn
                  type="submit"
                  disabled={actionBusy !== null}
                  className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                >
                  {actionBusy === `reject:${rejectTarget.id}` ? "Rejecting…" : "Reject Shop"}
                </GlassBtn>
                <GlassBtn type="button" disabled={actionBusy !== null} onClick={() => setRejectTarget(null)}>
                  Cancel
                </GlassBtn>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
