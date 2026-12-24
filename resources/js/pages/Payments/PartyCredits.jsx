// resources/js/pages/Payments/PartyCredits.jsx
// Party Credits overview — port of the .NET Windows app's PartyCredits page
// (resources/js/pages/Payments/PartyCredits.jsx in native-win).
//
// One row per party with a net due (ledger-based, see
// server/src/routes/partyCredits.js) or unapplied payment credit, with the
// same columns, filters and sort orders as .NET: party-type tabs, search,
// status (all / overdue only), min due, sort (highest / lowest / overdue /
// name A-Z). Clicking a row opens the due-details modal, which loads
// GET /api/payments/party-due-details for that party.
//
// Extra vs .NET: an "Available Credit" column and an "Unapplied Credit" KPI
// card (the payments-table credit side: SUM(unapplied_amount) over posted
// payments), plus Credit Used in the modal summary strip. The backend also
// lists parties that hold unapplied credit but have no net due; .NET lists
// due > 0 only.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import Select from "react-select";
import { useNavigate } from "react-router-dom";
import { IconCash as BanknotesIcon, IconRefresh as ArrowPathIcon, IconSearch as MagnifyingGlassIcon, IconX as XMarkIcon, IconUsersGroup as UserGroupIcon, IconBuildingStore as BuildingStorefrontIcon, IconAlertTriangle as ExclamationTriangleIcon, IconFileText as DocumentTextIcon, IconExternalLink as ArrowTopRightOnSquareIcon, IconClock as ClockIcon, IconWallet as WalletIcon } from "@tabler/icons-react";
import { useTheme } from "@/context/ThemeContext";
import { useCurrency } from "@/context/CurrencyContext";
import { getThemeButtonClasses } from "@/utils/buttonStyles";
import { GlassCard, GlassSectionHeader } from "@/components";
import { usePermissions } from "@/api/usePermissions.js";

const STATUS_OPTIONS = [
  { value: "all", label: "All Due Balances" },
  { value: "overdue", label: "Overdue Only" },
];

const SORT_OPTIONS = [
  { value: "highest", label: "Highest Due" },
  { value: "lowest", label: "Lowest Due" },
  { value: "overdue", label: "Highest Overdue" },
  { value: "name_asc", label: "Name (A-Z)" },
];

const PARTY_TABS = [
  { id: "all", label: "All Parties" },
  { id: "customer", label: "Customers (Receivable)" },
  { id: "supplier", label: "Suppliers (Payable)" },
];

const EMPTY_SUMMARY = {
  total_due: 0,
  supplier_total: 0,
  supplier_count: 0,
  customer_total: 0,
  customer_count: 0,
  overdue_total: 0,
  party_count: 0,
  total_available_credit: 0,
  total_credit_used: 0,
  total_credit: 0,
};

