// resources/js/pages/Reports/NarcoticsReport.jsx
// Pakistani Statutory Narcotics & Controlled Drugs Register
// (Drugs Act 1976 / Rule 13 & Schedule G — mandatory 3-year retention).
// Mirrors native-win/resources/js/pages/Reports/NarcoticsReport.jsx:
// six tabs (Chronological register, Stock ledger, Dispensing, Procurement,
// Destruction & Returns, Batch inventory), date-range + product + doctor
// filters, client-side search (CNIC / PMDC / doctor / patient / batch),
// Rx-compliance filter, and the inline Statutory Rx / PMDC / CNIC editor
// which posts to the existing PUT /api/sale-invoices/:id/meta endpoint.
//
// NOTE: the /pdf export returns print-friendly HTML (this Node backend has
// no PDF library), so the export opens it in a new tab for printing /
// save-as-PDF — same substitution as the other Node report pages.
// NOTE: the meta endpoint currently persists only doctor_name / doctor_id /
// doctor_pmdc / doctor_hospital / patient_name; prescription_no,
// patient_cnic, patient_address and pharmacist_name are sent by the Rx
// form but ignored until that endpoint is extended (see
// server/migrations/2026-12-01-narcotics-register.sql).
import { useCallback, useEffect, useMemo, useState } from "react";
import ModernDatePicker from "@/components/ModernDatePicker.jsx";
import { useReportDateParams } from "./useReportDateParams.js";
import { reportCountLabel } from "./reportCountLabel.js";
import axios from "axios";
import toast from "react-hot-toast";
import { usePermissions, Guard } from "@/api/usePermissions";
import { useTheme } from "@/context/ThemeContext";
import { IconDownload as ArrowDownOnSquareIcon, IconRefresh as ArrowPathIcon, IconPencil as PencilSquareIcon, IconFileText as DocumentTextIcon, IconSearch as MagnifyingGlassIcon, IconLayoutGrid as Squares2X2Icon, IconUser as UserIcon, IconX as XMarkIcon } from "@tabler/icons-react";
import DoctorSearch from "@/components/DoctorSearch.jsx";

const todayStr = () => new Date().toISOString().split("T")[0];
const firstDayOfMonthStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
};
const n = (v) => (isFinite(Number(v)) ? Number(v) : 0);
const fmtInt = (v) => n(v).toLocaleString(undefined, { maximumFractionDigits: 0 });

const EMPTY_DATA = {
  period: { from: firstDayOfMonthStr(), to: todayStr() },
  store_license: {},
  summary: {},
  chronological_register: [],
  product_registers: [],
  stock_ledger: [],
  dispensing_register: [],
  procurement_register: [],
  destruction_and_returns: [],
  batch_inventory: [],
  narcotic_products: [],
};

const TABS = [
  { key: "chronological", label: "Chronological Register" },
  { key: "ledger", label: "Stock Ledger" },
  { key: "dispensing", label: "Dispensing (Rx)" },
  { key: "procurement", label: "Procurement" },
  { key: "destruction", label: "Destruction & Returns" },
  { key: "batches", label: "Batch Inventory (FEFO)" },
];

