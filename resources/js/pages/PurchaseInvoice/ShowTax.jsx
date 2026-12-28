// /src/pages/purchase-invoices/Show.jsx
import { Fragment, useEffect, useState, useMemo } from "react";
import { useParams, useNavigate } from "react-router-dom";
import axios from "axios";
import { DeleteIcon, EditIcon, HistoryIcon, PrintIcon, ReceiptsIcon, ShareIcon, VoidIcon } from "@/components/ActionIcons.jsx";
import { IconSearch as MagnifyingGlassIcon, IconPlus as PlusIcon, IconArrowLeft as ArrowLeftIcon, IconCash as BanknotesIcon, IconBuildingStore as BuildingStorefrontIcon } from "@tabler/icons-react";
import toast from "react-hot-toast";
import { usePermissions, Guard } from "@/api/usePermissions.js";
import PageSkeleton from "@/components/PageSkeleton.jsx";
import { useTheme } from "@/context/ThemeContext";
import { useSaleSystem } from "@/context/SaleSystemContext.jsx";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import { PURCHASE_TAX_DEFS, formatTaxRateDisplay, isClaimable } from "@/utils/purchaseTax.js";
import { getThemeButtonClasses } from "@/utils/buttonStyles";
import PurchaseInvoiceSearch from "@/components/PurchaseInvoiceSearch.jsx";
import DocumentHistoryModal from "@/components/DocumentHistoryModal.jsx";
import VoidInvoiceModal from "@/components/VoidInvoiceModal.jsx";
import RecordPaymentModal from "@/components/RecordPaymentModal.jsx";
import InvoiceDraftsModal from "@/components/InvoiceDraftsModal.jsx";
import ShareDocumentModal from "@/components/ShareDocumentModal.jsx";
import DraggableDocument from "@/components/DraggableDocument.jsx";
import { printUrlViaIframe, setDocumentPrintUrl, clearDocumentPrintUrl } from "@/utils/printHelper.js";
import { hasShortcutModifier } from "@/utils/shortcutRegistry.js";

const to2 = (n) => Number(parseFloat(n || 0).toFixed(2));

const PAYMENT_METHOD_LABELS = {
  cash: "Cash",
  card: "Card / POS",
  bank_transfer: "Bank Transfer",
  cheque: "Cheque",
  mobile_wallet: "Mobile Wallet",
  other: "Other",
};

