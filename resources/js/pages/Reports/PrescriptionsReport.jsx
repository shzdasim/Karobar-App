// resources/js/pages/Reports/PrescriptionsReport.jsx
// Prescriptions report: every prescription file attached to a sale invoice,
// searchable by drug / patient / doctor / customer / invoice / date /
// source / file type, with a controlled-drugs-only filter. Follows the
// SaleDetailReport / NarcoticsReport design (products-panel header,
// products-filter-panel filters, report-table, ReportPagination).
//
// API contract:
//   GET /api/reports/prescriptions
//     params: product_id, q, patient, doctor, customer, invoice_no,
//             from, to, source, controlled_only=1, file_type, page, per_page
//     -> { data: [{ id, url, original_name, mime_type, size_bytes, source,
//                   uploaded_by_name, created_at, invoice_id, posted_no,
//                   invoice_date, invoice_type, patient_name, doctor_name,
//                   customer_name,
//                   matched_drugs: [{ product_id, name, qty,
//                                     controlled }] }],
//          total, page, per_page, last_page }
//   GET /api/reports/prescriptions/export.csv  (same filters, no paging)
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import ModernDatePicker from "@/components/ModernDatePicker.jsx";
import { useReportDateParams } from "./useReportDateParams.js";
import ReportPagination from "./ReportPagination.jsx";
import ProductSearchInput from "@/components/ProductSearchInput.jsx";
import PdfViewerModal from "@/components/PdfViewerModal.jsx";
import axios from "axios";
import toast from "react-hot-toast";
import { usePermissions, Guard } from "@/api/usePermissions";
import { useTheme } from "@/context/ThemeContext";
import { IconDownload as ArrowDownOnSquareIcon, IconDownload as ArrowDownTrayIcon, IconRefresh as ArrowPathIcon, IconClipboardList as ClipboardDocumentListIcon, IconFile as DocumentIcon, IconFileText as DocumentTextIcon, IconEye as EyeIcon, IconSearch as MagnifyingGlassIcon, IconShieldExclamation as ShieldExclamationIcon, IconLayoutGrid as Squares2X2Icon, IconUser as UserIcon, IconX as XMarkIcon } from "@tabler/icons-react";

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

/* ======================
   Helpers
   ====================== */
const n = (v) => (isFinite(Number(v)) ? Number(v) : 0);
const todayStr = () => new Date().toISOString().split("T")[0];

const formatBytes = (bytes) => {
  const size = n(bytes);
  if (!size) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// "2026-12-13" / "2026-12-13 10:24:00" / ISO -> "13 Dec 2026"
const formatDate = (value) => {
  if (!value) return "";
  const m = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(value);
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1] || m[2]} ${m[1]}`;
};

// created_at -> "13 Dec 2026, 10:24 am" (local time)
const formatWhen = (value) => {
  if (!value) return "";
  const d = new Date(String(value).replace(" ", "T"));
  if (Number.isNaN(d.getTime())) return formatDate(value);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}, ${time}`;
};

const isImageRow = (row) => String(row?.mime_type || "").startsWith("image/");
const isPdfRow = (row) =>
  String(row?.mime_type || "") === "application/pdf" ||
  /\.pdf$/i.test(String(row?.original_name || ""));

const sourceLabel = (source) => {
  if (source === "whatsapp") return "WhatsApp";
  if (source === "upload") return "Upload";
  if (!source) return "";
  return String(source).replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
};

// Wholesale invoices open on their own show route; everything else is a
// retail sale invoice (/sale-invoices/:id).
const invoicePath = (row) =>
  row?.sale_type === "wholesale"
    ? `/wholesale-invoices/${row.invoice_id}`
    : `/sale-invoices/${row.invoice_id}`;

const EMPTY_FILTERS = {
  q: "",
  productId: "",
  patient: "",
  doctor: "",
  customer: "",
  invoiceNo: "",
  from: "",
  to: "",
  source: "",
  fileType: "",
  controlledOnly: false,
};