export default function NarcoticsReport() {
  const { theme } = useTheme();

  // Filters (SQ7-BUG-04: init from ?from=/?to= when present; the mount
  // fetch below already loads with these dates)
  const [from, setFrom, to, setTo, hadUrlParams] = useReportDateParams(firstDayOfMonthStr(), todayStr());
  const [selectedProduct, setSelectedProduct] = useState("");
  const [doctorValue, setDoctorValue] = useState(null);
  const [doctorSearchOpen, setDoctorSearchOpen] = useState(false);
  const [complianceFilter, setComplianceFilter] = useState("all"); // all | compliant | missing_rx
  const [searchQuery, setSearchQuery] = useState("");
  const [activeTab, setActiveTab] = useState("chronological");

  // Data state
  const [loading, setLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [data, setData] = useState(EMPTY_DATA);

  // Inline Statutory Rx / PMDC / CNIC editor modal state
  const [editingRxRow, setEditingRxRow] = useState(null);
  const [rxForm, setRxForm] = useState({
    doctor_name: "",
    doctor_pmdc: "",
    doctor_hospital: "",
    patient_name: "",
    patient_cnic: "",
    patient_address: "",
    prescription_no: "",
    pharmacist_name: "",
  });
  const [savingRx, setSavingRx] = useState(false);

  // Permissions
  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () =>
      (typeof canFor === "function"
        ? canFor("report.narcotics")
        : { view: false, export: false }),
    [canFor]
  );
  const canEditRx = useMemo(
    () =>
      (typeof canFor === "function" ? canFor("report.sale-detail") : { edit: false })
        .edit === true,
    [canFor]
  );

  const themeColors = useMemo(() => {
    if (!theme) return { primary: "#2563eb", primaryHover: "#1d4ed8" };
    return {
      primary: theme.primary_color || "#2563eb",
      primaryHover: theme.primary_hover || "#1d4ed8",
    };
  }, [theme]);

  /* ============ Fetch report ============ */
  const fetchReport = useCallback(
    async (overrideFrom, overrideTo, overrideProduct, overrideDoctorId, skipPermCheck = false) => {
      if (!skipPermCheck && !can.view) return toast.error("You don't have permission to view this report.");
      const qFrom = overrideFrom ?? from;
      const qTo = overrideTo ?? to;
      const qProd = overrideProduct !== undefined ? overrideProduct : selectedProduct;
      const qDoc = overrideDoctorId !== undefined ? overrideDoctorId : doctorValue?.id;
      if (qFrom > qTo) return toast.error("'From' date cannot be after 'To' date.");

      setLoading(true);
      try {
        const params = { from: qFrom, to: qTo };
        if (qProd) params.product_id = qProd;
        if (qDoc) params.doctor_id = qDoc;
        const { data: res } = await axios.get("/api/reports/narcotics", { params });
        setHasLoaded(true);
        setLoadError(false);
        setData({
          period: res?.period || { from: qFrom, to: qTo },
          store_license: res?.store_license || {},
          summary: res?.summary || {},
          chronological_register: Array.isArray(res?.chronological_register)
            ? res.chronological_register
            : [],
          product_registers: Array.isArray(res?.product_registers)
            ? res.product_registers
            : [],
          stock_ledger: Array.isArray(res?.stock_ledger) ? res.stock_ledger : [],
          dispensing_register: Array.isArray(res?.dispensing_register)
            ? res.dispensing_register
            : [],
          procurement_register: Array.isArray(res?.procurement_register)
            ? res.procurement_register
            : [],
          destruction_and_returns: Array.isArray(res?.destruction_and_returns)
            ? res.destruction_and_returns
            : [],
          batch_inventory: Array.isArray(res?.batch_inventory)
            ? res.batch_inventory
            : [],
          narcotic_products: Array.isArray(res?.narcotic_products)
            ? res.narcotic_products
            : [],
        });
      } catch (err) {
        setLoadError(true);
        toast.error(
          err?.response?.data?.message ||
            "Failed to load Pakistani Statutory Narcotics Register."
        );
      } finally {
        setLoading(false);
      }
    },
    [can.view, from, to, selectedProduct, doctorValue]
  );

  // SWEEP2-A4-BUG-01: same mount auto-fetch restore as NetProfitReport —
  // a dated deep link must load its data once permissions resolve.
  useEffect(() => {
    if (hadUrlParams && !permsLoading && can.view) fetchReport();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading]);

  const applyQuickRange = (preset) => {
    const now = new Date();
    let start = new Date();
    let end = new Date();
    if (preset === "today") {
      // today
    } else if (preset === "this_month") {
      start = new Date(now.getFullYear(), now.getMonth(), 1);
    } else if (preset === "last_month") {
      start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      end = new Date(now.getFullYear(), now.getMonth(), 0);
    } else if (preset === "this_quarter") {
      const qMonth = Math.floor(now.getMonth() / 3) * 3;
      start = new Date(now.getFullYear(), qMonth, 1);
    } else if (preset === "this_year") {
      start = new Date(now.getFullYear(), 0, 1);
    }
    const fStr = start.toISOString().slice(0, 10);
    const tStr = end.toISOString().slice(0, 10);
    setFrom(fStr);
    setTo(tStr);
    fetchReport(fStr, tStr);
  };

  const resetFilters = () => {
    const f = firstDayOfMonthStr();
    const t = todayStr();
    setFrom(f);
    setTo(t);
    setSelectedProduct("");
    setDoctorValue(null);
    setComplianceFilter("all");
    setSearchQuery("");
    fetchReport(f, t, "", null);
  };

  /* ============ PDF export (print-friendly HTML, opened for printing) ============ */
  const exportPdf = async () => {
    if (!can.export) return toast.error("You don't have permission to export PDF.");
    setPdfLoading(true);
    try {
      const res = await axios.get("/api/reports/narcotics/pdf", {
        params: {
          from,
          to,
          product_id: selectedProduct || undefined,
          doctor_id: doctorValue?.id || undefined,
        },
        responseType: "blob",
      });
      const blob = new Blob([res.data], { type: "text/html" });
      const url = URL.createObjectURL(blob);
      const win = window.open(url, "_blank");
      if (!win) {
        const a = document.createElement("a");
        a.href = url;
        a.download = `pakistani-narcotics-register-${from}-to-${to}.html`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      toast.error("Failed to generate Pakistani Statutory Narcotics register.");
    } finally {
      setPdfLoading(false);
    }
  };

  /* ============ CSV export (chronological register) ============ */
  const exportCsv = () => {
    const rows = filteredChrono;
    const head = ["#", "Date", "Drug / Product", "Event / Voucher", "Patient / Supplier", "Doctor / RMP", "Batch", "In", "Out", "Balance"];
    const escCsv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = [
      head.map(escCsv).join(","),
      ...rows.map((r) =>
        [
          r.serial_no, r.date, r.product_name,
          `${r.event_label} (${r.voucher_number})`,
          r.party_name, r.doctor_name, r.batch_number,
          r.qty_in, r.qty_out, r.running_balance,
        ].map(escCsv).join(",")
      ),
    ];
    const blob = new Blob([lines.join("\n")], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `pakistani-narcotics-register-${from}-to-${to}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  /* ============ Client-side search + compliance filter ============ */
  const qNorm = searchQuery.trim().toLowerCase();
  const matchesSearch = (haystack) => {
    if (!qNorm) return true;
    return String(haystack || "").toLowerCase().includes(qNorm);
  };
  const matchesCompliance = (row) => {
    if (complianceFilter === "compliant") return row.is_rx_compliant === true;
    if (complianceFilter === "missing_rx") return row.is_rx_compliant === false;
    return true;
  };

  const filteredChrono = useMemo(() => {
    return (data.chronological_register || []).filter((r) => {
      if (!matchesCompliance(r)) return false;
      if (!qNorm) return true;
      return matchesSearch(
        [r.product_name, r.product_code, r.event_label, r.voucher_number, r.reference_no,
         r.party_name, r.party_cnic_or_phone, r.party_address, r.doctor_name, r.doctor_pmdc,
         r.doctor_hospital, r.batch_number, r.pharmacist_name, r.remarks].filter(Boolean).join(" ")
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.chronological_register, complianceFilter, qNorm]);

  const filteredDispensing = useMemo(() => {
    return (data.dispensing_register || []).filter((r) => {
      if (!matchesCompliance(r)) return false;
      if (!qNorm) return true;
      return matchesSearch(
        [r.product_name, r.product_code, r.posted_number, r.prescription_no, r.date,
         r.doctor_name, r.doctor_pmdc, r.doctor_hospital, r.patient_name, r.patient_cnic,
         r.patient_contact, r.customer_name, r.batch_number, r.dispensed_by].filter(Boolean).join(" ")
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.dispensing_register, complianceFilter, qNorm]);

  const filteredProcurement = useMemo(() => {
    if (!qNorm) return data.procurement_register || [];
    return (data.procurement_register || []).filter((r) =>
      matchesSearch(
        [r.product_name, r.product_code, r.posted_number, r.invoice_number, r.supplier_name,
         r.batch_number, r.supplier_license_or_tax].filter(Boolean).join(" ")
      )
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.procurement_register, qNorm]);

  const filteredDestruction = useMemo(() => {
    if (!qNorm) return data.destruction_and_returns || [];
    return (data.destruction_and_returns || []).filter((r) =>
      matchesSearch(
        [r.product_name, r.product_code, r.document_number, r.event_type, r.party_or_authority,
         r.witness_name, r.batch_number, r.reference_no].filter(Boolean).join(" ")
      )
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.destruction_and_returns, qNorm]);

  const filteredBatches = useMemo(() => {
    if (!qNorm) return data.batch_inventory || [];
    return (data.batch_inventory || []).filter((r) =>
      matchesSearch(
        [r.product_name, r.product_code, r.batch_number, r.expiry_date, r.rack].filter(Boolean).join(" ")
      )
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.batch_inventory, qNorm]);

  /* ============ Rx editor ============ */
  const openRxModal = (row) => {
    setEditingRxRow(row);
    setRxForm({
      doctor_name: row.doctor_name || "",
      doctor_pmdc: row.doctor_pmdc || "",
      doctor_hospital: row.doctor_hospital || "",
      patient_name: row.raw_patient_name ?? row.patient_name ?? row.party_name ?? "",
      patient_cnic: row.raw_patient_cnic ?? row.patient_cnic ?? row.patient_contact ?? "",
      patient_address: row.raw_patient_address ?? row.patient_address ?? row.party_address ?? "",
      prescription_no: row.raw_prescription_no ?? "",
      pharmacist_name: row.raw_pharmacist_name ?? row.dispensed_by ?? "",
    });
  };

  const handleSaveRxMeta = async (e) => {
    e.preventDefault();
    if (!editingRxRow?.sale_invoice_id) return;
    setSavingRx(true);
    try {
      await axios.put(
        `/api/sale-invoices/${editingRxRow.sale_invoice_id}/meta`,
        rxForm
      );
      toast.success(
        `Statutory Rx, PM&DC & Patient CNIC saved for Invoice ${editingRxRow.posted_number || editingRxRow.voucher_number}.`
      );
      setEditingRxRow(null);
      fetchReport();
    } catch (err) {
      toast.error(
        err?.response?.data?.message ||
          "Failed to update statutory prescription particulars."
      );
    } finally {
      setSavingRx(false);
    }
  };

  const summary = data.summary || {};
  const storeLicense = data.store_license || {};
  const tabCounts = {
    chronological: filteredChrono.length,
    ledger: (data.stock_ledger || []).length,
    dispensing: filteredDispensing.length,
    procurement: filteredProcurement.length,
    destruction: filteredDestruction.length,
    batches: filteredBatches.length,
  };

  const statValue = (v) => (hasLoaded ? v : "—");
  const statCards = [
    { label: "Controlled Products", value: statValue(fmtInt(summary.total_narcotic_products)) },
    { label: "Opening Units", value: statValue(fmtInt(summary.opening_units_total)) },
    { label: "Units Purchased", value: statValue(fmtInt(summary.units_purchased)) },
    { label: "Units Dispensed", value: statValue(fmtInt(summary.units_dispensed)) },
    { label: "Closing On Hand", value: statValue(fmtInt(summary.total_units_on_hand)) },
    { label: "Rx Compliance", value: statValue(`${n(summary.compliance_rate).toFixed(1)}%`) },
    { label: "Missing Rx", value: statValue(fmtInt(summary.missing_rx_sales_count)) },
    { label: "Units Disposed", value: statValue(fmtInt(summary.units_disposed)) },
  ];

  return (
    <section className="products-panel">
      <div className="products-heading">
        <div className="flex items-center gap-3 min-w-0">
          <div className="products-identity-icon">
            <DocumentTextIcon className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <h1 className="products-title">Narcotics &amp; Controlled Drugs Register</h1>
            <p className="products-subtitle">
              <Squares2X2Icon className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {storeLicense.store_name || "Karobar Pharmacy"}
                {storeLicense.license_number ? ` · License ${storeLicense.license_number}` : ""}
                {" · "}Drugs Act 1976 / Rule 13 &amp; Schedule G · 3-year retention
                {!hasLoaded && (loadError ? " · Failed to load — click Load Report to retry" : loading ? " · Loading…" : " · Not loaded yet — click Load Report")}
              </span>
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Guard when={can.export}>
            <button
              type="button"
              onClick={exportPdf}
              disabled={pdfLoading || loading}
              className="products-action theme-btn-secondary"
            >
              <ArrowDownOnSquareIcon className="w-4 h-4" />
              <span>{pdfLoading ? "Generating…" : "Export PDF"}</span>
            </button>
          </Guard>
          <button
            type="button"
            onClick={exportCsv}
            disabled={loading || filteredChrono.length === 0}
            className="products-action theme-btn-secondary"
            title="Download the chronological register as CSV"
          >
            <ArrowDownOnSquareIcon className="w-4 h-4" />
            <span>Export CSV</span>
          </button>
          <button
            type="button"
            onClick={resetFilters}
            className="products-action theme-btn-tertiary"
          >
            <ArrowPathIcon className="w-4 h-4" />
            <span>Reset</span>
          </button>
          <Guard when={can.view}>
            <button
              type="button"
              onClick={() => fetchReport()}
              disabled={loading}
              className="products-action products-action-primary theme-btn-primary"
              style={{ background: themeColors.primary }}
            >
              <ArrowPathIcon className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
              <span>{loading ? "Loading…" : "Load Report"}</span>
            </button>
          </Guard>
        </div>
      </div>

      {/* ===== Filters ===== */}
      <div className="products-filter-panel">
        <div className="report-filters">
          <label className="products-filter">
            <span className="products-filter-label">From Date</span>
            <ModernDatePicker size="h38" value={from} onChange={setFrom} />
          </label>
          <label className="products-filter">
            <span className="products-filter-label">To Date</span>
            <ModernDatePicker size="h38" value={to} onChange={setTo} />
          </label>

          <label className="products-filter">
            <span className="products-filter-label">Narcotic Product</span>
            <select
              value={selectedProduct}
              onChange={(e) => setSelectedProduct(e.target.value)}
              className="report-input"
            >
              <option value="">All Narcotic &amp; Controlled Drugs (Schedule B / D / G)</option>
              {(data.narcotic_products || []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.formulation ? ` (${p.formulation})` : ""}
                  {p.brand_name ? ` — ${p.brand_name}` : ""} [1×{p.pack_size || 1}]
                </option>
              ))}
            </select>
          </label>

          <div className="products-filter">
            <span className="products-filter-label">Doctor</span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setDoctorSearchOpen(true)}
                className="report-input flex items-center gap-2 text-left cursor-pointer"
              >
                <UserIcon className="w-4 h-4 shrink-0 text-[var(--workspace-muted)]" />
                <span className={`truncate ${doctorValue ? "" : "text-[var(--workspace-muted)]"}`}>
                  {doctorValue?.name || "All Doctors"}
                </span>
              </button>
              {doctorValue && (
                <button
                  type="button"
                  onClick={() => setDoctorValue(null)}
                  className="report-icon-btn"
                  aria-label="Clear doctor"
                  title="Clear doctor"
                >
                  <XMarkIcon />
                </button>
              )}
            </div>
          </div>

          <label className="products-filter">
            <span className="products-filter-label">Rx Compliance</span>
            <select
              value={complianceFilter}
              onChange={(e) => setComplianceFilter(e.target.value)}
              className="report-input"
            >
              <option value="all">All dispensing rows</option>
              <option value="compliant">Rx compliant only</option>
              <option value="missing_rx">Missing Rx details only</option>
            </select>
          </label>

          <label className="products-filter report-span-all">
            <span className="products-filter-label">Search CNIC, PMDC #, doctor, patient, batch…</span>
            <div className="relative">
              <MagnifyingGlassIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--workspace-muted)]" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search CNIC, PMDC #, doctor, patient, batch..."
                className="report-input pl-9"
              />
            </div>
          </label>

          <div className="products-filter report-span-all">
            <span className="products-filter-label">Quick range</span>
            <div className="report-quick">
              {[
                ["today", "Today"],
                ["this_month", "This Month"],
                ["last_month", "Last Month"],
                ["this_quarter", "This Quarter"],
                ["this_year", "This Year"],
              ].map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className="products-action theme-btn-tertiary"
                  onClick={() => applyQuickRange(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ===== Summary cards ===== */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 my-4">
        {statCards.map((c) => (
          <div key={c.label} className="rounded-xl border border-[var(--workspace-border)] bg-[var(--workspace-surface)] px-4 py-3">
            <div className="text-[11px] uppercase tracking-wide text-[var(--workspace-muted)]">{c.label}</div>
            <div className="text-xl font-semibold mt-1">{c.value}</div>
          </div>
        ))}
      </div>

      {/* ===== Tabs ===== */}
      <div className="flex flex-wrap gap-2 mb-4" role="tablist" aria-label="Narcotics register sections">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={activeTab === t.key}
            onClick={() => setActiveTab(t.key)}
            className={`karobar-tab products-action ${activeTab === t.key ? "is-active" : ""}`}
          >
            {t.label} ({hasLoaded ? tabCounts[t.key] : "—"})
          </button>
        ))}
      </div>

      {loading && <p className="text-sm text-[var(--workspace-muted)] py-6 text-center">Loading register…</p>}

      {!loading && activeTab === "chronological" && (
        <div className="report-invoice-table-scroll">
          <table className="index-table report-table">
            <thead>
              <tr>
                <th>#</th><th>Date</th><th>Drug / Product</th><th>Event / Voucher</th>
                <th>Patient / Supplier</th><th>Doctor / RMP</th><th>Batch</th>
                <th>In</th><th>Out</th><th>Balance</th><th>Rx</th><th></th>
              </tr>
            </thead>
            <tbody>
              {filteredChrono.length === 0 && (
                <tr><td colSpan={12} className="text-center py-6 text-[var(--workspace-muted)]">No narcotic register entries match the current filters.</td></tr>
              )}
              {filteredChrono.map((r) => (
                <tr key={r.row_key}>
                  <td>{r.serial_no}</td>
                  <td>{r.date}</td>
                  <td>{r.product_name}{r.formulation ? ` (${r.formulation})` : ""}</td>
                  <td>{r.event_label} ({r.voucher_number}){r.reference_no ? <div className="text-xs text-[var(--workspace-muted)]">{r.reference_no}</div> : null}</td>
                  <td>{r.party_name}{r.party_cnic_or_phone ? <div className="text-xs text-[var(--workspace-muted)]">{r.party_cnic_or_phone}</div> : null}</td>
                  <td>{r.doctor_name || "—"}{r.doctor_pmdc ? <div className="text-xs text-[var(--workspace-muted)]">{r.doctor_pmdc}</div> : null}</td>
                  <td>{r.batch_number}{r.expiry ? <div className="text-xs text-[var(--workspace-muted)]">Exp: {r.expiry}</div> : null}</td>
                  <td>{r.qty_in > 0 ? `${r.qty_in}${r.qty_in_breakdown ? ` (${r.qty_in_breakdown})` : ""}` : "—"}</td>
                  <td>{r.qty_out > 0 ? `${r.qty_out}${r.qty_out_breakdown ? ` (${r.qty_out_breakdown})` : ""}` : "—"}</td>
                  <td>{r.running_balance} ({r.running_pack_breakdown})</td>
                  <td>{r.is_rx_compliant ? "✓" : "⚠ Missing"}</td>
                  <td>
                    {r.sale_invoice_id && canEditRx && (
                      <button type="button" onClick={() => openRxModal(r)} className="report-icon-btn" title="Edit statutory Rx / PMDC / CNIC details">
                        <PencilSquareIcon className="w-4 h-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && activeTab === "ledger" && (
        <div className="report-invoice-table-scroll">
          <table className="index-table report-table">
            <thead>
              <tr>
                <th>Product</th><th>Batches</th><th>Opening</th><th>Purchased</th>
                <th>Patient Returns</th><th>Dispensed</th><th>Supplier Returns</th>
                <th>Disposed</th><th>Adjusted</th><th>Closing</th><th>On Hand</th>
              </tr>
            </thead>
            <tbody>
              {(data.stock_ledger || []).length === 0 && (
                <tr><td colSpan={11} className="text-center py-6 text-[var(--workspace-muted)]">No narcotic products found. Mark products with Narcotic = Yes to appear here.</td></tr>
              )}
              {(data.stock_ledger || []).map((r) => (
                <tr key={r.product_id}>
                  <td>{r.product_name}{r.formulation ? ` (${r.formulation})` : ""}<div className="text-xs text-[var(--workspace-muted)]">{r.product_code} · {r.brand_name} · {r.rack}</div></td>
                  <td>{r.batches_summary}</td>
                  <td>{r.opening_qty} ({r.opening_pack_breakdown})</td>
                  <td>{r.purchased_qty}</td>
                  <td>{r.sale_return_qty}</td>
                  <td>{r.dispensed_qty}</td>
                  <td>{r.purchase_return_qty}</td>
                  <td>{r.disposed_qty}</td>
                  <td>{r.adjusted_qty}</td>
                  <td>{r.closing_qty} ({r.closing_pack_breakdown})</td>
                  <td>{r.current_on_hand}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && activeTab === "dispensing" && (
        <div className="report-invoice-table-scroll">
          <table className="index-table report-table">
            <thead>
              <tr>
                <th>Date</th><th>Invoice</th><th>Product</th><th>Qty</th><th>Patient</th>
                <th>Doctor + PMDC</th><th>Rx No.</th><th>Batch / Expiry</th><th>Dispensed By</th><th>Rx</th><th></th>
              </tr>
            </thead>
            <tbody>
              {filteredDispensing.length === 0 && (
                <tr><td colSpan={11} className="text-center py-6 text-[var(--workspace-muted)]">No narcotic dispensing transactions match the current filters.</td></tr>
              )}
              {filteredDispensing.map((r) => (
                <tr key={r.id}>
                  <td>{r.date}</td>
                  <td>{r.posted_number}<div className="text-xs text-[var(--workspace-muted)]">{r.sale_type}</div></td>
                  <td>{r.product_name}</td>
                  <td>{r.total_units_out} ({r.pack_breakdown})</td>
                  <td>{r.patient_name || "—"}{r.patient_contact ? <div className="text-xs text-[var(--workspace-muted)]">{r.patient_contact}</div> : null}</td>
                  <td>{r.doctor_name || "—"}{r.doctor_pmdc ? <div className="text-xs text-[var(--workspace-muted)]">{r.doctor_pmdc}</div> : null}{r.doctor_hospital ? <div className="text-xs text-[var(--workspace-muted)]">{r.doctor_hospital}</div> : null}</td>
                  <td>{r.prescription_no}</td>
                  <td>{r.batch_number}{r.expiry ? <div className="text-xs text-[var(--workspace-muted)]">Exp: {r.expiry}</div> : null}</td>
                  <td>{r.dispensed_by}</td>
                  <td>{r.is_rx_compliant ? "✓ Compliant" : "⚠ Missing Rx"}{r.has_full_cnsa_particulars ? "" : " · incomplete CNSA"}</td>
                  <td>
                    {canEditRx && (
                      <button type="button" onClick={() => openRxModal(r)} className="report-icon-btn" title="Edit statutory Rx / PMDC / CNIC details">
                        <PencilSquareIcon className="w-4 h-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && activeTab === "procurement" && (
        <div className="report-invoice-table-scroll">
          <table className="index-table report-table">
            <thead>
              <tr>
                <th>Date</th><th>GRN</th><th>Supplier</th><th>Product</th><th>Batch / Expiry</th><th>Qty In</th><th>Bill No.</th>
              </tr>
            </thead>
            <tbody>
              {filteredProcurement.length === 0 && (
                <tr><td colSpan={7} className="text-center py-6 text-[var(--workspace-muted)]">No inward narcotic procurement records found for this period.</td></tr>
              )}
              {filteredProcurement.map((r) => (
                <tr key={r.id}>
                  <td>{r.date}</td>
                  <td>{r.posted_number}</td>
                  <td>{r.supplier_name}{r.supplier_license_or_tax ? <div className="text-xs text-[var(--workspace-muted)]">Lic/NTN: {r.supplier_license_or_tax}</div> : null}</td>
                  <td>{r.product_name}</td>
                  <td>{r.batch_number}{r.expiry ? <div className="text-xs text-[var(--workspace-muted)]">Exp: {r.expiry}</div> : null}</td>
                  <td>{r.total_units_in} ({r.pack_breakdown})</td>
                  <td>{r.invoice_number}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && activeTab === "destruction" && (
        <div className="report-invoice-table-scroll">
          <table className="index-table report-table">
            <thead>
              <tr>
                <th>Date</th><th>Event</th><th>Document</th><th>Product</th><th>Batch</th>
                <th>Qty</th><th>Party / Authority</th><th>Witness</th><th>Handled By</th>
              </tr>
            </thead>
            <tbody>
              {filteredDestruction.length === 0 && (
                <tr><td colSpan={9} className="text-center py-6 text-[var(--workspace-muted)]">No narcotic destructions, quarantines, or returns recorded for this period.</td></tr>
              )}
              {filteredDestruction.map((r) => (
                <tr key={r.row_key}>
                  <td>{r.date}</td>
                  <td>{r.event_type} ({r.direction})</td>
                  <td>{r.document_number}</td>
                  <td>{r.product_name}</td>
                  <td>{r.batch_number}{r.expiry ? <div className="text-xs text-[var(--workspace-muted)]">Exp: {r.expiry}</div> : null}</td>
                  <td>{r.quantity} ({r.pack_breakdown})</td>
                  <td>{r.party_or_authority}</td>
                  <td>{r.witness_name || "—"}{r.witness_designation ? <div className="text-xs text-[var(--workspace-muted)]">{r.witness_designation}</div> : null}</td>
                  <td>{r.handled_by}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && activeTab === "batches" && (
        <div className="report-invoice-table-scroll">
          <table className="index-table report-table">
            <thead>
              <tr>
                <th>Product</th><th>Batch</th><th>Expiry</th><th>Days Left</th>
                <th>Status</th><th>Quantity</th><th>Rack</th>
              </tr>
            </thead>
            <tbody>
              {filteredBatches.length === 0 && (
                <tr><td colSpan={7} className="text-center py-6 text-[var(--workspace-muted)]">No active narcotic batches with positive stock on hand.</td></tr>
              )}
              {filteredBatches.map((r) => (
                <tr key={r.id}>
                  <td>{r.product_name}{r.formulation ? ` (${r.formulation})` : ""}</td>
                  <td>{r.batch_number}</td>
                  <td>{r.expiry_date}</td>
                  <td>{r.days_remaining === null ? "—" : r.days_remaining}</td>
                  <td>{r.expiry_status}</td>
                  <td>{r.quantity} ({r.pack_breakdown})</td>
                  <td>{r.rack}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* ===== Doctor search modal ===== */}
      <DoctorSearch
        isOpen={doctorSearchOpen}
        onClose={() => setDoctorSearchOpen(false)}
        onSelect={(doctor) => {
          setDoctorValue(doctor);
          setDoctorSearchOpen(false);
        }}
        onClear={() => {
          setDoctorValue(null);
          setDoctorSearchOpen(false);
        }}
        hasSelectedDoctor={!!doctorValue}
      />

      {/* ===== Statutory Rx editor modal ===== */}
      {editingRxRow && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true">
          <form onSubmit={handleSaveRxMeta} className="w-full max-w-lg rounded-2xl bg-[var(--workspace-surface)] border border-[var(--workspace-border)] p-5 space-y-4 max-h-[90vh] overflow-y-auto">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-semibold">Statutory Rx / PMDC / CNIC Details</h2>
                <p className="text-xs text-[var(--workspace-muted)]">
                  Invoice {editingRxRow.posted_number || editingRxRow.voucher_number} · {editingRxRow.product_name || ""}
                </p>
              </div>
              <button type="button" onClick={() => setEditingRxRow(null)} className="report-icon-btn" aria-label="Close">
                <XMarkIcon />
              </button>
            </div>
            {[
              ["doctor_name", "Doctor / RMP Name"],
              ["doctor_pmdc", "Doctor PMDC Number"],
              ["doctor_hospital", "Doctor Hospital / Clinic"],
              ["patient_name", "Patient Name"],
              ["patient_cnic", "Patient CNIC"],
              ["patient_address", "Patient Address"],
              ["prescription_no", "Prescription No."],
              ["pharmacist_name", "Dispensing Pharmacist"],
            ].map(([field, label]) => (
              <label key={field} className="block">
                <span className="products-filter-label">{label}</span>
                <input
                  type="text"
                  value={rxForm[field]}
                  onChange={(e) => setRxForm((f) => ({ ...f, [field]: e.target.value }))}
                  className="report-input w-full"
                />
              </label>
            ))}
            <p className="text-xs text-[var(--workspace-muted)]">
              Saved to the sale invoice via PUT /api/sale-invoices/:id/meta. Prescription No., Patient CNIC,
              Patient Address and Pharmacist Name require the meta-endpoint extension noted in the migration file.
            </p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setEditingRxRow(null)} className="products-action theme-btn-tertiary">Cancel</button>
              <button type="submit" disabled={savingRx} className="products-action theme-btn-primary" style={{ background: themeColors.primary }}>
                {savingRx ? "Saving…" : "Save Rx Details"}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