export default function PurchaseInvoiceShow() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [inv, setInv] = useState(null);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState(false);
  const [deleteModalOpen, setDeleteModalOpen] = useState(false);
  const [deleteStep, setDeleteStep] = useState(1);
  const [password, setPassword] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);

  // History, Void, Share and Payment modal states
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [voidModalOpen, setVoidModalOpen] = useState(false);
  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [isReversing, setIsReversing] = useState(false);

  // Held Invoices & Drafts state
  const [isDraftsOpen, setIsDraftsOpen] = useState(false);
  const [draftsList, setDraftsList] = useState([]);

  // Sale system setting to conditionally display wholesale fields
  const { hasWholesale } = useSaleSystem();
  // Currency prefix/suffix from Settings (never hardcoded).
  const { currencySymbol, currencyPosition } = useCurrency();
  const curSym = (currencySymbol || "").trim();
  const curBefore = currencyPosition !== "after";

  const fetchDrafts = async () => {
    try {
      const res = await axios.get("/api/invoice-drafts", { params: { status: "draft" } });
      const purchaseDrafts = (res.data || []).filter((d) => d.type === "purchase");
      setDraftsList(purchaseDrafts);
    } catch {}
  };

  useEffect(() => {
    fetchDrafts();
  }, []);

  const handleConfirmVoid = async (reason) => {
    try {
      setIsReversing(true);
      await axios.post(`/api/purchase-invoices/${id}/reverse`, { reason });
      toast.success(`Purchase Invoice ${inv?.posted_number || inv?.invoice_number || ""} reversed successfully`);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("cash-drawer-changed"));
      }
      setVoidModalOpen(false);
      const { data } = await axios.get(`/api/purchase-invoices/${id}`);
      setInv(data);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to reverse invoice");
    } finally {
      setIsReversing(false);
    }
  };

  // Get theme colors
  const { isDark, theme } = useTheme();

  // Memoize theme colors for performance
  const themeColors = useMemo(() => {
    if (!theme) {
      return {
        primary: "#3b82f6",
        primaryHover: "#2563eb",
        primaryLight: "#dbeafe",
        secondary: "#8b5cf6",
        secondaryHover: "#7c3aed",
        secondaryLight: "#ede9fe",
        danger: "#ef4444",
        dangerHover: "#dc2626",
        dangerLight: "#fee2e2",
        tertiary: "#06b6d4",
        tertiaryHover: "#0891b2",
      };
    }
    return {
      primary: theme.primary_color || "#3b82f6",
      primaryHover: theme.primary_hover || "#2563eb",
      primaryLight: theme.primary_light || "#dbeafe",
      secondary: theme.secondary_color || "#8b5cf6",
      secondaryHover: theme.secondary_hover || "#7c3aed",
      secondaryLight: theme.secondary_light || "#ede9fe",
      tertiary: theme.tertiary_color || "#06b6d4",
      tertiaryHover: theme.tertiary_hover || "#0891b2",
      tertiaryLight: theme.tertiary_light || "#cffafe",
      danger: theme.danger_color || "#ef4444",
      dangerHover: "#dc2626",
      dangerLight: "#fee2e2",
    };
  }, [theme]);

  // Get button style from theme
  const buttonStyle = theme?.button_style || "modern";

  // Get button style classes and styles based on theme button_style
  const getButtonClasses = useMemo(
    () => getThemeButtonClasses(buttonStyle, themeColors, isDark),
    [buttonStyle, themeColors, isDark]
  );

  const btnPrimary = getButtonClasses.primary;
  const btnSecondary = getButtonClasses.secondary;
  const btnDanger = getButtonClasses.danger;
  const btnGlass = getButtonClasses.glass;

  // permissions
  const { loading: permsLoading, canFor } = usePermissions?.() || {};
  const can = useMemo(
    () =>
      typeof canFor === "function"
        ? canFor("purchase-invoice")
        : { view: false, create: false, update: false, delete: false, import: false, export: false },
    [canFor]
  );

  // Fetch invoice
  useEffect(() => {
    (async () => {
      try {
        setLoading(true);
        const { data } = await axios.get(`/api/purchase-invoices/${id}`);
        setInv(data);
      } catch {
        toast.error("Failed to load invoice");
      } finally {
        setLoading(false);
      }
    })();
  }, [id]);

  // Calculate totals & item metrics
  const totalAmount = useMemo(() => to2(inv?.total_amount), [inv]);
  const totalPaid = useMemo(() => to2(inv?.total_paid), [inv]);
  const remainingAmount = useMemo(() => Math.max(to2(totalAmount - totalPaid), 0), [totalAmount, totalPaid]);
  const invoiceAmount = useMemo(() => to2(inv?.invoice_amount), [inv]);
  const difference = useMemo(() => to2(invoiceAmount - totalAmount), [invoiceAmount, totalAmount]);

  const itemMetrics = useMemo(() => {
    const items = inv?.items || [];
    let rowsTotal = 0;
    let totalPacks = 0;
    let totalUnits = 0;
    let totalBonusPacks = 0;
    let totalBonusUnits = 0;

    for (const it of items) {
      rowsTotal += Number(it.sub_total || 0);
      totalPacks += Number(it.pack_quantity || 0);
      totalUnits += Number(it.unit_quantity || 0);
      totalBonusPacks += Number(it.pack_bonus || 0);
      totalBonusUnits += Number(it.unit_bonus || 0);
    }

    return {
      count: items.length,
      rowsTotal: to2(rowsTotal),
      totalPacks: to2(totalPacks),
      totalUnits: Math.round(totalUnits),
      totalBonusPacks: to2(totalBonusPacks),
      totalBonusUnits: Math.round(totalBonusUnits),
    };
  }, [inv]);

  // Split tax totals for the footer equation. Invoice snapshot fields are
  // the saved truth; fall back to the item sums only when an invoice field
  // is absent. Advance is counted once: advance_tax_amount IS the per-item
  // Adv sum (or the legacy invoice-level advance when rows carry none).
  // Legacy invoice tax_amount shows only when no per-item tax exists, so
  // GST is never double-counted (server drops legacy tax in that case).
  const taxTotals = useMemo(() => {
    const items = inv?.items || [];
    const itemSum = (field) => to2(items.reduce((sum, it) => sum + Number(it?.[field] || 0), 0));
    const pick = (invoiceField, itemField) => {
      const v = inv?.[invoiceField];
      return v === null || v === undefined ? itemSum(itemField) : to2(v);
    };
    const gst = pick("gst_amount", "gst_amount");
    const further = pick("further_amount", "further_amount");
    const fed = pick("fed_amount", "fed_amount");
    const wht = pick("wht_amount", "wht_amount");
    const advItems = itemSum("adv_tax_amount");
    const adv = inv?.advance_tax_amount === null || inv?.advance_tax_amount === undefined
      ? advItems : to2(inv.advance_tax_amount);
    const hasItemTax = [gst, further, fed, wht, advItems].some((v) => Math.abs(v) > 0.004);
    const legacyTax = hasItemTax ? 0 : to2(inv?.tax_amount);
    return { gst, further, fed, wht, adv, legacyTax, hasItemTax };
  }, [inv]);

  // Precompute consecutive brand group counts so brand headings show item count like PurchaseInvoiceForm
  const brandGroupStartCounts = useMemo(() => {
    const items = inv?.items || [];
    const counts = new Map();
    let i = 0;
    while (i < items.length) {
      const brand = items[i]?.product?.brand?.name || items[i]?.product?.brand_name || "";
      let j = i + 1;
      while (
        j < items.length &&
        (items[j]?.product?.brand?.name || items[j]?.product?.brand_name || "") === brand
      ) {
        j++;
      }
      counts.set(i, j - i);
      i = j;
    }
    return counts;
  }, [inv]);

  // After delete, go to previous or index
  const goToPrevOrIndex = async (deletedId) => {
    try {
      const res = await axios.get("/api/purchase-invoices", { params: { per_page: 100 } });
      const list = Array.isArray(res.data?.data) ? res.data.data : Array.isArray(res.data) ? res.data : [];
      const prev = list
        .filter((x) => Number(x?.id) < Number(deletedId))
        .sort((a, b) => Number(b?.id) - Number(a?.id))[0];

      if (prev?.id) navigate(`/purchase-invoices/${prev.id}`);
      else navigate("/purchase-invoices");
    } catch {
      navigate("/purchase-invoices");
    }
  };

  // ===== Delete flow =====
  const openDeleteModal = () => {
    if (!can.delete) return toast.error("You don't have permission to delete purchase invoices.");
    setPassword("");
    setDeleteStep(1);
    setDeleteModalOpen(true);
  };
  const closeDeleteModal = () => {
    if (deleting) return;
    setDeleteModalOpen(false);
    setDeleteStep(1);
    setPassword("");
  };

  const confirmAndDelete = async () => {
    if (!id) return;
    if (!can.delete) return toast.error("You don't have permission to delete purchase invoices.");
    try {
      setDeleting(true);
      await axios.post("/api/auth/confirm-password", { password });
      await axios.delete(`/api/purchase-invoices/${id}`);
      toast.success("Purchase invoice deleted");
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("cash-drawer-changed"));
      }
      await goToPrevOrIndex(id);
      closeDeleteModal();
    } catch (e) {
      const msg =
        e?.response?.data?.message ||
        (e?.response?.status === 422 ? "Incorrect password" : "Failed to delete invoice");
      toast.error(msg);
    } finally {
      setDeleting(false);
    }
  };

  // Print through the Settings template (was window.print(), which printed
  // the on-screen app page instead of the invoice template).
  const handlePrint = async () => {
    if (!id) return;
    try {
      const { data } = await axios.get(`/api/purchase-invoices/${id}/print-url`);
      if (!data?.url) {
        toast.error("Failed to generate print link.");
        return;
      }
      setDocumentPrintUrl(data.url, { mintUrl: `/api/purchase-invoices/${id}/print-url`, title: "Purchase invoice" });
      await printUrlViaIframe(data.url, { mintUrl: `/api/purchase-invoices/${id}/print-url`, title: "Purchase invoice" });
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to generate print link.");
    }
  };

  // Publish this invoice's template URL so Electron's Ctrl+P / Cmd+P prints
  // the template instead of the on-screen page. Cleared when leaving.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { data } = await axios.get(`/api/purchase-invoices/${id}/print-url`);
        if (!cancelled && data?.url) setDocumentPrintUrl(data.url, { mintUrl: `/api/purchase-invoices/${id}/print-url`, title: "Purchase invoice" });
      } catch {
        // printing retries from the Print button
      }
    })();
    return () => {
      cancelled = true;
      clearDocumentPrintUrl();
    };
  }, [id]);

  // Keyboard shortcuts
  useEffect(() => {
    const onKey = (e) => {
      // Ctrl+P / Cmd+P prints the template too. In Electron the menu
      // accelerator handles it (same published URL), so the page must not
      // print twice there; in the browser this is the only Ctrl+P path.
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && ((e.key || "").toLowerCase() === "p" || e.code === "KeyP")) {
        if (typeof window !== "undefined" && window.karobarElectron) return;
        e.preventDefault();
        handlePrint();
        return;
      }
      if (!hasShortcutModifier(e)) return;
      const k = (e.key || "").toLowerCase();
      if (k === "b" || e.code === "KeyB") {
        e.preventDefault();
        navigate(-1);
      }
      if (k === "f" || e.code === "KeyF") {
        e.preventDefault();
        setSearchOpen(true);
      }
      // Alt+P = global product search; print is Ctrl+P only.
      if (k === "e" || e.code === "KeyE") {
        if (!can.update || inv?.status === "reversed") return;
        e.preventDefault();
        navigate(`/purchase-invoices/${id}/edit`);
      }
      // Alt+D = global Cash Drawer; delete has no Alt shortcut.
      if (k === "n" || e.code === "KeyN") {
        if (!can.create) return;
        e.preventDefault();
        navigate("/purchase-invoices/create");
      }
      if (k === "h" || e.code === "KeyH") {
        e.preventDefault();
        setIsDraftsOpen((prev) => !prev);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigate, id, can, inv?.status]);

  if (loading || permsLoading) return <PageSkeleton />;
  if (!inv) return <div className="p-4 text-sm dark:text-gray-400">Invoice not found.</div>;

  const fmt = (v) => ((v ?? "") === "" ? "" : String(v));
  const fmtMoney = (v) => {
    if (v === null || v === undefined || v === "") return "—";
    const num = Number(v);
    return Number.isFinite(num) ? num.toFixed(2) : String(v);
  };
  const fmtQty = (v) => {
    if (v === null || v === undefined || v === "") return "0";
    const num = Number(v);
    if (!Number.isFinite(num)) return String(v);
    return Number.isInteger(num) ? String(num) : String(Number(num.toFixed(2)));
  };
  const fmtPct = (v) => {
    if (v === null || v === undefined || v === "") return "—";
    const num = Number(v);
    if (!Number.isFinite(num)) return String(v);
    return `${Number(num.toFixed(2))}%`;
  };

  const fmtCur = (v) =>
    `${curBefore && curSym ? `${curSym} ` : ""}${to2(v).toFixed(2)}${!curBefore && curSym ? ` ${curSym}` : ""}`;
  // Per-item tax cell values: exact stored amount; % is the stored rate,
  // or derived from the amount (amount-edited rows) on the line net after
  // item discount less its pro-rata bill-discount share.
  const taxCell = (item, def) => {
    const rawRate = item?.[def.rateField];
    const rawAmount = item?.[def.amountField];
    if ((rawRate === null || rawRate === undefined) && (rawAmount === null || rawAmount === undefined)) {
      return { legacy: true, rate: null, amount: null };
    }
    const amount = to2(rawAmount);
    let rate = Number(rawRate || 0);
    if (!(rate > 0) && amount > 0) {
      const rowsTotal = itemMetrics.rowsTotal;
      const billDisc = to2(inv?.discount_amount);
      const share = rowsTotal > 0 ? billDisc * (Number(item?.sub_total || 0) / rowsTotal) : 0;
      const base = Number(item?.sub_total || 0) - share;
      rate = base > 0 ? (amount / base) * 100 : 0;
    }
    return { legacy: false, rate, amount };
  };

  // Row Sub Total matches the form: stored sub_total is goods after item
  // discount only, so add the row taxes (less WHT, less its bill-discount
  // share) — the column then sums to the footer TOTAL.
  const rowPayable = (item) => {
    const rowsTotal = itemMetrics.rowsTotal;
    const share = rowsTotal > 0 ? to2(inv?.discount_amount) * (Number(item?.sub_total || 0) / rowsTotal) : 0;
    return to2(
      Number(item?.sub_total || 0) - share
      + Number(item?.gst_amount || 0) + Number(item?.further_amount || 0)
      + Number(item?.adv_tax_amount || 0) + Number(item?.fed_amount || 0)
      - Number(item?.wht_amount || 0),
    );
  };

  const hasDueDateCol = Boolean(inv.invoice_type === "credit" || inv.due_date);
  const totalCols = hasWholesale ? 18 : 17;
  const paymentMethodLabel =
    PAYMENT_METHOD_LABELS[inv.payment_method] ||
    (inv.payment_method ? String(inv.payment_method).replace(/_/g, " ") : "Cash");

  return (
    <div
      className="purchase-show purchase-entry flex flex-col h-auto lg:h-[calc(100dvh-130px)]"
      autoComplete="off"
    >
      <style>{`
        @media print {
          .no-print { display: none !important; }
        }
        /* purchase-show tax redesign (Show page only): Design B pack+unit
           stacked cells, amber tax zone before Sale/Wholesale, comfortable normal numbers; bold only product + pack prices, fits 1280 without horizontal scroll. */
        .purchase-show .purchase-show-items { padding-inline: 6px; overflow-x: hidden; }
        .purchase-show .purchase-show-items thead th {
          white-space: normal; overflow-wrap: break-word; line-height: 1.15;
          padding: 5px 2px; font-size: 10.5px !important; font-weight: 400 !important;
          text-transform: uppercase; letter-spacing: 0; vertical-align: bottom;
        }
        .purchase-show .purchase-show-items thead th.purchase-show-th-tax {
          background: color-mix(in srgb, #f59e0b 22%, var(--workspace-surface));
          color: #9a3412;
        }
        .dark .purchase-show .purchase-show-items thead th.purchase-show-th-tax { color: #fdba74; }
        .purchase-show .purchase-show-items tbody td {
          padding: 4px 4px; vertical-align: middle; font-size: 13px !important; font-weight: 400 !important;
        }
        .purchase-show .ps-pack { display: block; font-size: 13.5px !important; font-weight: 400 !important; letter-spacing: -0.2px; line-height: 1.25; font-variant-numeric: tabular-nums; }
        .purchase-show .ps-pack-price { font-size: 14px !important; font-weight: 700 !important; }
        .purchase-show .ps-unit {
          display: flex; align-items: baseline; justify-content: flex-end; gap: 2px;
          color: var(--workspace-muted); font-size: 9px !important; font-weight: 400 !important; letter-spacing: -0.5px; white-space: nowrap; overflow: hidden;
          font-style: italic; line-height: 1.25; font-variant-numeric: tabular-nums;
        }
        .purchase-show .ps-unit b { font-size: 11px !important; letter-spacing: -0.3px; font-weight: 400 !important; }
        .purchase-show .ps-product-name { display: block; font-size: 13.5px !important; font-weight: 700 !important; letter-spacing: -0.2px; line-height: 1.25; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .purchase-show .ps-product-meta { display: block; font-size: 10px !important; font-weight: 400 !important; color: var(--workspace-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .purchase-show td.purchase-show-tax-cell { background: color-mix(in srgb, #f59e0b 10%, var(--workspace-reading-fill)); text-align: center; }
        .purchase-show .ps-tax-rate { display: block; font-size: 12.5px !important; font-weight: 400 !important; color: #9a3412; line-height: 1.25; font-variant-numeric: tabular-nums; }
        .dark .purchase-show .ps-tax-rate { color: #fdba74; }
        .purchase-show .ps-tax-amount { display: block; font-size: 10.5px !important; font-weight: 400 !important; letter-spacing: -0.3px; color: var(--workspace-muted); line-height: 1.25; font-variant-numeric: tabular-nums; }
        .purchase-show .ps-tax-zero { opacity: 0.45; }
        .purchase-show .ps-margin { display: block; font-size: 13.5px !important; font-weight: 400 !important; letter-spacing: -0.3px; color: #15803d; line-height: 1.25; font-variant-numeric: tabular-nums; }
        .dark .purchase-show .ps-margin { color: #4ade80; }
        .purchase-show .ps-margin.is-negative { color: #dc2626; }
        .purchase-show .ps-subtotal { font-size: 13px !important; font-weight: 400 !important; letter-spacing: -0.4px; font-variant-numeric: tabular-nums; }
        .purchase-show .ps-totals { font-size: 12.5px !important; font-weight: 400 !important; font-variant-numeric: tabular-nums; }
        .purchase-show .ps-totals b { font-size: 12.5px !important; font-weight: 400 !important; }
        .purchase-show .ps-total-final { font-size: 14px !important; font-weight: 400 !important; }
        @media screen and (max-width: 1023px) {
          .purchase-show .purchase-show-items { overflow-x: auto; }
        }
      `}</style>

      {inv.purchase_order && (
        <div className="g-toolbar px-3 py-1 text-[11px] flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 dark:border-slate-700">
          <span>
            Source Purchase Order:{" "}
            <a className="underline font-semibold" href={`/purchase-orders/${inv.purchase_order.id}`}>
              {inv.purchase_order.number}
            </a>
          </span>
          {inv.purchase_order.status && (
            <span className="px-2 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide bg-blue-500/10 text-blue-600 dark:text-blue-300">
              {String(inv.purchase_order.status).replace(/_/g, " ")}
            </span>
          )}
        </div>
      )}

      {/* ================= HEADER SECTION ================= */}
      <div className="purchase-show-header purchase-entry-header sticky top-0 z-10 shadow-sm" autoComplete="off">
        {/* ---- Compact Branded Title Banner ---- */}
        <div className="purchase-show-banner purchase-entry-banner px-3 py-1.5 flex items-center justify-between gap-2 flex-wrap">
          {/* Draggable: grab the invoice header to drag it to WhatsApp */}
          <DraggableDocument
            documentType="purchase_invoice"
            documentId={Number(inv?.id || id) || null}
            title={`Purchase Invoice ${inv?.posted_number || `#${inv?.id || id}`}`}
            surfaceSelector=".purchase-show"
          >
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="purchase-show-icon purchase-entry-icon w-8 h-8 rounded-lg flex items-center justify-center shadow-inner shrink-0">
              <ReceiptsIcon aria-hidden="true" className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="purchase-show-title purchase-entry-title text-sm font-bold leading-none">
                  Purchase Invoice
                </h2>
                {inv.posted_number && (
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-bold tracking-wide bg-blue-500/15 text-blue-700 dark:bg-blue-400/20 dark:text-blue-200 border border-blue-500/20">
                    #{fmt(inv.posted_number)}
                  </span>
                )}
                {inv.invoice_number && (
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-mono font-semibold bg-gray-500/10 text-gray-700 dark:bg-slate-700/80 dark:text-slate-300 border border-gray-400/20">
                    Bill #{fmt(inv.invoice_number)}
                  </span>
                )}
                {inv.status === "reversed" && (
                  <span className="px-2 py-0.5 rounded-md text-[10px] font-extrabold uppercase bg-rose-600 text-white tracking-wider border border-rose-400 shadow-xs">
                    REVERSED
                  </span>
                )}
              </div>
              <p className="purchase-show-shortcuts text-[10px] mt-0.5 hidden sm:block truncate">
                Alt+F search · Alt+E edit · Ctrl+P print · Alt+N new · Alt+B back
              </p>
            </div>
          </div>
          </DraggableDocument>

          <div className="flex flex-wrap items-center gap-1.5 no-print">
            {/* Read-only Debit / Credit Segmented Indicator */}
            <div
              className="purchase-entry-type flex items-center gap-0.5 rounded-md p-0.5 shadow-inner"
              aria-label="Invoice type"
            >
              {["debit", "credit"].map((type) => {
                const active = (inv.invoice_type || "debit") === type;
                return (
                  <span
                    key={type}
                    className={`karobar-tab purchase-entry-type-button inline-flex items-center gap-1 px-2.5 py-0.5 text-[11px] font-semibold rounded ${
                      active ? "is-active shadow-xs" : ""
                    }`}
                  >
                    <span>{type === "debit" ? "Debit" : "Credit"}</span>
                  </span>
                );
              })}
            </div>

            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              className={`h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 ${btnSecondary.className}`}
              style={btnSecondary.style}
              title="Search Purchase Invoices (Alt+F)"
            >
              <MagnifyingGlassIcon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Search</span>
            </button>

            {remainingAmount > 0.01 && inv.status !== "reversed" && (
              <button
                type="button"
                onClick={() => setPaymentModalOpen(true)}
                className="h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 bg-emerald-600 hover:bg-emerald-500 text-white shadow-xs flex items-center gap-1"
                title="Record payment to supplier against this invoice"
              >
                <BanknotesIcon className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Pay Supplier</span>
              </button>
            )}

            <button
              type="button"
              onClick={handlePrint}
              className={`h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 ${btnSecondary.className}`}
              style={btnSecondary.style}
              title="Print GRN / Purchase Invoice (Ctrl+P)"
            >
              <PrintIcon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Print</span>
            </button>

            <button
              type="button"
              onClick={() => setShareModalOpen(true)}
              className={`h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 ${btnSecondary.className}`}
              style={btnSecondary.style}
              title="Download PDF or Share via WhatsApp / Email"
            >
              <ShareIcon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>PDF / Share</span>
            </button>

            <button
              type="button"
              onClick={() => setHistoryModalOpen(true)}
              className={`h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 ${btnSecondary.className}`}
              style={btnSecondary.style}
              title="View audit history"
            >
              <HistoryIcon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>History</span>
            </button>

            <button
              type="button"
              onClick={() => {
                fetchDrafts();
                setIsDraftsOpen(true);
              }}
              className={`h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 ${btnSecondary.className} relative flex items-center gap-1.5`}
              style={btnSecondary.style}
              title="Open Held Invoices (Alt+H)"
            >
              <HistoryIcon className="w-3.5 h-3.5 text-amber-400" aria-hidden="true" />
              <span>Held</span>
              {draftsList.length > 0 && (
                <span className="inline-flex items-center justify-center px-1.5 py-0.2 text-[10px] font-bold leading-none text-white bg-amber-500 rounded-full">
                  {draftsList.length}
                </span>
              )}
            </button>

            <Guard when={can.delete}>
              {inv.status !== "reversed" && (
                <button
                  type="button"
                  onClick={() => setVoidModalOpen(true)}
                  className="h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 bg-amber-500 hover:bg-amber-600 text-white shadow-xs flex items-center gap-1"
                  title="Void / Reverse this invoice safely"
                >
                  <VoidIcon className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Void</span>
                </button>
              )}
            </Guard>

            <Guard when={can.update}>
              {inv.status !== "reversed" ? (
                <button
                  type="button"
                  onClick={() => navigate(`/purchase-invoices/${id}/edit`)}
                  className={`h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 ${btnSecondary.className}`}
                  style={btnSecondary.style}
                  title="Edit Invoice (Alt+E)"
                >
                  <EditIcon className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Edit</span>
                </button>
              ) : (
                <span
                  className="h-7 px-2.5 rounded-md text-[11px] font-semibold opacity-40 cursor-not-allowed bg-gray-200 dark:bg-slate-700 text-gray-500 flex items-center gap-1"
                  title="Reversed invoices cannot be edited"
                >
                  <EditIcon className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Edit</span>
                </span>
              )}
            </Guard>

            <Guard when={can.delete}>
              <button
                type="button"
                onClick={openDeleteModal}
                className={`h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 ${btnDanger.className}`}
                style={btnDanger.style}
                title="Delete Invoice"
              >
                <DeleteIcon className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Delete</span>
              </button>
            </Guard>

            <Guard when={can.create}>
              <button
                type="button"
                onClick={() => navigate("/purchase-invoices/create")}
                className={`h-7 px-2.5 rounded-md text-[11px] font-semibold transition-all duration-200 ${btnPrimary.className}`}
                style={btnPrimary.style}
                title="New Purchase Invoice (Alt+N)"
              >
                <PlusIcon className="w-3.5 h-3.5" aria-hidden="true" />
                <span>New</span>
              </button>
            </Guard>

            <button
              type="button"
              onClick={() => navigate(-1)}
              className={`h-7 px-2.5 rounded-md text-[11px] font-medium transition-all duration-200 ${btnGlass.className}`}
              style={btnGlass.style}
              title="Back (Alt+B)"
            >
              <ArrowLeftIcon className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Back</span>
            </button>
          </div>
        </div>

        {/* ---- Compact Header Details Table Card (matches SaleInvoice/Show & PurchaseInvoiceForm) ---- */}
        <div className="purchase-show-details purchase-entry-details px-3 py-1.5">
          <div className={`overflow-x-auto rounded-lg border ${isDark ? "border-slate-700" : "border-gray-200"}`}>
            <table className="w-full text-[11px] border-collapse">
              <thead>
                <tr
                  className={`border-b text-[9.5px] font-semibold uppercase tracking-wide ${
                    isDark
                      ? "bg-slate-800/90 text-slate-400 border-slate-700"
                      : "bg-gray-50 text-gray-500 border-gray-200"
                  }`}
                >
                  <th className={`px-2.5 py-1 text-left border-r w-28 ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    Posted #
                  </th>
                  <th className={`px-2.5 py-1 text-left border-r w-28 ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    Posted Date
                  </th>
                  <th className={`px-2.5 py-1 text-left border-r min-w-[180px] ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    Supplier
                  </th>
                  <th className={`px-2.5 py-1 text-left border-r w-28 ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    Invoice #
                  </th>
                  <th className={`px-2.5 py-1 text-right border-r w-28 ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    Bill Amount
                  </th>
                  <th className={`px-2.5 py-1 text-right border-r w-24 ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    Difference
                  </th>
                  {hasDueDateCol && (
                    <th className={`px-2.5 py-1 text-left border-r w-28 ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                      Due Date
                    </th>
                  )}
                  <th className={`px-2.5 py-1 text-center border-r w-28 ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    Items / Qty
                  </th>
                  <th className="px-2.5 py-1 text-left min-w-[160px]">Remarks</th>
                </tr>
              </thead>
              <tbody>
                <tr className={isDark ? "bg-slate-800/60 text-slate-200" : "bg-white text-gray-800"}>
                  <td className={`px-2.5 py-1.5 font-mono font-semibold border-r ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    {fmt(inv.posted_number) || "—"}
                  </td>
                  <td className={`px-2.5 py-1.5 font-mono border-r ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    {fmt(inv.posted_date) || "—"}
                  </td>
                  <td
                    className={`px-2.5 py-1.5 font-semibold border-r ${
                      isDark ? "border-slate-700 text-blue-300" : "border-gray-200 text-blue-700"
                    }`}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <BuildingStorefrontIcon className="w-3.5 h-3.5 shrink-0 text-blue-500" aria-hidden="true" />
                      <span>{inv.supplier?.name ?? inv.supplier_id ?? "—"}</span>
                    </span>
                  </td>
                  <td className={`px-2.5 py-1.5 font-mono font-medium border-r ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    {fmt(inv.invoice_number) || "—"}
                  </td>
                  <td className={`px-2.5 py-1.5 font-mono font-semibold text-right border-r ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    {fmtMoney(inv.invoice_amount)}
                  </td>
                  <td
                    className={`px-2.5 py-1.5 font-mono font-bold text-right border-r ${
                      isDark ? "border-slate-700" : "border-gray-200"
                    } ${
                      Math.abs(difference) > 0.009
                        ? "text-red-600 dark:text-red-400"
                        : "text-emerald-600 dark:text-emerald-400"
                    }`}
                  >
                    {difference.toFixed(2)}
                  </td>
                  {hasDueDateCol && (
                    <td className={`px-2.5 py-1.5 font-mono border-r ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                      {fmt(inv.due_date) || "—"}
                    </td>
                  )}
                  <td className={`px-2.5 py-1.5 text-center font-mono border-r ${isDark ? "border-slate-700" : "border-gray-200"}`}>
                    <span className="font-bold">{itemMetrics.count}</span>
                    <span className="text-[10px] text-gray-500 dark:text-slate-400 ml-1">
                      ({fmtQty(itemMetrics.totalPacks)}P / {itemMetrics.totalUnits}U)
                    </span>
                  </td>
                  <td className="px-2.5 py-1.5 text-gray-700 dark:text-slate-300">
                    {fmt(inv.remarks) || "—"}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* ================= ITEMS SECTION =================
          Workflow order (same as the form): Product Batch Expiry Qty
          Purchase Disc Bonus Taxes Sale Wholesale Margin Avg SubTotal.
          Pack value big on top, unit value small grey under it. */}
      <div className="purchase-show-items purchase-entry-items flex-1 min-h-0 overflow-auto px-2 py-1.5" autoComplete="off">
        <table className="invoice-repeater-table w-full lg:table-fixed border-collapse text-[13px]">
          <colgroup>
            <col style={{ width: 28 }} />
            <col />
            <col style={{ width: 72 }} />
            <col style={{ width: 56 }} />
            <col style={{ width: 64 }} />
            <col style={{ width: 68 }} />
            <col style={{ width: 42 }} />
            <col style={{ width: 52 }} />
            {PURCHASE_TAX_DEFS.map((def) => (
              <col key={def.key} style={{ width: def.width }} />
            ))}
            <col style={{ width: 64 }} />
            {hasWholesale && <col style={{ width: 78 }} />}
            <col style={{ width: 60 }} />
            <col style={{ width: 64 }} />
            <col style={{ width: 82 }} />
          </colgroup>
          <thead className="sticky top-0 bg-gray-100 dark:bg-slate-700 z-5">
            <tr>
              <th className="border purchase-th-readonly dark:border-slate-600">#</th>
              <th className="border purchase-th-editable text-left px-2 dark:border-slate-600">Product</th>
              <th className="border purchase-th-editable dark:border-slate-600">Batch</th>
              <th className="border purchase-th-editable dark:border-slate-600">Expiry</th>
              <th className="border purchase-th-editable dark:border-slate-600" title="Pack quantity on top, unit quantity under it">Qty P/U</th>
              <th className="border purchase-th-editable dark:border-slate-600" title="Pack purchase price on top, unit price under it">Purchase P/U</th>
              <th className="border purchase-th-editable dark:border-slate-600">Disc%</th>
              <th className="border purchase-th-editable dark:border-slate-600" title="Pack bonus on top, unit bonus under it">Bonus P/U</th>
              {PURCHASE_TAX_DEFS.map((def) => (
                <th
                  key={def.key}
                  className="border purchase-show-th-tax dark:border-slate-600"
                  title={`${def.label} % on top, ${curSym || "currency"} amount under it${def.key === "wht" ? " — withheld from supplier, deducted from payable" : def.key === "adv" ? " — advance withholding tax, added to payable once" : ""}`}
                >
                  {def.header}
                  <span className="block normal-case text-[9px] font-bold opacity-70">{curSym || "Amt"} ↓</span>
                </th>
              ))}
              <th className="border purchase-th-editable dark:border-slate-600" title="Pack sale price on top, unit sale price under it">Sale P/U</th>
              {hasWholesale && (
                <th className="border purchase-th-editable dark:border-slate-600" title="Wholesale pack price on top, wholesale unit price under it">Wholesale P/U</th>
              )}
              <th className="border purchase-th-readonly dark:border-slate-600" title="Retail Margin % on top, Wholesale Margin % under it">Margin/W.S.</th>
              <th className="border purchase-th-readonly dark:border-slate-600" title="Average landed unit cost">Avg Cost</th>
              <th className="border purchase-th-readonly dark:border-slate-600" title="Row total: goods after discounts + GST + Further + Adv + FED − WHT (same as the form)">Sub Total</th>
            </tr>
          </thead>

          <tbody>
            {(inv.items || []).map((item, i) => {
              const brand = item.product?.brand?.name || item.product?.brand_name || "";
              const previousBrand =
                inv.items[i - 1]?.product?.brand?.name || inv.items[i - 1]?.product?.brand_name || "";
              const isBrandGroupStart = i === 0 || previousBrand !== brand;
              const groupCount = brandGroupStartCounts.get(i) || 1;
              const hasDisc = Number(item.item_discount_percentage || 0) > 0;
              const packUnit = (pack, unit, fmtFn, boldPackPrice = false) => (
                <>
                  <span className={`ps-pack${boldPackPrice ? " ps-pack-price" : ""}`}>{fmtFn(pack)}</span>
                  <span className="ps-unit">
                    <span>unit</span>
                    <b>{fmtFn(unit)}</b>
                  </span>
                </>
              );

              return (
                <Fragment key={item.id || i}>
                  {isBrandGroupStart && (
                    <tr className="purchase-invoice-brand-heading">
                      <th colSpan={totalCols} scope="rowgroup">
                        <span className="inline-flex items-center gap-1.5">
                          <span>{brand || "No Brand"}</span>
                          <span className="font-normal opacity-60">· {groupCount}</span>
                        </span>
                      </th>
                    </tr>
                  )}
                  <tr className="invoice-repeater-row text-center dark:text-gray-200">
                    <td
                      data-label="Item #"
                      className="invoice-cell-index-only border px-1 font-mono font-bold text-gray-500 dark:text-slate-400 dark:border-slate-600"
                    >
                      {i + 1}
                    </td>
                    <td
                      data-label="Product"
                      className="invoice-cell-product border px-2 text-left text-gray-900 dark:text-gray-100 dark:border-slate-600"
                    >
                      <span className="ps-product-name" title={fmt(item.product?.name ?? item.product_name ?? 'Product #' + item.product_id)}>
                        {fmt(item.product?.name ?? item.product_name ?? 'Product #' + item.product_id)}
                      </span>
                      <span className="ps-product-meta">
                        {[brand, item.pack_size ? `Pack ${fmtQty(item.pack_size)}` : "", item.product?.product_code || ""]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    </td>
                    <td
                      data-label="Batch"
                      className="border px-1 font-mono font-semibold text-gray-700 dark:text-slate-300 dark:border-slate-600 truncate"
                      title={item.batch || "Unassigned"}
                    >
                      {fmt(item.batch) || "—"}
                    </td>
                    <td
                      data-label="Expiry"
                      title={item.expiry ? String(item.expiry).trim().slice(0, 10) : undefined}
                      className="border px-1 font-mono font-semibold text-gray-700 dark:text-slate-300 dark:border-slate-600"
                    >
                      {item.expiry
                        ? String(item.expiry)
                            .trim()
                            .slice(0, 10)
                            .replace(/^(\d{4})-(\d{2})(?:-\d{2})?$/, "$2/$1")
                        : "—"}
                    </td>
                    <td data-label="Qty (Pack / Unit)" className="border px-1.5 text-right font-mono dark:border-slate-600">
                      {packUnit(item.pack_quantity, item.unit_quantity, fmtQty)}
                    </td>
                    <td data-label="Purchase Price (Pack / Unit)" className="border px-1.5 text-right font-mono dark:border-slate-600">
                      {packUnit(item.pack_purchase_price, item.unit_purchase_price, fmtMoney, true)}
                    </td>
                    <td
                      data-label="Disc %"
                      className={`border px-1 font-mono text-[13.5px] font-extrabold dark:border-slate-600 ${
                        hasDisc ? "text-rose-600 dark:text-rose-400" : "text-gray-400 dark:text-slate-500"
                      }`}
                    >
                      {hasDisc ? fmtPct(item.item_discount_percentage) : "0"}
                    </td>
                    <td data-label="Bonus (Pack / Unit)" className="border px-1.5 text-right font-mono dark:border-slate-600">
                      {packUnit(item.pack_bonus, item.unit_bonus, fmtQty)}
                    </td>
                    {PURCHASE_TAX_DEFS.map((def) => {
                      const cell = taxCell(item, def);
                      const zero = !cell.legacy && !(cell.amount > 0) && !(cell.rate > 0);
                      return (
                        <td
                          key={def.key}
                          data-label={`${def.label} % / Amount`}
                          className="purchase-show-tax-cell border px-1 font-mono dark:border-slate-600"
                          title={
                            cell.legacy
                              ? `${def.label}: no per-item tax saved on this (legacy) invoice`
                              : `${def.label} ${formatTaxRateDisplay(cell.rate)}% = ${fmtCur(cell.amount)}${def.key === "gst" ? (isClaimable(item.gst_claimable) ? " (claimable)" : " (not claimable)") : ""}`
                          }
                        >
                          {cell.legacy ? (
                            <span className="ps-tax-rate ps-tax-zero">—</span>
                          ) : (
                            <>
                              <span className={`ps-tax-rate${zero ? " ps-tax-zero" : ""}`}>
                                {formatTaxRateDisplay(cell.rate)}
                                {def.key === "gst" && isClaimable(item.gst_claimable) && cell.amount > 0 ? "✓" : ""}
                              </span>
                              <span className={`ps-tax-amount${zero ? " ps-tax-zero" : ""}`}>{cell.amount.toFixed(2)}</span>
                            </>
                          )}
                        </td>
                      );
                    })}
                    <td data-label="Sale Price (Pack / Unit)" className="border px-1.5 text-right font-mono dark:border-slate-600">
                      {packUnit(item.pack_sale_price, item.unit_sale_price, fmtMoney, true)}
                    </td>
                    {hasWholesale && (
                      <td data-label="Wholesale Price (Pack / Unit)" className="border px-1.5 text-right font-mono dark:border-slate-600">
                        {packUnit(item.whole_sale_pack_price, item.whole_sale_unit_price, fmtMoney, true)}
                      </td>
                    )}
                    <td data-label="Margin % / W.S. Margin %" className="border px-1.5 text-right font-mono dark:border-slate-600">
                      <span className={`ps-margin${Number(item.margin || 0) < 0 ? " is-negative" : ""}`}>
                        {item.margin === null || item.margin === undefined ? "—" : Number(item.margin).toFixed(2)}
                      </span>
                      {hasWholesale && (
                        <span className="ps-unit">
                          <span>ws</span>
                          <b>
                            {item.whole_sale_margin === null || item.whole_sale_margin === undefined
                              ? "—"
                              : Number(item.whole_sale_margin).toFixed(2)}
                          </b>
                        </span>
                      )}
                    </td>
                    <td
                      data-label="Avg Cost"
                      className="border px-1.5 text-right font-mono text-[13px] font-bold text-gray-700 dark:text-slate-200 dark:border-slate-600"
                    >
                      {fmtMoney(item.avg_price)}
                    </td>
                    <td
                      data-label="Sub Total"
                      className="invoice-cell-subtotal border px-2 text-right font-mono text-gray-900 dark:text-gray-100 dark:border-slate-600"
                    >
                      <span className="ps-subtotal">{rowPayable(item).toFixed(2)}</span>
                    </td>
                  </tr>
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* ================= COMPACT 2-ROW FOOTER SECTION (matches PurchaseInvoiceForm) ================= */}
      <div
        className="purchase-show-footer purchase-entry-footer lg:sticky lg:bottom-0 z-10 border-t shadow-[0_-4px_16px_-6px_rgba(0,0,0,0.18)]"
        autoComplete="off"
      >
        <div className="px-3 py-1.5 space-y-1">
          {/* ---- Row 1: Bonus + split totals equation ----
              Goods − Disc + GST + Further + Adv + FED − WHT = TOTAL
              (legacy invoice Tax only when no per-item tax exists).
              Currency prefix/suffix comes from Settings. */}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <div className="flex items-center gap-3 flex-wrap">
              {(itemMetrics.totalBonusPacks > 0 || itemMetrics.totalBonusUnits > 0) && (
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-bold uppercase tracking-wide text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                    Bonus
                  </span>
                  <div className="purchase-readonly-field h-7 flex items-center px-2 rounded-md text-[13px] font-mono font-bold !text-emerald-600 dark:!text-emerald-400">
                    {fmtQty(itemMetrics.totalBonusPacks)}P / {itemMetrics.totalBonusUnits}U
                  </div>
                </div>
              )}
              {inv.advance_tax_cpr_no && (
                <span className="text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-300 whitespace-nowrap">
                  Adv Tax 236H · CPR {inv.advance_tax_cpr_no}
                </span>
              )}
              {!taxTotals.hasItemTax && taxTotals.legacyTax > 0 && (
                <span className="text-[11.5px] font-semibold text-gray-500 dark:text-gray-400 whitespace-nowrap" title="Invoice tax saved before per-item taxes">
                  Legacy invoice tax{inv.tax_percentage ? ` (${to2(inv.tax_percentage)}%)` : ""}
                </span>
              )}
            </div>

            <div
              className="ps-totals flex items-center gap-x-2 gap-y-1 flex-wrap ml-auto whitespace-nowrap"
              aria-label="Invoice totals"
            >
              <span>Goods <b className="font-mono">{itemMetrics.rowsTotal.toFixed(2)}</b></span>
              <span className="text-red-500 dark:text-red-400">
                − Disc{to2(inv.discount_percentage) > 0 ? ` (${to2(inv.discount_percentage)}%)` : ""}{" "}
                <b className="font-mono">{to2(inv.discount_amount).toFixed(2)}</b>
              </span>
              <span>+ GST <b className="font-mono">{taxTotals.gst.toFixed(2)}</b></span>
              <span>+ Further <b className="font-mono">{taxTotals.further.toFixed(2)}</b></span>
              <span>+ Adv <b className="font-mono">{taxTotals.adv.toFixed(2)}</b></span>
              <span>+ FED <b className="font-mono">{taxTotals.fed.toFixed(2)}</b></span>
              <span>− WHT <b className="font-mono">{taxTotals.wht.toFixed(2)}</b></span>
              {taxTotals.legacyTax > 0 && (
                <span title="Invoice tax saved before per-item taxes">
                  + Tax <b className="font-mono">{taxTotals.legacyTax.toFixed(2)}</b>
                </span>
              )}
              <span aria-hidden="true" className="font-extrabold">=</span>
              <span
                className="ps-total-final h-8 inline-flex items-center gap-1.5 px-3 rounded-md font-mono border"
                style={{
                  background: `${themeColors.primary}14`,
                  color: themeColors.primary,
                  borderColor: `${themeColors.primary}40`,
                }}
                title="Total Amount payable to supplier"
              >
                TOTAL {fmtCur(totalAmount)}
              </span>
            </div>
          </div>

          {/* ---- Row 2: Payment Method & Account + Total Paid + Remaining + Quick Actions ---- */}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 pt-1 border-t border-gray-100 dark:border-slate-700/60">
            <div className="flex items-center gap-3 flex-wrap">
              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 whitespace-nowrap">
                  Method
                </span>
                <div className="purchase-readonly-field h-7 flex items-center px-2.5 rounded-md text-xs font-semibold text-gray-900 dark:text-gray-100 capitalize">
                  {paymentMethodLabel}
                </div>
              </div>

              {inv.account && (
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 whitespace-nowrap">
                    Account
                  </span>
                  <div className="purchase-readonly-field h-7 flex items-center px-2.5 rounded-md text-xs font-medium text-gray-900 dark:text-gray-100">
                    {inv.account.code ? `${inv.account.code} · ` : ""}
                    {inv.account.name}
                  </div>
                </div>
              )}

              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 whitespace-nowrap">
                  Total Paid
                </span>
                <div className="purchase-readonly-field h-7 min-w-[84px] flex items-center justify-end px-2 rounded-md text-xs font-bold font-mono text-gray-900 dark:text-gray-100">
                  {totalPaid.toFixed(2)}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                <span className="text-[10px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 whitespace-nowrap">
                  Remaining
                </span>
                <div
                  className={`purchase-readonly-field h-7 min-w-[84px] flex items-center justify-end px-2 rounded-md text-xs font-bold font-mono ${
                    remainingAmount > 0.009
                      ? "!text-amber-600 dark:!text-amber-400"
                      : "!text-emerald-600 dark:!text-emerald-400"
                  }`}
                >
                  {remainingAmount.toFixed(2)}
                </div>
              </div>

              {inv.invoice_type === "credit" && to2(totalPaid - totalAmount) > 0.009 && (
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-emerald-600 dark:text-emerald-400 whitespace-nowrap">
                    Ledger Credit
                  </span>
                  <div className="purchase-readonly-field h-7 min-w-[84px] flex items-center justify-end px-2 rounded-md text-xs font-bold font-mono !text-emerald-600 dark:!text-emerald-400">
                    +{to2(totalPaid - totalAmount).toFixed(2)}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2 ml-auto no-print">
              <Guard when={can.update}>
                {inv.status !== "reversed" && (
                  <button
                    type="button"
                    onClick={() => navigate(`/purchase-invoices/${id}/edit`)}
                    className={`h-7 px-3 rounded-md text-xs font-semibold transition-all duration-200 ${btnSecondary.className}`}
                    style={btnSecondary.style}
                  >
                    <EditIcon className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Edit</span>
                  </button>
                )}
              </Guard>
              <Guard when={can.create}>
                <button
                  type="button"
                  onClick={() => navigate("/purchase-invoices/create")}
                  className={`h-7 px-3.5 rounded-md text-xs font-semibold transition-all duration-200 ${btnPrimary.className}`}
                  style={btnPrimary.style}
                >
                  <PlusIcon className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>New Invoice</span>
                </button>
              </Guard>
            </div>
          </div>
        </div>
      </div>

      {/* ===== Delete Modal ===== */}
      {deleteModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeDeleteModal();
          }}
        >
          <div
            className="purchase-show-delete w-full max-w-md p-5"
            role="dialog"
            aria-modal="true"
            aria-label="Delete purchase invoice"
          >
            {deleteStep === 1 && (
              <div>
                <h2 className="text-lg font-semibold mb-2 dark:text-gray-200">Delete purchase invoice?</h2>
                <div className="text-xs text-gray-600 dark:text-gray-400 mb-2 space-y-0.5">
                  <div>
                    <b className="dark:text-gray-300">Posted #:</b> {fmt(inv?.posted_number)}
                  </div>
                  <div>
                    <b className="dark:text-gray-300">Invoice No:</b> {fmt(inv?.invoice_number)}
                  </div>
                  <div>
                    <b className="dark:text-gray-300">Supplier:</b> {fmt(inv.supplier?.name ?? "N/A")}
                  </div>
                  <div>
                    <b className="dark:text-gray-300">Total:</b> {totalAmount.toLocaleString()}
                  </div>
                  <div>
                    <b className="dark:text-gray-300">Paid:</b> {totalPaid.toLocaleString()}
                  </div>
                  <div>
                    <b className="dark:text-gray-300">Remaining:</b> {remainingAmount.toLocaleString()}
                  </div>
                </div>
                <p className="text-sm text-gray-600 dark:text-gray-400">This action cannot be undone.</p>
                <div className="mt-4 flex justify-end gap-2">
                  <button
                    className={`px-3 py-1.5 text-xs font-semibold transition-all duration-200 ${btnGlass.className}`}
                    style={btnGlass.style}
                    onClick={closeDeleteModal}
                  >
                    Cancel
                  </button>
                  <button
                    className={`px-3 py-1.5 text-xs font-semibold transition-all duration-200 ${btnDanger.className}`}
                    style={btnDanger.style}
                    onClick={() => setDeleteStep(2)}
                  >
                    Yes, continue
                  </button>
                </div>
              </div>
            )}

            {deleteStep === 2 && (
              <div>
                <h2 className="text-lg font-semibold mb-2 dark:text-gray-200">Confirm with password</h2>
                <p className="text-sm text-gray-600 dark:text-gray-400">
                  For security, please re-enter your password to delete this purchase invoice.
                </p>
                <input
                  type="password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Your password"
                  className="mt-3 w-full border rounded-sm px-3 py-2 focus:outline-hidden focus:ring-2 focus:ring-blue-500 dark:bg-slate-700 dark:border-slate-600 dark:text-gray-200 dark:placeholder-gray-500"
                  onKeyDown={(e) => {
                    if (e.key === "Enter") confirmAndDelete();
                    if (e.key === "Escape") closeDeleteModal();
                  }}
                />
                <div className="mt-4 flex justify-between">
                  <button
                    className={`px-3 py-1.5 text-xs font-semibold transition-all duration-200 ${btnGlass.className}`}
                    style={btnGlass.style}
                    onClick={() => setDeleteStep(1)}
                    disabled={deleting}
                  >
                    <ArrowLeftIcon className="w-4 h-4" aria-hidden="true" />
                    <span>Back</span>
                  </button>
                  <div className="flex gap-2">
                    <button
                      className={`px-3 py-1.5 text-xs font-semibold transition-all duration-200 ${btnGlass.className}`}
                      style={btnGlass.style}
                      onClick={closeDeleteModal}
                      disabled={deleting}
                    >
                      Cancel
                    </button>
                    <button
                      className={`px-3 py-1.5 text-xs font-semibold transition-all duration-200 disabled:opacity-60 ${btnDanger.className}`}
                      style={btnDanger.style}
                      onClick={confirmAndDelete}
                      disabled={deleting || password.trim() === ""}
                    >
                      {deleting ? "Deleting…" : "Confirm & Delete"}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ===== Search Modal ===== */}
      <PurchaseInvoiceSearch
        isOpen={searchOpen}
        onClose={() => setSearchOpen(false)}
        onSelect={(invoice) => {
          navigate(`/purchase-invoices/${invoice.id}`);
        }}
      />

      {/* Audit History Modal */}
      <DocumentHistoryModal
        isOpen={historyModalOpen}
        onClose={() => setHistoryModalOpen(false)}
        entityType="purchase_invoice"
        entityId={id}
        entityNumber={inv?.posted_number || inv?.invoice_number || `#${id}`}
      />

      {/* Outbound Document Share / PDF Modal */}
      <ShareDocumentModal
        isOpen={shareModalOpen}
        onClose={() => setShareModalOpen(false)}
        documentType="purchase_invoice"
        documentId={inv?.id || id}
      />

      {/* Void / Reversal Modal */}
      <VoidInvoiceModal
        isOpen={voidModalOpen}
        onClose={() => setVoidModalOpen(false)}
        onConfirm={handleConfirmVoid}
        invoice={inv}
        isReversing={isReversing}
      />

      {/* Record Payment Modal */}
      <RecordPaymentModal
        isOpen={paymentModalOpen}
        onClose={() => setPaymentModalOpen(false)}
        partyType="supplier"
        partyId={inv?.supplier_id}
        partyName={inv?.supplier?.name || ""}
        preselectedInvoiceId={id}
        onPaymentSuccess={async () => {
          const { data } = await axios.get(`/api/purchase-invoices/${id}`);
          setInv(data);
        }}
      />

      {/* Held Invoices Modal */}
      <InvoiceDraftsModal
        isOpen={isDraftsOpen}
        onClose={() => setIsDraftsOpen(false)}
        drafts={draftsList}
        onResumeDraft={(draftId) => {
          navigate(`/purchase-invoices/create?draft_id=${draftId}`);
        }}
        onDiscardDraft={async (draftId) => {
          try {
            await axios.delete(`/api/invoice-drafts/${draftId}`);
            toast.success("Draft discarded");
            fetchDrafts();
          } catch {
            toast.error("Failed to discard draft");
          }
        }}
        onStartBlank={() => {
          navigate("/purchase-invoices/create");
        }}
        type="purchase"
      />
    </div>
  );
}