export default function PartyCreditsPage() {
  const { isDark, theme } = useTheme();
  const { formatCurrency } = useCurrency();
  const { has } = usePermissions();
  const navigate = useNavigate();
  const canCreatePayment = has("payment.create");

  const themeColors = useMemo(() => ({
    primary: theme?.primary_color || "#3b82f6",
    primaryHover: theme?.primary_hover || "#2563eb",
    secondary: theme?.secondary_color || "#8b5cf6",
    secondaryHover: theme?.secondary_hover || "#7c3aed",
    tertiary: theme?.tertiary_color || "#06b6d4",
    tertiaryHover: theme?.tertiary_hover || "#0891b2",
    danger: theme?.danger_color || "#ef4444",
    dangerHover: "#dc2626",
  }), [theme]);

  const getButtonClasses = useMemo(
    () => getThemeButtonClasses(theme?.button_style || "modern", themeColors, isDark),
    [theme, themeColors, isDark]
  );
  const btnPrimary = getButtonClasses.primary;
  const btnSecondary = getButtonClasses.secondary;

  const selectStyles = useMemo(() => ({
    control: (base) => ({
      ...base,
      backgroundColor: isDark ? "#1e293b" : "#ffffff",
      borderColor: isDark ? "#475569" : "#d1d5db",
      color: isDark ? "#e2e8f0" : "#111827",
      minHeight: "38px",
      boxShadow: "none",
    }),
    singleValue: (base) => ({ ...base, color: isDark ? "#e2e8f0" : "#111827" }),
    menu: (base) => ({ ...base, backgroundColor: isDark ? "#1e293b" : "#ffffff", zIndex: 50 }),
    option: (base, state) => ({
      ...base,
      backgroundColor: state.isFocused ? (isDark ? "#334155" : "#f1f5f9") : "transparent",
      color: isDark ? "#e2e8f0" : "#111827",
    }),
    input: (base) => ({ ...base, color: isDark ? "#e2e8f0" : "#111827" }),
    placeholder: (base) => ({ ...base, color: isDark ? "#64748b" : "#9ca3af" }),
  }), [isDark]);

  const inputCls = `h-[38px] px-3 rounded-lg border text-sm focus:outline-none focus:ring-2 ${
    isDark
      ? "bg-slate-800 border-slate-600 text-slate-100 focus:ring-blue-500/40 placeholder-slate-500"
      : "bg-white border-slate-300 text-slate-900 focus:ring-blue-500/40 placeholder-slate-400"
  }`;

  // ── Filters ────────────────────────────────────────────────────────────
  const [partyType, setPartyType] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  const [sortBy, setSortBy] = useState("highest");
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [minAmount, setMinAmount] = useState("");

  // ── Data ───────────────────────────────────────────────────────────────
  const [rows, setRows] = useState([]);
  const [summary, setSummary] = useState(EMPTY_SUMMARY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  // ── Detail modal ───────────────────────────────────────────────────────
  const [selectedParty, setSelectedParty] = useState(null);
  const [detailData, setDetailData] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState("");

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchInput.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const fetchPartyCredits = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = { party_type: partyType, status: statusFilter, sort: sortBy };
      if (debouncedSearch) params.search = debouncedSearch;
      if (minAmount !== "" && !Number.isNaN(Number(minAmount))) params.min_amount = Number(minAmount);
      const res = await axios.get("/api/payments/party-credits", { params });
      setRows(res.data?.rows || []);
      setSummary(res.data?.summary || EMPTY_SUMMARY);
    } catch (err) {
      setError(err.response?.data?.message || "Failed to load party credit balances.");
    } finally {
      setLoading(false);
    }
  }, [partyType, statusFilter, sortBy, debouncedSearch, minAmount]);

  useEffect(() => { fetchPartyCredits(); }, [fetchPartyCredits]);

  const openPartyModal = async (party) => {
    setSelectedParty(party);
    setDetailData(null);
    setDetailError("");
    setDetailLoading(true);
    try {
      const res = await axios.get("/api/payments/party-due-details", {
        params: { party_type: party.party_type, party_id: party.party_id },
      });
      setDetailData(res.data);
    } catch (err) {
      setDetailError(err.response?.data?.message || "Failed to load party due breakdown.");
    } finally {
      setDetailLoading(false);
    }
  };

  const closePartyModal = () => {
    setSelectedParty(null);
    setDetailData(null);
    setDetailError("");
  };

  const clearFilters = () => {
    setPartyType("all");
    setStatusFilter("all");
    setSortBy("highest");
    setSearchInput("");
    setDebouncedSearch("");
    setMinAmount("");
  };

  const hasActiveFilters =
    partyType !== "all" || statusFilter !== "all" || sortBy !== "highest" ||
    searchInput !== "" || minAmount !== "";

  const muted = isDark ? "text-slate-400" : "text-slate-500";
  const heading = isDark ? "text-slate-100" : "text-slate-900";

  return (
    <div className="space-y-5 px-1">
      {/* ── Page Header ────────────────────────────────────────────────── */}
      <GlassSectionHeader
        title="Party Credits"
        right={
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={fetchPartyCredits}
              disabled={loading}
              className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium ${btnSecondary.className}`}
              style={btnSecondary.style}
            >
              <ArrowPathIcon className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>
            {canCreatePayment && (
              <button
                type="button"
                onClick={() => navigate("/payments")}
                className={`flex items-center gap-2 px-4 py-2.5 text-sm font-semibold ${btnPrimary.className}`}
                style={btnPrimary.style}
              >
                <BanknotesIcon className="w-4 h-4" />
                Record Payment
              </button>
            )}
          </div>
        }
      />
      <p className={`text-sm ${muted} -mt-3`}>
        Net outstanding due to collect from customers or owed to suppliers, plus
        each party&apos;s unapplied payment credit. Click any row for open invoices
        and due details.
      </p>

      {/* ── KPI Cards ──────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
        <GlassCard className="p-4 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <BanknotesIcon className="w-4 h-4 text-blue-500 shrink-0" />
            <p className="text-xs uppercase tracking-wide font-medium truncate text-blue-600 dark:text-blue-400">Total Due (Filtered)</p>
          </div>
          <p className="text-lg sm:text-2xl font-bold font-mono truncate text-blue-600 dark:text-blue-400">
            {formatCurrency(summary.total_due)}
          </p>
          <p className={`text-xs ${muted} mt-1 truncate`}>
            Across {summary.party_count} {summary.party_count === 1 ? "party" : "parties"}
          </p>
        </GlassCard>
        <GlassCard className="p-4 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <UserGroupIcon className="w-4 h-4 text-emerald-500 shrink-0" />
            <p className="text-xs uppercase tracking-wide font-medium truncate text-emerald-600 dark:text-emerald-400">To Collect (Customers)</p>
          </div>
          <p className="text-lg sm:text-2xl font-bold font-mono truncate text-emerald-600 dark:text-emerald-400">
            {formatCurrency(summary.customer_total)}
          </p>
          <p className={`text-xs ${muted} mt-1 truncate`}>
            {summary.customer_count} {summary.customer_count === 1 ? "customer" : "customers"} with due
          </p>
        </GlassCard>
        <GlassCard className="p-4 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <BuildingStorefrontIcon className="w-4 h-4 text-amber-500 shrink-0" />
            <p className="text-xs uppercase tracking-wide font-medium truncate text-amber-600 dark:text-amber-400">Owed to Suppliers</p>
          </div>
          <p className="text-lg sm:text-2xl font-bold font-mono truncate text-amber-600 dark:text-amber-400">
            {formatCurrency(summary.supplier_total)}
          </p>
          <p className={`text-xs ${muted} mt-1 truncate`}>
            {summary.supplier_count} {summary.supplier_count === 1 ? "supplier" : "suppliers"} with due
          </p>
        </GlassCard>
        <GlassCard className="p-4 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <ExclamationTriangleIcon className="w-4 h-4 text-rose-500 shrink-0" />
            <p className="text-xs uppercase tracking-wide font-medium truncate text-rose-600 dark:text-rose-400">Overdue Portion</p>
          </div>
          <p className="text-lg sm:text-2xl font-bold font-mono truncate text-rose-600 dark:text-rose-400">
            {formatCurrency(summary.overdue_total)}
          </p>
          <p className={`text-xs ${muted} mt-1 truncate`}>Past invoice due date</p>
        </GlassCard>
        <GlassCard className="p-4 min-w-0">
          <div className="flex items-center gap-2 mb-1">
            <WalletIcon className="w-4 h-4 text-teal-500 shrink-0" />
            <p className="text-xs uppercase tracking-wide font-medium truncate text-teal-600 dark:text-teal-400">Unapplied Credit</p>
          </div>
          <p className="text-lg sm:text-2xl font-bold font-mono truncate text-teal-600 dark:text-teal-400">
            {formatCurrency(summary.total_available_credit)}
          </p>
          <p className={`text-xs ${muted} mt-1 truncate`}>
            {formatCurrency(summary.total_credit_used)} already applied
          </p>
        </GlassCard>
      </div>

      {/* ── Filters ────────────────────────────────────────────────────── */}
      <GlassCard className="px-4 py-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className={`inline-flex rounded-lg p-1 ${isDark ? "bg-slate-900" : "bg-gray-100"}`}>
            {PARTY_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setPartyType(tab.id)}
                className={`karobar-tab karobar-tab-surface px-3 py-1.5 rounded-md text-xs sm:text-sm font-medium transition-colors cursor-pointer ${
                  partyType === tab.id
                    ? "is-active shadow-sm"
                    : `${muted} hover:${heading}`
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
          {hasActiveFilters && (
            <button
              type="button"
              onClick={clearFilters}
              className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
            >
              Reset filters
            </button>
          )}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-3">
          <div className="lg:col-span-5 relative">
            <MagnifyingGlassIcon className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search party name, phone, or email..."
              className={`${inputCls} w-full pl-9 pr-8`}
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput("")}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <XMarkIcon className="w-4 h-4" />
              </button>
            )}
          </div>
          <div className="lg:col-span-3">
            <Select
              value={STATUS_OPTIONS.find((o) => o.value === statusFilter) || STATUS_OPTIONS[0]}
              onChange={(opt) => setStatusFilter(opt ? opt.value : "all")}
              options={STATUS_OPTIONS}
              styles={selectStyles}
              isSearchable={false}
              aria-label="Filter by due status"
            />
          </div>
          <div className="lg:col-span-2">
            <input
              type="number"
              min="0"
              step="any"
              value={minAmount}
              onChange={(e) => setMinAmount(e.target.value)}
              placeholder="Min due..."
              className={`${inputCls} w-full`}
            />
          </div>
          <div className="lg:col-span-2">
            <Select
              value={SORT_OPTIONS.find((o) => o.value === sortBy) || SORT_OPTIONS[0]}
              onChange={(opt) => setSortBy(opt ? opt.value : "highest")}
              options={SORT_OPTIONS}
              styles={selectStyles}
              isSearchable={false}
              aria-label="Sort party credit list"
            />
          </div>
        </div>
      </GlassCard>

      {/* ── Table ──────────────────────────────────────────────────────── */}
      <GlassCard className="overflow-hidden">
        {error ? (
          <div className="p-8 text-center text-rose-600 dark:text-rose-400 text-sm">{error}</div>
        ) : loading ? (
          <div className={`p-10 text-center text-sm ${muted}`}>Loading party credit balances...</div>
        ) : rows.length === 0 ? (
          <div className="p-12 text-center">
            <BanknotesIcon className="w-10 h-10 mx-auto text-slate-300 dark:text-slate-600 mb-2" />
            <p className={`text-sm font-medium ${heading}`}>No credit or due balances match your filters.</p>
            <p className={`text-xs ${muted} mt-1`}>All filtered parties are settled, or try resetting your filters.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="index-table w-full text-left border-collapse">
              <thead>
                <tr className={`border-b text-xs font-semibold uppercase tracking-wider ${muted} ${isDark ? "border-slate-700 bg-slate-900/50" : "border-slate-200 bg-slate-50"}`}>
                  <th className="py-3 px-4">Party</th>
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4 text-center">Open Invoices</th>
                  <th className="py-3 px-4">Oldest Due Date</th>
                  <th className="py-3 px-4 text-right">Overdue</th>
                  <th className="py-3 px-4 text-right">Available Credit</th>
                  <th className="py-3 px-4 text-right">Total Due</th>
                  <th className="py-3 px-4 text-right">Action</th>
                </tr>
              </thead>
              <tbody className={`divide-y text-sm ${isDark ? "divide-slate-700/70" : "divide-slate-100"}`}>
                {rows.map((row) => {
                  const isCustomer = row.party_type === "customer";
                  const hasOverdue = row.overdue_amount > 0.01;
                  return (
                    <tr
                      key={`${row.party_type}-${row.party_id}`}
                      onClick={() => openPartyModal(row)}
                      className="hover:bg-blue-50/50 dark:hover:bg-slate-700/40 transition-colors cursor-pointer"
                    >
                      <td className="py-3.5 px-4">
                        <div className={`font-semibold ${heading}`}>{row.party_name}</div>
                        {(row.party_phone || row.party_email) && (
                          <div className={`text-xs ${muted} mt-0.5`}>
                            {[row.party_phone, row.party_email].filter(Boolean).join(" • ")}
                          </div>
                        )}
                      </td>
                      <td className="py-3.5 px-4">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                          isCustomer
                            ? "bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300"
                            : "bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300"
                        }`}>
                          {isCustomer ? "Customer" : "Supplier"}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-center">
                        <span className={`inline-flex items-center justify-center min-w-[28px] px-2 py-0.5 rounded-md text-xs font-semibold ${isDark ? "bg-slate-700 text-slate-200" : "bg-slate-100 text-slate-700"}`}>
                          {row.open_invoices_count}
                        </span>
                      </td>
                      <td className={`py-3.5 px-4 whitespace-nowrap ${muted}`}>
                        {row.oldest_due_date ? (
                          <span className="inline-flex items-center gap-1 text-xs">
                            <ClockIcon className="w-3.5 h-3.5 text-slate-400" />
                            {row.oldest_due_date}
                          </span>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right tabular-nums whitespace-nowrap">
                        {hasOverdue ? (
                          <div>
                            <span className="font-semibold text-rose-600 dark:text-rose-400">
                              {formatCurrency(row.overdue_amount)}
                            </span>
                            <div className="text-[11px] text-rose-500 dark:text-rose-400">
                              {row.overdue_count} {row.overdue_count === 1 ? "invoice" : "invoices"}
                            </div>
                          </div>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right tabular-nums whitespace-nowrap">
                        {row.available_credit > 0.01 ? (
                          <span className="font-semibold text-teal-600 dark:text-teal-400">
                            {formatCurrency(row.available_credit)}
                          </span>
                        ) : (
                          <span className="text-xs text-slate-400">—</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        <span className={`text-base font-bold tabular-nums ${
                          isCustomer ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"
                        }`}>
                          {formatCurrency(row.total_due)}
                        </span>
                      </td>
                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); openPartyModal(row); }}
                          className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${isDark ? "bg-slate-700 text-slate-200 hover:bg-blue-600 hover:text-white" : "bg-slate-100 text-slate-700 hover:bg-blue-600 hover:text-white"}`}
                        >
                          <DocumentTextIcon className="w-3.5 h-3.5" />
                          Details
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      {/* ── Party Due Detail Modal ─────────────────────────────────────── */}
      {selectedParty && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs overflow-y-auto"
          onClick={closePartyModal}
        >
          <div
            className={`w-full max-w-6xl max-h-[92dvh] flex flex-col border shadow-2xl rounded-2xl overflow-hidden ${
              isDark ? "bg-slate-900/95 border-slate-700/80 text-slate-100" : "bg-white border-gray-200 text-gray-900"
            }`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className={`flex items-start justify-between gap-4 px-5 py-4 border-b ${isDark ? "border-slate-700/80 bg-slate-800/50" : "border-gray-200 bg-gray-50"}`}>
              <div>
                <div className="flex items-center gap-2.5 flex-wrap">
                  <h2 className={`text-lg sm:text-xl font-bold ${heading}`}>{selectedParty.party_name}</h2>
                  <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${
                    selectedParty.party_type === "customer"
                      ? "bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300"
                      : "bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300"
                  }`}>
                    {selectedParty.party_type === "customer" ? "Customer (Receivable)" : "Supplier (Payable)"}
                  </span>
                </div>
                {(selectedParty.party_phone || selectedParty.party_email) && (
                  <p className={`text-xs ${muted} mt-1`}>
                    {[selectedParty.party_phone, selectedParty.party_email].filter(Boolean).join(" • ")}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={closePartyModal}
                className={`p-1.5 rounded-lg transition-colors cursor-pointer ${isDark ? "text-slate-400 hover:text-white hover:bg-slate-700/60" : "text-gray-500 hover:text-gray-900 hover:bg-gray-200/70"}`}
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 px-5 py-3.5 border-b border-gray-200 dark:border-slate-700/80">
              {[
                { label: "Total Due", value: formatCurrency(detailData?.total_due ?? selectedParty.total_due), cls: selectedParty.party_type === "customer" ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400" },
                { label: "Overdue Amount", value: formatCurrency(detailData?.total_overdue ?? selectedParty.overdue_amount), cls: "text-rose-600 dark:text-rose-400" },
                { label: "Available Credit", value: formatCurrency(detailData?.available_credit ?? selectedParty.available_credit), cls: "text-teal-600 dark:text-teal-400" },
                { label: "Credit Used", value: formatCurrency(detailData?.credit_used ?? selectedParty.credit_used), cls: heading },
                { label: "Open Items", value: String(detailData?.items?.length ?? selectedParty.open_invoices_count), cls: heading },
                { label: "Credit Terms", value: selectedParty.credit_days ? `${selectedParty.credit_days} days` : "Standard", cls: heading },
              ].map((tile) => (
                <div key={tile.label} className={`p-3 rounded-xl border ${isDark ? "bg-slate-900/60 border-slate-700/70" : "bg-gray-50 border-gray-100"}`}>
                  <div className={`text-[11px] font-semibold uppercase tracking-wider ${muted}`}>{tile.label}</div>
                  <div className={`mt-1 text-lg font-bold tabular-nums ${tile.cls}`}>{tile.value}</div>
                </div>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto p-5">
              {detailLoading ? (
                <div className={`py-12 text-center text-sm ${muted}`}>Loading due breakdown...</div>
              ) : detailError ? (
                <div className="py-10 text-center text-sm text-rose-600 dark:text-rose-400">{detailError}</div>
              ) : !detailData?.items?.length ? (
                <div className={`py-10 text-center text-sm ${muted}`}>No open due items found for this party.</div>
              ) : (
                <div className={`overflow-x-auto border rounded-xl ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                  <table className="index-table w-full text-left border-collapse">
                    <thead>
                      <tr className={`border-b text-xs font-semibold uppercase tracking-wider ${muted} ${isDark ? "border-slate-700 bg-slate-900/60" : "border-gray-200 bg-gray-50"}`}>
                        <th className="py-2.5 px-3.5">Date</th>
                        <th className="py-2.5 px-3.5">Reference</th>
                        <th className="py-2.5 px-3.5">Type</th>
                        <th className="py-2.5 px-3.5">Due Date</th>
                        <th className="py-2.5 px-3.5 text-right">Total</th>
                        <th className="py-2.5 px-3.5 text-right">{selectedParty.party_type === "customer" ? "Received" : "Paid"}</th>
                        <th className="py-2.5 px-3.5 text-right">Due</th>
                        <th className="py-2.5 px-3.5 text-center">Status</th>
                      </tr>
                    </thead>
                    <tbody className={`divide-y text-sm ${isDark ? "divide-slate-700/70" : "divide-slate-100"}`}>
                      {detailData.items.map((item) => (
                        <tr key={item.id} className="hover:bg-gray-50/70 dark:hover:bg-slate-700/30">
                          <td className={`py-2.5 px-3.5 whitespace-nowrap ${muted}`}>{item.date || "—"}</td>
                          <td className={`py-2.5 px-3.5 font-medium whitespace-nowrap ${heading}`}>{item.reference_number || "—"}</td>
                          <td className={`py-2.5 px-3.5 whitespace-nowrap ${muted}`}>{item.type}</td>
                          <td className={`py-2.5 px-3.5 whitespace-nowrap ${muted}`}>{item.due_date || "—"}</td>
                          <td className={`py-2.5 px-3.5 text-right tabular-nums whitespace-nowrap ${muted}`}>{formatCurrency(item.total)}</td>
                          <td className={`py-2.5 px-3.5 text-right tabular-nums whitespace-nowrap ${muted}`}>{formatCurrency(item.paid_or_received)}</td>
                          <td className={`py-2.5 px-3.5 text-right font-semibold tabular-nums whitespace-nowrap ${heading}`}>{formatCurrency(item.due)}</td>
                          <td className="py-2.5 px-3.5 text-center whitespace-nowrap">
                            {item.is_overdue ? (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300">
                                {item.days_overdue}d Overdue
                              </span>
                            ) : (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300">
                                Open
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className={`flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-t ${isDark ? "border-slate-700/80 bg-slate-900/50" : "border-gray-200 bg-gray-50"}`}>
              <button
                type="button"
                onClick={() => {
                  const target = selectedParty.party_type === "customer"
                    ? `/customer-ledger?customer_id=${selectedParty.party_id}`
                    : `/supplier-ledger?supplier_id=${selectedParty.party_id}`;
                  closePartyModal();
                  navigate(target);
                }}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs sm:text-sm font-medium transition-colors cursor-pointer ${isDark ? "border-slate-600 bg-slate-800 text-slate-200 hover:bg-slate-700" : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"}`}
              >
                <ArrowTopRightOnSquareIcon className="w-4 h-4" />
                Open {selectedParty.party_type === "customer" ? "Customer" : "Supplier"} Ledger
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => { closePartyModal(); navigate("/payments"); }}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs sm:text-sm font-semibold ${btnPrimary.className}`}
                  style={btnPrimary.style}
                >
                  <BanknotesIcon className="w-4 h-4" />
                  Record Payment
                </button>
                <button
                  type="button"
                  onClick={closePartyModal}
                  className={`px-3.5 py-2 rounded-lg border text-xs sm:text-sm font-medium transition-colors cursor-pointer ${isDark ? "border-slate-600 bg-slate-800 text-slate-200 hover:bg-slate-700" : "border-gray-300 bg-white text-gray-700 hover:bg-gray-50"}`}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