// Only send filters the user actually set; controlled_only is sent as 1.
const buildParams = (filters) => {
  const params = {};
  if (filters.productId) params.product_id = filters.productId;
  if (filters.q?.trim()) params.q = filters.q.trim();
  if (filters.patient?.trim()) params.patient = filters.patient.trim();
  if (filters.doctor?.trim()) params.doctor = filters.doctor.trim();
  if (filters.customer?.trim()) params.customer = filters.customer.trim();
  if (filters.invoiceNo?.trim()) params.invoice_no = filters.invoiceNo.trim();
  if (filters.from) params.from = filters.from;
  if (filters.to) params.to = filters.to;
  if (filters.source) params.source = filters.source;
  if (filters.controlledOnly) params.controlled_only = 1;
  if (filters.fileType) params.file_type = filters.fileType;
  return params;
};

export default function PrescriptionsReport() {
  // Date range is optional here (empty = all time, so an old prescription
  // is never hidden by a default month); ?from=/?to= still initialise it.
  const [from, setFrom, to, setTo] = useReportDateParams("", "");

  // Filters
  const [q, setQ] = useState("");
  const [productValue, setProductValue] = useState(null);
  const [productId, setProductId] = useState("");
  const [products, setProducts] = useState([]);
  const [patient, setPatient] = useState("");
  const [doctor, setDoctor] = useState("");
  const [customer, setCustomer] = useState("");
  const [invoiceNo, setInvoiceNo] = useState("");
  const [source, setSource] = useState("");
  const [fileType, setFileType] = useState("");
  const [controlledOnly, setControlledOnly] = useState(false);

  // Data + states
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [csvLoading, setCsvLoading] = useState(false);
  const [hasLoaded, setHasLoaded] = useState(false);
  const [viewing, setViewing] = useState(null);

  // Pagination (API returns { data, total, page, per_page, last_page })
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [pagination, setPagination] = useState(null);

  // Permissions — report.prescriptions.view gates the page and the CSV
  // export (no separate export permission in the contract).
  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () =>
      (typeof canFor === "function" ? canFor("report.prescriptions") : { view: false }),
    [canFor]
  );

  const { theme } = useTheme();
  const themeColors = useMemo(() => {
    if (!theme) return { primary: "#2563eb", secondary: "#0f766e" };
    return {
      primary: theme.primary_color || "#2563eb",
      secondary: theme.secondary_color || "#0f766e",
    };
  }, [theme]);
  const primaryTextColor = useMemo(
    () => getContrastText(themeColors.primary),
    [themeColors.primary]
  );

  const currentFilters = useCallback(
    () => ({
      q, productId, patient, doctor, customer, invoiceNo,
      from, to, source, fileType, controlledOnly,
    }),
    [q, productId, patient, doctor, customer, invoiceNo, from, to, source, fileType, controlledOnly]
  );

  /* ============ Product autocomplete (SaleDetailReport pattern) ============ */
  const fetchProducts = async (search = "") => {
    try {
      const { data } = await axios.get("/api/products/search", {
        params: { q: search, limit: 30 },
      });
      setProducts(Array.isArray(data) ? data : []);
    } catch {
      setProducts([]);
    }
  };

  /* ============ Fetch report ============ */
  const fetchWith = useCallback(
    async (filters, pageArg = 1, pageSizeArg = 25) => {
      if (filters.from && filters.to && filters.from > filters.to) {
        return toast.error("'From' date cannot be after 'To' date.");
      }
      setLoading(true);
      try {
        const { data: res } = await axios.get("/api/reports/prescriptions", {
          params: { ...buildParams(filters), page: pageArg, per_page: pageSizeArg },
        });
        const dataRows = Array.isArray(res?.data) ? res.data : [];
        const total = n(res?.total ?? dataRows.length);
        const lastPage = Math.max(1, n(res?.last_page) || 1);
        const currentPage = Math.max(1, n(res?.page) || pageArg);
        const perPage = Math.max(1, n(res?.per_page) || pageSizeArg);

        // Out-of-range page (filters shrank the result): ask for the last
        // page instead of showing an empty table — CurrentStock pattern.
        if (total > 0 && pageArg > lastPage) {
          return await fetchWith(filters, lastPage, pageSizeArg);
        }

        setRows(dataRows);
        setPage(currentPage);
        setPageSize(perPage);
        setPagination({
          total,
          last_page: lastPage,
          from: total > 0 ? (currentPage - 1) * perPage + 1 : 0,
          to: Math.min(currentPage * perPage, total),
        });
        setHasLoaded(true);
      } catch (err) {
        toast.error(
          err?.response?.data?.message || "Failed to load Prescriptions report."
        );
        setRows([]);
        setPagination(null);
        setHasLoaded(true);
      } finally {
        setLoading(false);
      }
    },
    []
  );

  const fetchReport = (pageArg = 1, pageSizeArg = pageSize) => {
    if (!can.view) return toast.error("You don't have permission to view this report.");
    return fetchWith(currentFilters(), pageArg, pageSizeArg);
  };

  // This is a lookup list, so load the latest prescriptions as soon as
  // permissions resolve (once); Search re-runs with the chosen filters.
  const autoLoadedRef = useRef(false);
  useEffect(() => {
    if (!permsLoading && can.view && !autoLoadedRef.current) {
      autoLoadedRef.current = true;
      fetchWith(currentFilters(), 1, pageSize);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [permsLoading, can.view]);

  // Escape closes the image lightbox (PdfViewerModal handles its own).
  useEffect(() => {
    if (!viewing || !isImageRow(viewing)) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") setViewing(null);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [viewing]);

  const applyQuickRange = (preset) => {
    const now = new Date();
    let start = "";
    let end = todayStr();
    if (preset === "today") {
      start = todayStr();
    } else if (preset === "this_month") {
      start = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
    } else if (preset === "last_month") {
      const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const last = new Date(now.getFullYear(), now.getMonth(), 0);
      start = first.toISOString().slice(0, 10);
      end = last.toISOString().slice(0, 10);
    } else if (preset === "this_year") {
      start = `${now.getFullYear()}-01-01`;
    } else if (preset === "all") {
      start = "";
      end = "";
    }
    setFrom(start);
    setTo(end);
    fetchWith({ ...currentFilters(), from: start, to: end }, 1, pageSize);
  };

  const resetFilters = () => {
    setQ("");
    setProductValue(null);
    setProductId("");
    setPatient("");
    setDoctor("");
    setCustomer("");
    setInvoiceNo("");
    setFrom(EMPTY_FILTERS.from);
    setTo(EMPTY_FILTERS.to);
    setSource("");
    setFileType("");
    setControlledOnly(false);
    fetchWith(EMPTY_FILTERS, 1, pageSize);
  };

  /* ============ CSV export (same filters, server-side) ============ */
  const exportCsv = async () => {
    if (!can.view) return toast.error("You don't have permission to view this report.");
    const filters = currentFilters();
    if (filters.from && filters.to && filters.from > filters.to) {
      return toast.error("'From' date cannot be after 'To' date.");
    }
    setCsvLoading(true);
    try {
      const res = await axios.get("/api/reports/prescriptions/export.csv", {
        params: buildParams(filters),
        responseType: "blob",
      });
      const blob = new Blob([res.data], { type: "text/csv" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `prescriptions-${todayStr()}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      toast.error(
        err?.response?.data?.message || "Failed to export Prescriptions CSV."
      );
    } finally {
      setCsvLoading(false);
    }
  };

  const openViewer = (row) => {
    if (!row?.url) return toast.error("This prescription file has no viewable URL.");
    if (isImageRow(row) || isPdfRow(row)) setViewing(row);
    else window.open(row.url, "_blank", "noopener");
  };

  const onFilterEnter = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      fetchReport(1);
    }
  };

  /* ============ Counts summary ============ */
  const summary = useMemo(() => {
    const invoiceIds = new Set(rows.map((r) => r.invoice_id).filter(Boolean));
    return {
      total: n(pagination?.total ?? rows.length),
      onPage: rows.length,
      invoicesOnPage: invoiceIds.size,
      controlledOnPage: rows.filter((r) =>
        (r.matched_drugs || []).some((d) => (d.controlled ?? d.is_controlled))
      ).length,
      whatsappOnPage: rows.filter((r) => r.source === "whatsapp").length,
      imagesOnPage: rows.filter(isImageRow).length,
      pdfsOnPage: rows.filter(isPdfRow).length,
    };
  }, [rows, pagination]);

  // Permission gating (SaleDetailReport pattern)
  if (permsLoading) {
    return (
      <div className="report-page">
        <section className="products-panel">
          <p className="report-state">Checking permissions…</p>
        </section>
      </div>
    );
  }

  if (!can.view) {
    return (
      <div className="report-page">
        <section className="products-panel">
          <p className="report-state">You don't have permission to view this report.</p>
        </section>
      </div>
    );
  }

  return (
    <div className="report-page">
      {/* ===== Header + filters ===== */}
      <section className="products-panel">
        <div className="products-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="products-identity-icon">
              <ClipboardDocumentListIcon className="w-6 h-6" />
            </div>
            <div className="min-w-0">
              <h1 className="products-title">Prescriptions</h1>
              <p className="products-subtitle">
                <Squares2X2Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {hasLoaded
                    ? `${summary.total.toLocaleString()} prescription${summary.total === 1 ? "" : "s"} found`
                    : "Prescription files attached to sale invoices"}
                </span>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Guard when={can.view}>
              <button
                type="button"
                onClick={exportCsv}
                disabled={csvLoading || loading}
                title="Download the filtered prescriptions as CSV"
                className="products-action theme-btn-secondary"
              >
                <ArrowDownOnSquareIcon className="w-4 h-4" />
                <span>{csvLoading ? "Exporting…" : "Export CSV"}</span>
              </button>
            </Guard>
            <button
              type="button"
              onClick={resetFilters}
              disabled={loading}
              title="Clear all filters"
              className="products-action theme-btn-tertiary"
            >
              <ArrowPathIcon className="w-4 h-4" />
              <span>Reset</span>
            </button>
            <Guard when={can.view}>
              <button
                type="button"
                onClick={() => fetchReport(1)}
                disabled={loading}
                title="Search prescriptions with the chosen filters"
                className="products-action products-action-primary theme-btn-primary"
                style={{ background: themeColors.primary, color: primaryTextColor }}
              >
                <MagnifyingGlassIcon className="w-4 h-4" />
                <span>{loading ? "Searching…" : "Search"}</span>
              </button>
            </Guard>
          </div>
        </div>

        <div className="products-filter-panel">
          <div className="report-filters">
            <label className="products-filter" htmlFor="rx-filter-q">
              <span className="products-filter-label">Search</span>
              <div className="relative">
                <MagnifyingGlassIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--workspace-muted)]" />
                <input
                  id="rx-filter-q"
                  type="text"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  onKeyDown={onFilterEnter}
                  placeholder="Drug name, e.g. ALP 5MG…"
                  className="report-input pl-9"
                />
              </div>
            </label>

            <div className="products-filter">
              <span className="products-filter-label">Drug / Product</span>
              <div className="flex items-center gap-2">
                <div className="flex-1 min-w-0">
                  <ProductSearchInput
                    className="h-9 text-xs px-3 rounded-lg"
                    value={productValue || productId}
                    onChange={(val) => {
                      const selected = val && typeof val === "object" ? val : null;
                      setProductValue(selected);
                      setProductId(selected?.id ? String(selected.id) : "");
                    }}
                    products={products}
                    onRefreshProducts={fetchProducts}
                  />
                </div>
                {productValue && (
                  <button
                    type="button"
                    onClick={() => {
                      setProductValue(null);
                      setProductId("");
                    }}
                    className="report-icon-btn"
                    aria-label="Clear product"
                    title="Clear product"
                  >
                    <XMarkIcon />
                  </button>
                )}
              </div>
            </div>

            <label className="products-filter" htmlFor="rx-filter-patient">
              <span className="products-filter-label">Patient</span>
              <input
                id="rx-filter-patient"
                type="text"
                value={patient}
                onChange={(e) => setPatient(e.target.value)}
                onKeyDown={onFilterEnter}
                placeholder="Patient name"
                className="report-input"
              />
            </label>

            <label className="products-filter" htmlFor="rx-filter-doctor">
              <span className="products-filter-label">Doctor</span>
              <input
                id="rx-filter-doctor"
                type="text"
                value={doctor}
                onChange={(e) => setDoctor(e.target.value)}
                onKeyDown={onFilterEnter}
                placeholder="Doctor name"
                className="report-input"
              />
            </label>

            <label className="products-filter" htmlFor="rx-filter-customer">
              <span className="products-filter-label">Customer</span>
              <input
                id="rx-filter-customer"
                type="text"
                value={customer}
                onChange={(e) => setCustomer(e.target.value)}
                onKeyDown={onFilterEnter}
                placeholder="Customer name"
                className="report-input"
              />
            </label>

            <label className="products-filter" htmlFor="rx-filter-invoice">
              <span className="products-filter-label">Invoice No</span>
              <input
                id="rx-filter-invoice"
                type="text"
                value={invoiceNo}
                onChange={(e) => setInvoiceNo(e.target.value)}
                onKeyDown={onFilterEnter}
                placeholder="e.g. SI-000123"
                className="report-input"
              />
            </label>

            <label className="products-filter">
              <span className="products-filter-label">From Date</span>
              <ModernDatePicker size="h38" value={from} onChange={setFrom} />
            </label>
            <label className="products-filter">
              <span className="products-filter-label">To Date</span>
              <ModernDatePicker size="h38" value={to} onChange={setTo} />
            </label>

            <label className="products-filter" htmlFor="rx-filter-source">
              <span className="products-filter-label">Source</span>
              <select
                id="rx-filter-source"
                value={source}
                onChange={(e) => setSource(e.target.value)}
                className="report-input"
              >
                <option value="">All sources</option>
                <option value="upload">Upload</option>
                <option value="whatsapp">WhatsApp</option>
              </select>
            </label>

            <label className="products-filter" htmlFor="rx-filter-file-type">
              <span className="products-filter-label">File Type</span>
              <select
                id="rx-filter-file-type"
                value={fileType}
                onChange={(e) => setFileType(e.target.value)}
                className="report-input"
              >
                <option value="">All files</option>
                <option value="image">Images</option>
                <option value="pdf">PDFs</option>
              </select>
            </label>

            <div className="products-filter">
              <span className="products-filter-label">Controlled Drugs</span>
              <label
                htmlFor="rx-filter-controlled"
                className="report-input flex items-center gap-2 cursor-pointer"
                title="Only prescriptions whose invoice contains a controlled drug"
              >
                <input
                  id="rx-filter-controlled"
                  type="checkbox"
                  checked={controlledOnly}
                  onChange={(e) => setControlledOnly(e.target.checked)}
                  className="h-4 w-4 shrink-0"
                />
                <ShieldExclamationIcon className="w-4 h-4 shrink-0 text-[var(--workspace-muted)]" />
                <span>Controlled only</span>
              </label>
            </div>

            <div className="products-filter report-span-all">
              <span className="products-filter-label">Quick range</span>
              <div className="report-quick">
                {[
                  ["today", "Today"],
                  ["this_month", "This Month"],
                  ["last_month", "Last Month"],
                  ["this_year", "This Year"],
                  ["all", "All Time"],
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
      </section>

      {/* ===== Counts summary ===== */}
      {hasLoaded && (
        <section className="report-kpis report-kpis-4" aria-label="Prescriptions summary">
          <KpiCard
            label="Total Prescriptions"
            value={summary.total.toLocaleString()}
            note="Matching the current filters"
            icon={ClipboardDocumentListIcon}
            accent={themeColors.primary}
          />
          <KpiCard
            label="Invoices On This Page"
            value={summary.invoicesOnPage.toLocaleString()}
            note={`${summary.onPage.toLocaleString()} files on this page`}
            icon={DocumentTextIcon}
            accent={themeColors.secondary}
          />
          <KpiCard
            label="Controlled Matches"
            value={summary.controlledOnPage.toLocaleString()}
            note="On this page, with a controlled drug"
            icon={ShieldExclamationIcon}
            accent={themeColors.primary}
          />
          <KpiCard
            label="Images / PDFs"
            value={`${summary.imagesOnPage.toLocaleString()} / ${summary.pdfsOnPage.toLocaleString()}`}
            note={`${summary.whatsappOnPage.toLocaleString()} from WhatsApp on this page`}
            icon={DocumentIcon}
            accent={themeColors.secondary}
          />
        </section>
      )}

      {/* ===== Results ===== */}
      <section className="products-panel">
        {loading && rows.length === 0 ? (
          <p className="report-state">Loading prescriptions…</p>
        ) : hasLoaded && rows.length === 0 ? (
          <div className="report-state">
            <p className="font-semibold text-[var(--workspace-ink)]">
              No prescriptions match the current filters.
            </p>
            <p className="mt-1">
              Try widening the date range, clearing the drug, or turning off
              “Controlled only”.
            </p>
          </div>
        ) : (
          <>
            <div className="report-invoice-table-scroll">
              <table className="index-table report-table report-table-wide">
                <thead>
                  <tr>
                    <th>Prescription</th>
                    <th>Invoice</th>
                    <th>Patient</th>
                    <th>Doctor</th>
                    <th>Customer</th>
                    <th>Matched Drugs</th>
                    <th>Uploaded</th>
                    <th>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.id}>
                      <td>
                        <div className="flex items-center gap-3 min-w-0">
                          <button
                            type="button"
                            onClick={() => openViewer(row)}
                            className="shrink-0 cursor-pointer"
                            title={`View ${row.display_name || row.original_name || "prescription"}`}
                            aria-label={`View ${row.display_name || row.original_name || "prescription"}`}
                          >
                            {isImageRow(row) && row.url ? (
                              <img
                                src={row.url}
                                alt={row.display_name || row.original_name || "Prescription"}
                                loading="lazy"
                                className="h-12 w-12 rounded-lg object-cover border border-[var(--workspace-border)]"
                              />
                            ) : isPdfRow(row) ? (
                              <span className="flex h-12 w-12 items-center justify-center rounded-lg bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-200">
                                <DocumentTextIcon className="h-6 w-6" aria-hidden="true" />
                              </span>
                            ) : (
                              <span className="flex h-12 w-12 items-center justify-center rounded-lg bg-[var(--workspace-surface)] text-[var(--workspace-muted)] border border-[var(--workspace-border)]">
                                <DocumentIcon className="h-6 w-6" aria-hidden="true" />
                              </span>
                            )}
                          </button>
                          <span className="min-w-0">
                            <span
                              className="block max-w-[16rem] truncate font-medium"
                              title={row.display_name || row.original_name || ""}
                            >
                              {row.display_name || row.original_name || `Prescription #${row.id}`}
                            </span>
                            <span className="report-meta block">
                              {[isPdfRow(row) ? "PDF" : isImageRow(row) ? "Image" : row.mime_type,
                                formatBytes(row.size_bytes)]
                                .filter(Boolean)
                                .join(" · ")}
                            </span>
                          </span>
                        </div>
                      </td>
                      <td>
                        {row.invoice_id ? (
                          <>
                            <Link
                              to={invoicePath(row)}
                              className="font-semibold text-[var(--workspace-accent)] hover:underline"
                              title="Open invoice"
                            >
                              {row.posted_no || `#${row.invoice_id}`}
                            </Link>
                            <div className="report-meta">
                              {[formatDate(row.invoice_date), row.sale_type]
                                .filter(Boolean)
                                .join(" · ")}
                            </div>
                          </>
                        ) : (
                          <span className="report-muted">{row.posted_no || "Not attached"}</span>
                        )}
                      </td>
                      <td>{row.patient_name || <span className="report-muted">—</span>}</td>
                      <td>{row.doctor_name || <span className="report-muted">—</span>}</td>
                      <td>{row.customer_name || <span className="report-muted">—</span>}</td>
                      <td>
                        {(row.matched_drugs || []).length === 0 ? (
                          <span className="report-muted">—</span>
                        ) : (
                          <ul className="space-y-1">
                            {row.matched_drugs.map((drug) => (
                              <li
                                key={`${row.id}-${drug.product_id}-${drug.name}`}
                                className="flex flex-wrap items-center gap-1.5"
                              >
                                <span className="font-medium">{drug.name}</span>
                                <span className="report-meta">× {n(drug.qty ?? drug.quantity).toLocaleString()}</span>
                                {(drug.controlled ?? drug.is_controlled) ? (
                                  <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-[11px] font-semibold text-red-800 dark:bg-red-900/40 dark:text-red-200">
                                    Controlled
                                  </span>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td>
                        <div className="flex items-center gap-1.5">
                          <UserIcon className="w-3.5 h-3.5 shrink-0 text-[var(--workspace-muted)]" />
                          <span>{row.uploaded_by_name || "—"}</span>
                        </div>
                        <div className="report-meta mt-0.5">{formatWhen(row.created_at)}</div>
                        {row.source ? (
                          <span
                            className={
                              row.source === "whatsapp"
                                ? "mt-1 inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-200"
                                : "report-badge mt-1"
                            }
                          >
                            {sourceLabel(row.source)}
                          </span>
                        ) : null}
                      </td>
                      <td>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => openViewer(row)}
                            className="report-icon-btn"
                            title="View prescription"
                            aria-label={`View ${row.display_name || row.original_name || "prescription"}`}
                          >
                            <EyeIcon className="w-4 h-4" />
                          </button>
                          {row.url ? (
                            <a
                              href={row.url}
                              download={row.download_name || row.display_name || true}
                              className="report-icon-btn inline-flex items-center justify-center"
                              title="Download prescription"
                              aria-label={`Download ${row.display_name || row.original_name || "prescription"}`}
                            >
                              <ArrowDownTrayIcon className="w-4 h-4" />
                            </a>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {pagination && summary.total > 0 && (
              <ReportPagination
                page={page}
                pagination={pagination}
                rowsCount={rows.length}
                pageSize={pageSize}
                onPageChange={(p) => fetchReport(p, pageSize)}
                onPageSizeChange={(size) => fetchReport(1, size)}
                loading={loading}
                primaryColor={themeColors.primary}
                primaryTextColor={primaryTextColor}
              />
            )}
          </>
        )}
      </section>

      {/* ===== Viewers ===== */}
      {viewing && isPdfRow(viewing) && (
        <PdfViewerModal
          src={viewing.url}
          name={viewing.display_name || viewing.original_name || "Prescription"}
          size={formatBytes(viewing.size_bytes)}
          onClose={() => setViewing(null)}
        />
      )}
      {viewing && isImageRow(viewing) && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Prescription: ${viewing.display_name || viewing.original_name || ""}`}
          className="fixed inset-0 z-[130] flex flex-col bg-black/80 p-3 sm:p-6"
          onClick={() => setViewing(null)}
        >
          <div className="flex items-center gap-2 px-1 py-2 text-white">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px] font-medium">
                {viewing.display_name || viewing.original_name || "Prescription"}
              </span>
              <span className="block text-[11px] text-white/70">
                {[viewing.posted_no, viewing.patient_name, formatBytes(viewing.size_bytes)]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
            <a
              href={viewing.url}
              download={viewing.download_name || viewing.display_name || true}
              onClick={(e) => e.stopPropagation()}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-white/20"
              title="Download"
              aria-label={`Download ${viewing.display_name || viewing.original_name || "prescription"}`}
            >
              <ArrowDownTrayIcon className="h-5 w-5" aria-hidden="true" />
            </a>
            <button
              type="button"
              onClick={() => setViewing(null)}
              aria-label="Close"
              title="Close"
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full hover:bg-white/20"
            >
              <XMarkIcon className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
          <img
            src={viewing.url}
            alt={viewing.display_name || viewing.original_name || "Prescription"}
            className="min-h-0 flex-1 rounded-xl object-contain"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}

/* ===== KPI Card Component (SaleDetailReport pattern) ===== */
function KpiCard({ label, value, note, icon: Icon, accent }) {
  return (
    <div className="report-kpi" style={accent ? { "--report-accent": accent } : undefined}>
      <div className="report-kpi-head">
        <span className="report-kpi-icon">
          <Icon />
        </span>
        <span>{label}</span>
      </div>
      <div className="report-kpi-value">{value}</div>
      {note && <div className="report-kpi-note">{note}</div>}
    </div>
  );
}
