// src/pages/purchase-returns/index.jsx
import React, { useEffect, useMemo, useState, useRef, useCallback } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { IconSearch as MagnifyingGlassIcon, IconCirclePlus as PlusCircleIcon, IconRefresh as ArrowPathIcon, IconBuildingStore as BuildingStorefrontIcon, IconCalendar as CalendarIcon, IconCoin as CurrencyDollarIcon, IconX as XMarkIcon, IconChevronsLeft as ChevronDoubleLeftIcon, IconChevronLeft as ChevronLeftIcon, IconChevronRight as ChevronRightIcon, IconChevronsRight as ChevronDoubleRightIcon } from "@tabler/icons-react";
import { usePermissions, Guard } from "@/api/usePermissions.js";
import DocumentHistoryModal from "@/components/DocumentHistoryModal.jsx";
import ShareDocumentModal from "@/components/ShareDocumentModal.jsx";
import DraggableDocument from "@/components/DraggableDocument.jsx";
import RowActionsMenu from "@/components/RowActionsMenu.jsx";
import { DeleteIcon, EditIcon, HistoryIcon, PrintIcon, ReceiptsIcon, ShareIcon, ViewIcon } from "@/components/ActionIcons.jsx";
import { printUrlViaIframe } from "@/utils/printHelper.js";
import { hasShortcutModifier } from "@/utils/shortcutRegistry.js";
// Print through the Settings-selected template (server print-url), never
// window.print() of the on-screen page.
async function printDocumentViaSettings(type, id) {
  try {
    const { data } = await axios.get("/api/share/print-url", { params: { type, id }, cache: false });
    if (data?.url) await printUrlViaIframe(data.url, { mintUrl: "/api/share/print-url", mintParams: { type, id }, title: "Print preview" });
    else toast.error("Failed to generate print link.");
  } catch (err) {
    toast.error(err?.response?.data?.message || "Failed to generate print link.");
  }
}


// Reusable components
import {
  GlassCard,
  GlassSectionHeader,
  GlassToolbar,
  GlassInput,
  GlassBtn,
  TextSearch,
  DeleteConfirmationModal,
} from "@/components";
import { useTheme } from "@/context/ThemeContext";
import { getThemeButtonClasses } from "@/utils/buttonStyles";

// Helper to determine text color based on background brightness
const getContrastText = (hexColor) => {
  // WCAG 2.1 relative-luminance ink choice (shared contract: saturated
  // fill + ink are one pair). The old YIQ 0.5 threshold put white text on
  // saturated blue/green fills below AA (e.g. #5B7CFA, #F43F5E).
  const hex = String(hexColor || "#2563eb").replace("#", "");
  const lin = (i) => {
    const v = (parseInt(hex.substring(i, i + 2), 16) || 0) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  const luminance = 0.2126 * lin(0) + 0.7152 * lin(2) + 0.0722 * lin(4);
  const onWhite = 1.05 / (luminance + 0.05);
  const onDark = (luminance + 0.05) / 0.0559; // #111827 luminance + 0.05
  return onWhite >= onDark ? "#ffffff" : "#111827";
};

const getButtonTextColor = (primaryColor, primaryHoverColor) => {
  return getContrastText(primaryHoverColor || primaryColor);
};

export default function PurchaseReturnsIndex() {
  const [returns, setReturns] = useState([]);
  const [loading, setLoading] = useState(true);

  // search + pagination
  const [qPosted, setQPosted] = useState("");
  const [qSupplier, setQSupplier] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const [total, setTotal] = useState(0);

  // Delete modal state
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deletingReturn, setDeletingReturn] = useState(null);
  const [deleting, setDeleting] = useState(false);

  // View modal state
  const [viewingReturn, setViewingReturn] = useState(null);
  const [loadingView, setLoadingView] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [sharingReturnId, setSharingReturnId] = useState(null);

  const navigate = useNavigate();
  const { id: routeId } = useParams();

  // AbortController for fetches
  const controllerRef = useRef(null);

  // permissions
  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () =>
      (typeof canFor === "function" ? canFor("purchase-return") : {
        view: false, create: false, update: false, delete: false, import: false, export: false
      }),
    [canFor]
  );

  // Get theme colors
  const { theme, isDark } = useTheme();

  // Memoize theme colors for performance
  const themeColors = useMemo(() => {
    if (!theme) {
      return {
        primary: '#3b82f6',
        primaryHover: '#2563eb',
        primaryLight: '#dbeafe',
        secondary: '#8b5cf6',
        secondaryHover: '#7c3aed',
        secondaryLight: '#ede9fe',
        danger: '#ef4444',
        dangerHover: '#dc2626',
        dangerLight: '#fee2e2',
        tertiary: '#06b6d4',
        tertiaryHover: '#0891b2',
        tertiaryLight: '#cffafe',
      };
    }
    return {
      primary: theme.primary_color || '#3b82f6',
      primaryHover: theme.primary_hover || '#2563eb',
      primaryLight: theme.primary_light || '#dbeafe',
      secondary: theme.secondary_color || '#8b5cf6',
      secondaryHover: theme.secondary_hover || '#7c3aed',
      secondaryLight: theme.secondary_light || '#ede9fe',
      tertiary: theme.tertiary_color || '#06b6d4',
      tertiaryHover: theme.tertiary_hover || '#0891b2',
      tertiaryLight: theme.tertiary_light || '#cffafe',
      danger: theme.danger_color || '#ef4444',
      dangerHover: '#dc2626',
      dangerLight: '#fee2e2',
    };
  }, [theme]);

  // Calculate text colors based on background brightness
  const primaryTextColor = useMemo(() =>
    getButtonTextColor(themeColors.primary, themeColors.primaryHover),
    [themeColors.primary, themeColors.primaryHover]
  );

  const secondaryTextColor = useMemo(() =>
    getButtonTextColor(themeColors.secondary, themeColors.secondaryHover),
    [themeColors.secondary, themeColors.secondaryHover]
  );

  const dangerTextColor = useMemo(() =>
    getButtonTextColor(themeColors.danger, themeColors.dangerHover),
    [themeColors.danger, themeColors.dangerHover]
  );

  // Get button style from theme
  const buttonStyle = theme?.button_style || 'modern';

  // Get button style classes and styles based on theme button_style
  const getButtonClasses = useMemo(
    () => getThemeButtonClasses(buttonStyle, themeColors, isDark),
    [buttonStyle, themeColors, isDark]
  );

  const btnPrimary = getButtonClasses.primary;
  const btnSecondary = getButtonClasses.secondary;
  const btnDanger = getButtonClasses.danger;

  // Fetch returns
  const fetchReturns = useCallback(async (signal) => {
    if (permsLoading || !can.view) {
      setReturns([]);
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const res = await axios.get("/api/purchase-returns", { signal, params: { per_page: 200, page: 1 } });
      // Fetch every page: imported history exceeds the old 500-row cap.
      if (res.data?.total > (res.data?.data?.length || 0)) {
        const pages = Math.ceil(res.data.total / 200);
        const rest = await Promise.all(Array.from({ length: pages - 1 }, (_, i) =>
          axios.get("/api/purchase-returns", { signal, params: { per_page: 200, page: i + 2 } })));
        res.data.data = [...res.data.data, ...rest.flatMap((r) => r.data?.data || [])];
      }
      const data = Array.isArray(res.data) ? res.data : (Array.isArray(res.data?.data) ? res.data.data : []);
      setReturns(data);
      setTotal(res.data?.total ?? data.length);
    } catch (e) {
      if (axios.isCancel?.(e)) return;
      const status = e?.response?.status;
      if (status === 403) toast.error("You don't have permission to view purchase returns.");
      else toast.error("Failed to fetch purchase returns");
      setReturns([]);
    } finally {
      setLoading(false);
    }
  }, [permsLoading, can.view]);

  // Initial fetch
  useEffect(() => {
    if (permsLoading || !can.view) return;
    const ctrl = new AbortController();
    controllerRef.current = ctrl;
    fetchReturns(ctrl.signal);
    return () => ctrl.abort();
  }, [fetchReturns, permsLoading, can.view]);

  // Alt+N -> create
  useEffect(() => {
    const onKeyDown = (e) => {
      if (!hasShortcutModifier(e)) return;
      const key = (e.key || "").toLowerCase();
      if (key !== "n") return;
      const tag = (e.target?.tagName || "").toLowerCase();
      const isTyping = ["input", "textarea", "select"].includes(tag) || e.target?.isContentEditable;
      if (isTyping) return;
      if (!can.create) return;
      e.preventDefault();
      navigate("/purchase-returns/create");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [navigate, can.create]);

  // ===== search + pagination =====
  const norm = (v) => (v ?? "").toString().toLowerCase().trim();
  const filtered = useMemo(() => {
    const nPosted = norm(qPosted);
    const nSupp = norm(qSupplier);
    return returns.filter((r) => {
      const posted = norm(r.posted_number);
      const supplier = norm(r.supplier?.name);
      return posted.includes(nPosted) && supplier.includes(nSupp);
    });
  }, [returns, qPosted, qSupplier]);

  useEffect(() => { setPage(1); }, [qPosted, qSupplier]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  useEffect(() => { if (page > pageCount) setPage(pageCount); }, [page, pageCount]);

  const start = (page - 1) * pageSize;
  const paged = filtered.slice(start, start + pageSize);

  // ===== view modal handlers =====
  const handleOpenView = useCallback(async (id) => {
    if (!id) return;
    setLoadingView(true);
    try {
      const res = await axios.get(`/api/purchase-returns/${id}`);
      setViewingReturn(res.data);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to load purchase return details");
    } finally {
      setLoadingView(false);
    }
  }, []);

  const handleCloseView = useCallback(() => {
    setViewingReturn(null);
    if (routeId) {
      navigate("/purchase-returns", { replace: true });
    }
  }, [routeId, navigate]);

  useEffect(() => {
    if (routeId && !permsLoading && can.view) {
      handleOpenView(routeId);
    }
  }, [routeId, permsLoading, can.view, handleOpenView]);

  // ===== delete modal handlers =====
  const openDeleteModal = (ret) => {
    if (!can.delete) return toast.error("You don't have permission to delete returns.");
    setDeletingReturn({ id: ret.id, name: ret.posted_number });
    setDeleteModalOpen(true);
  };

  const closeDeleteModal = () => {
    setDeleteModalOpen(false);
    setDeletingReturn(null);
  };

  const handleConfirmDelete = async (password) => {
    if (!deletingReturn?.id) return;
    if (!can.delete) return toast.error("You don't have permission to delete returns.");

    try {
      await axios.post("/api/auth/confirm-password", { password });
      await axios.delete(`/api/purchase-returns/${deletingReturn.id}`);
      toast.success("Return deleted successfully");
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("cash-drawer-changed"));
      }
      closeDeleteModal();

      if (controllerRef.current) controllerRef.current.abort();
      const ctrl = new AbortController();
      controllerRef.current = ctrl;
      fetchReturns(ctrl.signal);
    } catch (err) {
      const status = err?.response?.status;
      const apiMsg =
        err?.response?.data?.message ||
        (status === 422 ? "Incorrect password" : status === 403 ? "You don't have permission to delete returns." : "Failed to delete return");
      toast.error(apiMsg);
    }
  };

  // Format date with alphabetic month (e.g., "1 Jan 2024" or "15 Feb 2024")
  const formatDate = (dateStr) => {
    if (!dateStr) return "-";
    const date = new Date(dateStr);
    if (isNaN(date.getTime())) return dateStr;

    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const day = date.getDate();
    const month = months[date.getMonth()];
    const year = date.getFullYear();

    return `${day} ${month} ${year}`;
  };

  // Check if has actions
  const hasActions = can.view || can.update || can.delete;

  if (permsLoading) return <div className="p-6">Loading…</div>;
  if (!can.view) return <div className="p-6 text-sm text-gray-700">You don't have permission to view purchase returns.</div>;

  return (
    <div className="purchase-return-list sale-invoice-list space-y-4">
      {/* ===== Premium Gradient Hero Header ===== */}
      <div
        className="sale-list-header relative overflow-hidden"

      >
        {/* Decorative blurred blobs */}
        <div
          className="absolute -top-16 -right-16 w-64 h-64 rounded-full opacity-30 blur-3xl pointer-events-none"
          style={{ backgroundColor: "#ffffff" }}
        />
        <div
          className="absolute -bottom-20 -left-10 w-72 h-72 rounded-full opacity-20 blur-3xl pointer-events-none"
          style={{ backgroundColor: themeColors.tertiary }}
        />

        {/* Hero Top */}
        <div className="relative flex flex-wrap items-center justify-between gap-2 px-5 py-4">
          <div className="flex items-center gap-3">
            <div
              className="p-2.5 rounded-xl shadow-inner"
              style={{ backgroundColor: "rgba(255,255,255,0.18)", backdropFilter: "blur(4px)" }}
            >
              <ReceiptsIcon className="w-6 h-6 text-white" />
            </div>
            <div>
              <h1 className="text-xl font-extrabold tracking-wide text-white leading-none">Purchase Returns</h1>
              <p className="text-xs text-white/80 mt-1">{loading && returns.length === 0 ? "…" : total} return(s) in records</p>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => {
                if (controllerRef.current) controllerRef.current.abort();
                const ctrl = new AbortController();
                controllerRef.current = ctrl;
                fetchReturns(ctrl.signal);
              }}
              className="products-action theme-btn-tertiary"
              title="Refresh"
              aria-label="Refresh purchase returns"
            >
              <ArrowPathIcon className="w-4 h-4" />
              <span>Refresh</span>
            </button>

            <Guard when={can.create}>
              <Link
                to="/purchase-returns/create"
                title="Add Return (Alt+N)"
                aria-keyshortcuts="Alt+N"
                className="products-action products-action-primary theme-btn-primary"
              >
                <PlusCircleIcon className="w-4 h-4" />
                <span>Add Return</span>
              </Link>
            </Guard>
          </div>
        </div>

        {/* Integrated Search Bar */}
        <div className="relative px-5 pb-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 rounded-xl p-3"
            style={{ backgroundColor: "rgba(255,255,255,0.12)", backdropFilter: "blur(8px)", border: "1px solid rgba(255,255,255,0.15)" }}>
            <div className="relative">
              <div className="absolute inset-y-0 left-3 flex items-center pointer-events-none">
                <ReceiptsIcon className="w-4 h-4 text-white/70" />
              </div>
              <input
                type="text"
                aria-label="Search by posted number"
                value={qPosted}
                onChange={(e) => setQPosted(e.target.value)}
                placeholder="Search by Posted No (e.g., PRRET-0001)…"
                className="w-full h-10 pl-9 pr-3 rounded-lg text-sm text-white placeholder-white/60 bg-white/15 border border-white/20 backdrop-blur-xs focus:outline-hidden focus:ring-2 focus:ring-white/40"
                autoComplete="off"
              />
            </div>
            <div className="relative">
              <div className="absolute inset-y-0 left-3 flex items-center pointer-events-none">
                <BuildingStorefrontIcon className="w-4 h-4 text-white/70" />
              </div>
              <input
                type="text"
                aria-label="Search by supplier"
                value={qSupplier}
                onChange={(e) => setQSupplier(e.target.value)}
                placeholder="Search by Supplier…"
                className="w-full h-10 pl-9 pr-3 rounded-lg text-sm text-white placeholder-white/60 bg-white/15 border border-white/20 backdrop-blur-xs focus:outline-hidden focus:ring-2 focus:ring-white/40"
                autoComplete="off"
              />
            </div>
          </div>
        </div>
      </div>

      {/* ===== Returns Table Card ===== */}
      <div className="sale-list-table rounded-2xl overflow-hidden">
        {/* Table Header */}
        <div className="flex items-center justify-between px-4 py-3 bg-gray-50/70 dark:bg-slate-800/70 border-b border-gray-200 dark:border-slate-700">
          <div className="flex items-center gap-2">
            <div className="p-1.5 rounded-lg shadow-xs" style={{ background: `linear-gradient(to bottom right, ${themeColors.secondary}, ${themeColors.secondaryHover})` }}>
              <ReceiptsIcon className="w-4 h-4 text-white" />
            </div>
            <div>
              <span className="text-sm font-semibold text-gray-800 dark:text-gray-200">Return List</span>
              <p className="text-[11px] text-gray-400">
                {loading ? "Loading…" : `${filtered.length === 0 ? 0 : start + 1}-${Math.min(filtered.length, start + pageSize)} of ${filtered.length}`}
              </p>
            </div>
          </div>

          {/* Page Size Selector */}
          <div className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-white/70 dark:bg-slate-700/60 border border-gray-200 dark:border-slate-600/40">
            <label className="text-xs font-medium text-gray-500 dark:text-gray-400">Show</label>
            <select
              value={pageSize}
              onChange={(e) => setPageSize(Number(e.target.value))}
              className="h-7 px-2 rounded-sm border-gray-200 dark:border-slate-600 bg-white dark:bg-slate-700 text-xs font-medium text-gray-700 dark:text-gray-200 focus:ring-2 focus:border-transparent cursor-pointer"
              style={{ '--tw-ring-color': themeColors.primary }}
            >
              <option value={10}>10</option>
              <option value={25}>25</option>
              <option value={50}>50</option>
              <option value={100}>100</option>
            </select>
          </div>
        </div>

        <div className="max-h-[65vh] overflow-auto">
          <table className="index-table w-full text-sm">
            <thead className="sticky top-0 bg-white dark:bg-slate-800 z-10 shadow-xs">
              <tr className="text-left">
                <th className="px-3 py-2 font-semibold text-gray-600 dark:text-gray-300 text-xs uppercase tracking-wider">#</th>
                <th className="px-3 py-2 font-semibold text-gray-600 dark:text-gray-300 text-xs uppercase tracking-wider">Posted No</th>
                <th className="px-3 py-2 font-semibold text-gray-600 dark:text-gray-300 text-xs uppercase tracking-wider">Supplier</th>
                <th className="px-3 py-2 font-semibold text-gray-600 dark:text-gray-300 text-xs uppercase tracking-wider">Date</th>
                <th className="px-3 py-2 font-semibold text-right text-gray-600 dark:text-gray-300 text-xs uppercase tracking-wider">Amount</th>
                {hasActions && (
                  <th className="px-3 py-2 font-semibold text-center text-gray-600 dark:text-gray-300 text-xs uppercase tracking-wider w-32">Actions</th>
                )}
              </tr>
            </thead>

            <tbody>
              {paged.length === 0 && !loading && (
                <tr>
                  <td className="px-3 py-12 text-center" colSpan={hasActions ? 6 : 5}>
                    <div className="flex flex-col items-center gap-2">
                      <ReceiptsIcon className="w-8 h-8 text-gray-400" />
                      <p className="text-sm text-gray-500 dark:text-gray-400">No returns found</p>
                    </div>
                  </td>
                </tr>
              )}

              {loading && (
                <tr>
                  <td className="px-3 py-12 text-center" colSpan={hasActions ? 6 : 5}>
                    <div className="flex flex-col items-center gap-2">
                      <ArrowPathIcon className="w-6 h-6 text-gray-400 animate-spin" />
                      <p className="text-sm text-gray-500 dark:text-gray-400">Loading...</p>
                    </div>
                  </td>
                </tr>
              )}

              {paged.map((ret, idx) => {
                const retTotal = Number(ret.total ?? 0);

                return (
                  <tr
                    key={ret.id}
                    className="transition-colors row-debit border-b border-gray-100 dark:border-slate-600/30"
                  >
                    <td className="px-3 py-3 text-gray-600 dark:text-gray-300">
                      {start + idx + 1}
                    </td>
                    <td className="px-3 py-3">
                      <button
                        type="button"
                        onClick={() => handleOpenView(ret.id)}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium hover:opacity-80 transition-opacity cursor-pointer"
                        style={{
                          backgroundColor: themeColors.secondaryLight,
                          color: themeColors.secondary
                        }}
                        title="View Purchase Return Details"
                      >
                        <ReceiptsIcon className="w-3.5 h-3.5" />
                        {ret.posted_number || "-"}
                      </button>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-2">
                        <BuildingStorefrontIcon
                          className="w-4 h-4"
                          style={{ color: themeColors.tertiary }}
                        />
                        <span className="text-gray-800 dark:text-gray-200">{ret.supplier?.name ?? "N/A"}</span>
                      </div>
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-2">
                        <CalendarIcon
                          className="w-4 h-4"
                          style={{ color: themeColors.tertiary }}
                        />
                        <span className="text-gray-800 dark:text-gray-200">{formatDate(ret.date)}</span>
                      </div>
                    </td>
                    <td className="px-3 py-3 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <CurrencyDollarIcon
                          className="w-4 h-4"
                          style={{ color: themeColors.primary }}
                        />
                        <span className="font-semibold text-gray-800 dark:text-gray-200">
                          {retTotal.toLocaleString()}
                        </span>
                      </div>
                    </td>
                    {hasActions && (
                      <td className="px-3 py-3">
                        {/* Primary: View / Edit / Share. Print and Delete fold into More. */}
                        <RowActionsMenu
                          label={`More actions for purchase return ${ret.posted_number || ret.id}`}
                          primary={(
                            <>
                              {can.view && (
                                <button
                                  type="button"
                                  onClick={() => handleOpenView(ret.id)}
                                  className="products-row-action"
                                  title="View"
                                  aria-label="View purchase return details"
                                >
                                  <ViewIcon className="w-4 h-4"  aria-hidden="true" />
                                </button>
                              )}
                              {can.update && (
                                <Link
                                  to={`/purchase-returns/${ret.id}/edit`}
                                  className="products-row-action"
                                  title="Edit" aria-label="Edit purchase return"
                                >
                                  <EditIcon className="w-4 h-4"  aria-hidden="true" />
                                </Link>
                              )}
                              {can.view && (
                                <button
                                  type="button"
                                  onClick={() => { setSharingReturnId(ret.id); setShareOpen(true); }}
                                  className="products-row-action text-emerald-600 hover:text-emerald-700 hover:bg-emerald-50 dark:hover:bg-emerald-900/30"
                                  title="Share via WhatsApp or Email PDF"
                                  aria-label="Share purchase return"
                                >
                                  <ShareIcon className="w-4 h-4"  aria-hidden="true" />
                                </button>
                              )}
                            </>
                          )}
                          actions={[
                            {
                              key: "print",
                              label: "Print",
                              icon: <PrintIcon className="w-4 h-4" aria-hidden="true" />,
                              onClick: () => printDocumentViaSettings("purchase_return", ret.id),
                              ariaLabel: "Print purchase return",
                            },
                            can.delete && {
                              key: "delete",
                              label: "Delete",
                              icon: <DeleteIcon className="w-4 h-4" aria-hidden="true" />,
                              danger: true,
                              onClick: () => openDeleteModal(ret),
                              ariaLabel: "Delete purchase return",
                            },
                          ]}
                        />
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Compact Pagination */}
        <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 border-t border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-800/50 text-xs">
          <span className="text-gray-500 dark:text-gray-400">
            Page {page} of {pageCount} ({filtered.length} total)
          </span>

          <div className="flex items-center gap-1">
            <button
              onClick={() => setPage(1)}
              disabled={page === 1}
              className={`p-1.5 rounded-sm hover:bg-gray-200 dark:hover:bg-slate-700 ${page === 1 ? 'opacity-40' : ''}`}
            >
              <ChevronDoubleLeftIcon className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              disabled={page === 1}
              className={`p-1.5 rounded-sm hover:bg-gray-200 dark:hover:bg-slate-700 ${page === 1 ? 'opacity-40' : ''}`}
            >
              <ChevronLeftIcon className="w-3.5 h-3.5" />
            </button>

            {/* Page numbers */}
            <div className="flex items-center gap-0.5 mx-1">
              {Array.from({ length: Math.min(5, pageCount) }, (_, i) => {
                let pageNum;
                if (pageCount <= 5) {
                  pageNum = i + 1;
                } else if (page <= 3) {
                  pageNum = i + 1;
                } else if (page >= pageCount - 2) {
                  pageNum = pageCount - 4 + i;
                } else {
                  pageNum = page - 2 + i;
                }
                return (
                  <button
                    key={pageNum}
                    onClick={() => setPage(pageNum)}
                    className={`
                      w-7 h-7 rounded text-xs font-medium transition-all duration-200
                      ${page === pageNum
                        ? "text-white"
                        : "text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-slate-700"
                      }
                    `}
                    style={page === pageNum ? { backgroundColor: themeColors.secondary, color: '#fff' } : {}}
                  >
                    {pageNum}
                  </button>
                );
              })}
            </div>

            <button
              onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
              disabled={page === pageCount}
              className={`p-1.5 rounded-sm hover:bg-gray-200 dark:hover:bg-slate-700 ${page === pageCount ? 'opacity-40' : ''}`}
            >
              <ChevronRightIcon className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setPage(pageCount)}
              disabled={page === pageCount}
              className={`p-1.5 rounded-sm hover:bg-gray-200 dark:hover:bg-slate-700 ${page === pageCount ? 'opacity-40' : ''}`}
            >
              <ChevronDoubleRightIcon className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Delete Confirmation Modal */}
      <DeleteConfirmationModal
        isOpen={deleteModalOpen}
        onClose={closeDeleteModal}
        onConfirm={handleConfirmDelete}
        itemName={deletingReturn?.name || "this return"}
        title="Delete purchase return"
        isDeleting={deleting}
        setIsDeleting={setDeleting}
        tintClasses={{
          red: btnDanger.className,
          glass: getButtonClasses.glass.className
        }}
      />

      {/* Read-Only Purchase Return View Modal */}
      {(viewingReturn || loadingView) && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4"
          onClick={handleCloseView}
        >
          <div
            data-document-surface="true"
            className="bg-white dark:bg-slate-800 rounded-2xl shadow-2xl border border-gray-200 dark:border-slate-700 w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-4 border-b border-gray-200 dark:border-slate-700 bg-gray-50/80 dark:bg-slate-800/80">
              {/* Draggable: grab the return header to drag it to WhatsApp (plain while loading) */}
              <DraggableDocument
                documentType="purchase_return"
                documentId={viewingReturn?.id ?? null}
                title={`Purchase Return ${viewingReturn?.posted_number || ""}`}
                showHint={false}
                surfaceSelector="[data-document-surface]"
              >
              <div className="flex items-center gap-3">
                <div
                  className="p-2 rounded-xl text-white"
                  style={{ backgroundColor: themeColors.secondary }}
                >
                  <ReceiptsIcon className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">
                    {loadingView ? "Loading Return..." : `Purchase Return ${viewingReturn?.posted_number || ""}`}
                  </h2>
                  <p className="text-xs text-gray-500 dark:text-gray-400">
                    {viewingReturn?.date ? formatDate(viewingReturn.date) : ""}
                  </p>
                </div>
              </div>
              </DraggableDocument>
              <div className="flex flex-wrap items-center gap-2">
                {viewingReturn && (
                  <>
                    <button
                      type="button"
                      onClick={() => setHistoryOpen(true)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-100 hover:bg-gray-200 dark:bg-slate-700 dark:hover:bg-slate-600 text-gray-700 dark:text-gray-200 transition-colors"
                    >
                      <HistoryIcon className="w-4 h-4" />
                      History
                    </button>
                    <button
                      type="button"
                      onClick={() => printDocumentViaSettings("purchase_return", viewingReturn.id)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-100 hover:bg-gray-200 dark:bg-slate-700 dark:hover:bg-slate-600 text-gray-700 dark:text-gray-200 transition-colors"
                    >
                      <PrintIcon className="w-4 h-4" />
                      Print
                    </button>
                    <button
                      type="button"
                      onClick={() => { setSharingReturnId(viewingReturn.id); setShareOpen(true); }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-100 hover:bg-gray-200 dark:bg-slate-700 dark:hover:bg-slate-600 text-gray-700 dark:text-gray-200 transition-colors"
                    >
                      <ShareIcon className="w-4 h-4" />
                      PDF / Share
                    </button>
                    <Guard when={can.update}>
                      <Link
                        to={`/purchase-returns/${viewingReturn.id}/edit`}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold text-white transition-colors"
                        style={{ backgroundColor: 'var(--btn-primary-bg)', color: 'var(--btn-primary-ink)' }}
                      >
                        <EditIcon className="w-4 h-4" />
                        Edit
                      </Link>
                    </Guard>
                  </>
                )}
                <button
                  type="button"
                  onClick={handleCloseView}
                  className="p-1.5 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 dark:hover:bg-slate-700"
                  aria-label="Close modal"
                >
                  <XMarkIcon className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* Modal Body */}
            <div className="p-6 overflow-y-auto space-y-5 flex-1">
              {loadingView ? (
                <div className="py-12 flex flex-col items-center justify-center gap-2">
                  <ArrowPathIcon className="w-6 h-6 text-gray-400 animate-spin" />
                  <p className="text-sm text-gray-500">Loading purchase return details...</p>
                </div>
              ) : viewingReturn && (
                <>
                  {/* Metadata Grid */}
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-3 bg-gray-50 dark:bg-slate-700/40 p-4 rounded-xl border border-gray-100 dark:border-slate-700">
                    <div>
                      <div className="text-[11px] font-semibold uppercase text-gray-400">Supplier</div>
                      <div className="text-sm font-semibold text-gray-800 dark:text-gray-100 mt-0.5">
                        {viewingReturn.supplier?.name || "N/A"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase text-gray-400">Original Invoice</div>
                      <div className="text-sm font-semibold text-gray-800 dark:text-gray-100 mt-0.5">
                        {viewingReturn.purchase_invoice?.posted_number || "Open / Direct Return"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase text-gray-400">Settlement Mode</div>
                      <div className="text-sm font-semibold text-gray-800 dark:text-gray-100 mt-0.5 capitalize">
                        {(viewingReturn.settlement_mode || "ledger_credit").replace(/_/g, " ")}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase text-gray-400">Remarks</div>
                      <div className="text-sm text-gray-700 dark:text-gray-200 mt-0.5">
                        {viewingReturn.remarks || "—"}
                      </div>
                    </div>
                  </div>

                  {/* Items Table */}
                  <div className="border border-gray-200 dark:border-slate-700 rounded-xl overflow-x-auto">
                    <table className="index-table w-full text-xs">
                      <thead className="bg-gray-100 dark:bg-slate-700/70 text-gray-600 dark:text-gray-300 uppercase">
                        <tr>
                          <th className="px-3 py-2.5 text-left">#</th>
                          <th className="px-3 py-2.5 text-left">Product</th>
                          <th className="px-3 py-2.5 text-left">Batch</th>
                          <th className="px-3 py-2.5 text-left">Expiry</th>
                          <th className="px-3 py-2.5 text-right">Return Pack</th>
                          <th className="px-3 py-2.5 text-right">Return Units</th>
                          <th className="px-3 py-2.5 text-right">Unit Price</th>
                          <th className="px-3 py-2.5 text-right">Disc %</th>
                          <th className="px-3 py-2.5 text-right">Sub Total</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100 dark:divide-slate-700">
                        {(viewingReturn.items || []).map((it, i) => (
                          <tr key={it.id || i} className="text-gray-700 dark:text-gray-200">
                            <td className="px-3 py-2">{i + 1}</td>
                            <td className="px-3 py-2 font-medium">{it.product?.name || `#${it.product_id}`}</td>
                            <td className="px-3 py-2">{it.batch || "—"}</td>
                            <td className="px-3 py-2">{it.expiry ? formatDate(it.expiry) : "—"}</td>
                            <td className="px-3 py-2 text-right font-semibold">{it.return_pack_quantity ?? 0}</td>
                            <td className="px-3 py-2 text-right font-semibold">{it.return_unit_quantity ?? 0}</td>
                            <td className="px-3 py-2 text-right">{Number(it.unit_purchase_price ?? it.pack_purchase_price ?? 0).toLocaleString()}</td>
                            <td className="px-3 py-2 text-right">{Number(it.item_discount_percentage ?? 0)}%</td>
                            <td className="px-3 py-2 text-right font-semibold">{Number(it.sub_total ?? 0).toLocaleString()}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Summary Totals */}
                  <div className="flex justify-end">
                    <div className="w-full max-w-xs space-y-1.5 text-sm bg-gray-50 dark:bg-slate-700/40 p-4 rounded-xl border border-gray-100 dark:border-slate-700">
                      <div className="flex justify-between text-gray-600 dark:text-gray-300">
                        <span>Gross Amount:</span>
                        <span>{Number(viewingReturn.gross_total ?? viewingReturn.total ?? 0).toLocaleString()}</span>
                      </div>
                      <div className="flex justify-between text-gray-600 dark:text-gray-300">
                        <span>Discount:</span>
                        <span>{Number(viewingReturn.discount_amount ?? 0).toLocaleString()}</span>
                      </div>
                      <div className="flex justify-between text-gray-600 dark:text-gray-300">
                        <span>Tax:</span>
                        <span>{Number(viewingReturn.tax_amount ?? 0).toLocaleString()}</span>
                      </div>
                      <div className="flex justify-between font-bold text-base pt-2 border-t border-gray-200 dark:border-slate-600 text-gray-900 dark:text-white">
                        <span>Net Return Total:</span>
                        <span>{Number(viewingReturn.total ?? 0).toLocaleString()}</span>
                      </div>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      <DocumentHistoryModal
        isOpen={historyOpen && Boolean(viewingReturn?.id)}
        onClose={() => setHistoryOpen(false)}
        entityType="purchase_return"
        entityId={viewingReturn?.id}
        documentNumber={viewingReturn?.posted_number || ""}
      />

      <ShareDocumentModal
        isOpen={shareOpen && Boolean(sharingReturnId || viewingReturn?.id)}
        onClose={() => { setShareOpen(false); setSharingReturnId(null); }}
        documentType="purchase_return"
        documentId={sharingReturnId || viewingReturn?.id}
      />
    </div>
  );
}
