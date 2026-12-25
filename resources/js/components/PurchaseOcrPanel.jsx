import { useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconChevronDown as ChevronDownIcon, IconChevronUp as ChevronUpIcon, IconFileSearch as DocumentMagnifyingGlassIcon, IconX as XMarkIcon } from "@tabler/icons-react";

/*
 * Purchase invoice OCR (Phase 1 frontend).
 * Drag/drop, click or paste supplier invoice photo(s)/PDF -> POST /scan ->
 * human REVIEW of every row -> POST /prefill -> onApply(initialData) fills
 * the purchase form. This panel never saves/posts an invoice itself, never
 * creates a product, and never changes a sale price (rows are only flagged
 * "Sale price check"). Rendered only when the purchase_ocr_enabled
 * setting is ON: on Create.jsx (not for a purchase-order receive) and
 * on the Purchase Invoices index, where Import opens Create prefilled.
 */

const NUM_FIELDS = ["mrp", "tp", "qty", "bonus", "amount", "disc_pct", "disc_amt", "gst", "further", "add_gst", "adv", "net"];
// Enter / Shift+Enter walk these fields in order, then the next row's MRP.
const ROW_FIELDS = ["mrp", "tp", "qty", "bonus", "batch", "expiry", "amount", "disc_pct", "disc_amt", "gst", "further", "add_gst", "adv", "net"];
const STATUS_BADGE = {
  alias: "bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200",
  auto: "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200",
  review: "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200",
  none: "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200",
  po: "bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-200",
};
const STATUS_LABEL = { alias: "Remembered", auto: "Matched", review: "Check", none: "No match", po: "PO match" };
const inputCls =
  "h-7 w-full min-w-0 rounded border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-1 text-[11px] text-gray-900 dark:text-slate-100";
const badgeCls = "inline-block rounded px-1 py-px text-[10px] font-semibold leading-4";

const numOrNull = (v) => {
  if (v === "" || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const confText = (c) => {
  const n = Number(c);
  if (!Number.isFinite(n)) return "";
  return ` ${Math.round(n <= 1 ? n * 100 : n)}%`;
};
const errText = (e, fallback) => e?.response?.data?.message || e?.response?.data?.error || fallback;
const fmt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : String(v ?? "");
};
const pctText = (value, base, given) => {
  let pct = null;
  if (Number(base) > 0 && Number.isFinite(Number(value))) pct = ((Number(value) - Number(base)) / Number(base)) * 100;
  else if (given != null && Number.isFinite(Number(given))) pct = Number(given);
  if (pct == null) return "";
  return ` (${pct >= 0 ? "+" : ""}${Math.round(pct * 10) / 10}%)`;
};
const saleFlagText = (row) => {
  const f = row.sale_price_flag;
  if (typeof f === "string") return `Sale price check: ${f} — not changed`;
  if (f && typeof f === "object" && f.mrp != null && f.existing_pack_sale_price != null) {
    return `Sale price check: MRP ${fmt(f.mrp)} vs your ${fmt(f.existing_pack_sale_price)}${pctText(f.mrp, f.existing_pack_sale_price, f.diff_pct)} — not changed`;
  }
  return "Sale price check — not changed";
};
const purchaseFlagText = (row) => {
  const f = row.purchase_price_changed;
  if (typeof f === "string") return `Purchase price changed: ${f}`;
  if (f && typeof f === "object") {
    const tp = f.tp ?? row.tp;
    if (tp != null && f.existing_pack_purchase_price != null) {
      return `Purchase price changed: TP ${fmt(tp)} vs your ${fmt(f.existing_pack_purchase_price)}${pctText(tp, f.existing_pack_purchase_price, f.diff_pct)}`;
    }
  }
  return "Purchase price changed";
};
// Live row arithmetic: qty*tp*(1-disc%) + gst + further + add_gst
// (+ adv when this supplier's Net includes advance tax) = net.
const rowMathDiff = (row, advInNet) => {
  const tp = numOrNull(row.tp); const qty = numOrNull(row.qty); const net = numOrNull(row.net);
  if (tp == null || qty == null || net == null) return null;
  // Printed Discount Amount on the product row wins over Disc%
  // (never both — that would double-count, e.g. Muller ECP 7.85).
  const discAmt = numOrNull(row.disc_amt);
  const expected = (discAmt != null && discAmt > 0
    ? qty * tp - discAmt
    : qty * tp * (1 - (numOrNull(row.disc_pct) || 0) / 100))
    + (numOrNull(row.gst) || 0) + (numOrNull(row.further) || 0) + (numOrNull(row.add_gst) || 0)
    + (advInNet ? (numOrNull(row.adv) || 0) : 0);
  const diff = expected - net;
  return Math.abs(diff) > 1.5 ? diff : null;
};
const isProblemRow = (row) =>
  !row.product_id || row.status === "review" || row.status === "none"
  || (row.flags || []).length > 0 || Boolean(row.sale_price_flag);

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || "");
      resolve({
        name: file.name || "invoice-photo.png",
        mime: file.type || "application/octet-stream",
        dataBase64: url.includes(",") ? url.split(",")[1] : url,
        previewUrl: (file.type || "").startsWith("image/") ? url : null,
      });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export default function PurchaseOcrPanel({ onApply, autoOpen = false, onClose = null, applyLabel = "Apply to purchase form", successMessage = null }) {
  const [open, setOpen] = useState(autoOpen);
  const [files, setFiles] = useState([]);
  const [dragOver, setDragOver] = useState(false);
  const [status, setStatus] = useState(null);
  const [scanning, setScanning] = useState(false);
  const [scanProgress, setScanProgress] = useState("");
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null); // raw /scan response
  const [rows, setRows] = useState([]);
  const [supplier, setSupplier] = useState(null); // {id,name}
  const [invoice, setInvoice] = useState({});
  const [supplierQuery, setSupplierQuery] = useState("");
  const [supplierHits, setSupplierHits] = useState([]);
  const [rowSearch, setRowSearch] = useState({}); // key -> {q, hits}
  const [duplicateAck, setDuplicateAck] = useState(false);
  const [selectedPoId, setSelectedPoId] = useState(null);
  const [capture, setCapture] = useState(null); // QR phone-capture session
  const [phoneSetup, setPhoneSetup] = useState(null); // one-time iPhone/Android trust setup QR
  const captureTimer = useRef(null);
  const fileInputRef = useRef(null);
  const reviewRef = useRef(null);
  const supplierInputRef = useRef(null);
  const applyRef = useRef(null);
  const focusedResultRef = useRef(null);
  const searchTimers = useRef({});

  useEffect(() => {
    if (!open) return undefined;
    // Fire-and-forget: load OCR models now so the first scan is fast.
    axios.post("/api/purchase-ocr/warmup").catch(() => {});
    let active = true;
    axios.get("/api/purchase-ocr/status")
      .then(({ data }) => { if (active) setStatus(data); })
      .catch(() => { if (active) setStatus(null); });
    return () => { active = false; };
  }, [open]);

  const addFiles = async (list) => {
    const picked = Array.from(list || []).filter(
      (f) => (f.type || "").startsWith("image/") || f.type === "application/pdf" || /\.pdf$/i.test(f.name || "")
    );
    if (!picked.length) { setError("Please drop a photo (JPG/PNG) or PDF of the supplier invoice."); return; }
    setError("");
    try {
      const read = await Promise.all(picked.map(readFile));
      setFiles((prev) => [...prev, ...read]);
    } catch {
      setError("Could not read that file. Please try again.");
    }
  };

  // Paste a screenshot/photo anywhere on the page (before review opens).
  useEffect(() => {
    if (!open || result) return undefined;
    const onPaste = (e) => {
      const pasted = Array.from(e.clipboardData?.files || []);
      if (pasted.length) { e.preventDefault(); addFiles(pasted); }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, result]);

  const discard = () => {
    setResult(null); setRows([]); setSupplier(null); setInvoice({}); setDuplicateAck(false); setSelectedPoId(null);
    setSupplierQuery(""); setSupplierHits([]); setRowSearch({}); setError("");
  };

  // Esc closes the review (discards it; nothing was saved).
  useEffect(() => {
    if (!result) return undefined;
    const onKey = (e) => { if (e.key === "Escape") discard(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [result]);

  const acceptScanResult = (data) => {
    setOpen(true);
    setDuplicateAck(false);
    setSelectedPoId(data?.po_best_id ?? null);
    setResult(data);
    setSupplier(data?.supplier?.id ? { id: data.supplier.id, name: data.supplier.name || "" } : null);
    setSupplierQuery(data?.supplier?.name || "");
    setInvoice(data?.invoice || {});
    setRows((data?.rows || []).map((r, i) => ({
      ...r, _key: i, remember: true, pickedChanged: false,
      _scannedProductId: r.product_id ?? null, _scanned: { ...r },
    })));
  };

  // QR phone capture: desktop shows QR, phone (same Wi-Fi) scans it,
  // desktop approves the 6-digit code, photos upload, OCR review
  // opens here automatically. Join/upload window is 5 minutes
  // (extended by activity); once Send is pressed the session stays
  // until the review is ready or OCR fails — never expires mid-read.
  const stopCapturePoll = () => { clearTimeout(captureTimer.current); captureTimer.current = null; };
  const pollCapture = (id) => {
    stopCapturePoll();
    captureTimer.current = setTimeout(async () => {
      try {
        const { data } = await axios.get(`/api/purchase-ocr/capture-session/${id}`);
        setCapture((prev) => (prev && prev.id === id ? { ...prev, ...data } : prev));
        if (data.status === "done" && data.result) {
          stopCapturePoll(); setCapture(null); setScanning(false);
          acceptScanResult(data.result);
          toast.success("Phone photos received. Please review the rows below.");
          return;
        }
        if (data.status === "error" || data.status === "expired" || data.status === "cancelled") {
          stopCapturePoll(); setScanning(false);
          setError(data.error || "Phone capture ended. Show a new QR code and try again.");
          setCapture(null);
          return;
        }
        pollCapture(id);
      } catch {
        pollCapture(id); // transient; session expiry will surface
      }
    }, 1500);
  };
  const startCapture = async () => {
    setError("");
    try {
      const { data } = await axios.post("/api/purchase-ocr/capture-session", {
        ...(supplier?.id ? { supplier_id: supplier.id } : {}),
      });
      setCapture(data);
      pollCapture(data.id);
    } catch (e) {
      setError(errText(e, "Could not start phone capture."));
    }
  };
  const approveCapture = async () => {
    if (!capture) return;
    try {
      const { data } = await axios.post(`/api/purchase-ocr/capture-session/${capture.id}/approve`);
      setCapture((prev) => ({ ...prev, ...data }));
    } catch (e) { setError(errText(e, "Approve failed.")); }
  };
  const cancelCapture = async () => {
    stopCapturePoll();
    const id = capture?.id;
    setCapture(null); setScanning(false);
    if (id) axios.delete(`/api/purchase-ocr/capture-session/${id}`).catch(() => {});
  };
  useEffect(() => () => stopCapturePoll(), []);
  const showPhoneSetup = async () => {
    setError("");
    try {
      const { data } = await axios.post("/api/purchase-ocr/capture-setup-info");
      setPhoneSetup(data);
    } catch (e) {
      setError(errText(e, "Could not show the phone setup QR code."));
    }
  };

  // Multi-page safe scan: pages upload one by one, OCR runs as a
  // background job with progress (a 30-50 page invoice cannot ride
  // one JSON request). Falls back to the single-request scan only
  // when the job endpoint is missing (older server).
  const scan = async () => {
    if (!files.length || scanning) return;
    if (files.length > 60) { setError("Maximum 60 pages per scan."); return; }
    setScanning(true); setError(""); setScanProgress("");
    try {
      const { data: job } = await axios.post("/api/purchase-ocr/scan-jobs", {
        ...(supplier?.id ? { supplier_id: supplier.id } : {}),
      });
      for (let i = 0; i < files.length; i++) {
        setScanProgress(`Sending page ${i + 1} of ${files.length}…`);
        const f = files[i];
        const bytes = Uint8Array.from(atob(f.dataBase64), (c) => c.charCodeAt(0));
        await axios.post(
          `/api/purchase-ocr/scan-jobs/${job.id}/pages?name=${encodeURIComponent(f.name)}&mime=${encodeURIComponent(f.mime || "")}`,
          bytes, { headers: { "Content-Type": "application/octet-stream" } });
      }
      await axios.post(`/api/purchase-ocr/scan-jobs/${job.id}/start`);
      for (;;) {
        const { data } = await axios.get(`/api/purchase-ocr/scan-jobs/${job.id}`);
        if (data.status === "done" && data.result) { acceptScanResult(data.result); break; }
        if (data.status === "error") throw new Error(data.error || "Scan failed.");
        const pr = data.progress;
        setScanProgress(pr && pr.pages > 1
          ? `${pr.stage} — page ${pr.page} of ${pr.pages}…`
          : "Reading invoice…");
        await new Promise((r) => setTimeout(r, 1500));
      }
    } catch (e) {
      if (e?.response?.status === 404 && files.length <= 6) {
        try {
          const { data } = await axios.post("/api/purchase-ocr/scan", {
            files: files.map(({ name, mime, dataBase64 }) => ({ name, mime, dataBase64 })),
            ...(supplier?.id ? { supplier_id: supplier.id } : {}),
          });
          acceptScanResult(data);
        } catch (e2) {
          setError(errText(e2, "Scan failed. Please try a clearer photo."));
        }
      } else {
        setError(errText(e, "Scan failed. Please try a clearer photo."));
      }
    } finally {
      setScanning(false); setScanProgress("");
    }
  };

  const setRow = (key, patch) =>
    setRows((prev) => prev.map((r) => (r._key === key ? { ...r, ...patch } : r)));

  const pickProduct = (row, id, name) => {
    setRow(row._key, {
      product_id: id, product_name: name,
      pickedChanged: String(id ?? "") !== String(row._scannedProductId ?? ""),
    });
    setRowSearch((s) => ({ ...s, [row._key]: { q: "", hits: [] } }));
  };

  const searchProducts = (row, q) => {
    setRowSearch((s) => ({ ...s, [row._key]: { q, hits: s[row._key]?.hits || [] } }));
    clearTimeout(searchTimers.current[row._key]);
    if (q.trim().length < 2) return;
    searchTimers.current[row._key] = setTimeout(async () => {
      try {
        const { data } = await axios.get("/api/products/search", { params: { q: q.trim(), limit: 20 } });
        const hits = Array.isArray(data) ? data : data?.data || [];
        setRowSearch((s) => ({ ...s, [row._key]: { q, hits } }));
      } catch { /* keep typing */ }
    }, 250);
  };

  const searchSuppliers = (q) => {
    setSupplierQuery(q);
    clearTimeout(searchTimers.current.supplier);
    if (q.trim().length < 2) { setSupplierHits([]); return; }
    searchTimers.current.supplier = setTimeout(async () => {
      try {
        const { data } = await axios.get("/api/suppliers/search", { params: { q: q.trim(), limit: 20 } });
        setSupplierHits(Array.isArray(data) ? data : data?.data || []);
      } catch { setSupplierHits([]); }
    }, 250);
  };

  const focusRow = (idx) => {
    const row = rows[idx];
    if (!row || !reviewRef.current) return false;
    const sel = !row.product_id
      ? `[data-ocr-search="${row._key}"]`
      : `[data-ocr-row="${row._key}"][data-ocr-field="mrp"]`;
    const el = reviewRef.current.querySelector(sel);
    if (!el) return false;
    el.focus();
    if (el.select) el.select();
    return true;
  };
  const jumpProblem = (next) => {
    const problems = rows.map((r, i) => (isProblemRow(r) ? i : -1)).filter((i) => i >= 0);
    if (!problems.length) return;
    if (!next) { focusRow(problems[0]); return; }
    const cur = Number(document.activeElement?.dataset?.ocrRowIdx);
    const after = problems.find((i) => i > (Number.isFinite(cur) ? cur : -1));
    focusRow(after ?? problems[0]);
  };

  // After a scan, land on the supplier (if missing) or first problem row.
  useEffect(() => {
    if (!result || focusedResultRef.current === result) return undefined;
    focusedResultRef.current = result;
    const t = setTimeout(() => {
      if (!supplier?.id) { supplierInputRef.current?.focus(); supplierInputRef.current?.select?.(); return; }
      const first = rows.findIndex(isProblemRow);
      if (first >= 0) focusRow(first);
      else applyRef.current?.focus();
    }, 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);

  const duplicate = result?.duplicate?.exists ? result.duplicate : null;
  const duplicateExact = duplicate?.severity === "exact";
  const missingProduct = rows.filter((r) => !r.product_id);
  const canApply = Boolean(supplier?.id) && rows.length > 0 && missingProduct.length === 0
    && !(duplicateExact && !duplicateAck) && !applying;

  const poCandidates = result?.po_candidates || [];
  const selectedPo = poCandidates.find((c) => String(c.purchase_order_id) === String(selectedPoId)) || null;
  const apply = async (mode) => {
    const receivePoId = mode === "none" ? null
      : mode === "po" ? selectedPoId
      : (selectedPoId ?? null);
    if (!supplier?.id) { setError("Pick the supplier first — the scan could not confirm it."); return; }
    if (duplicateExact && !duplicateAck) {
      setError("This looks like an exact duplicate. Tick \u201cThis is not a duplicate \u2014 enter it anyway\u201d first if it really is a new invoice.");
      return;
    }
    if (missingProduct.length) {
      setError(`${missingProduct.length} row(s) have no product picked. Pick a product for every row — products are never created automatically.`);
      return;
    }
    setApplying(true); setError("");
    try {
      const confirmedRows = rows.map((r) => {
        const out = { ...r };
        delete out._key; delete out.remember; delete out.pickedChanged;
        delete out._scannedProductId; delete out._scanned;
        NUM_FIELDS.forEach((f) => { out[f] = numOrNull(r[f]); });
        return out;
      });
      const { data } = await axios.post("/api/purchase-ocr/prefill", {
        supplier_id: supplier.id,
        purchase_order_id: receivePoId ? Number(receivePoId) : null,
        invoice: {
          ...invoice,
          total: numOrNull(invoice.total), gst: numOrNull(invoice.gst),
          further: numOrNull(invoice.further), add_gst: numOrNull(invoice.add_gst), advance_tax: numOrNull(invoice.advance_tax), adv_in_net: Boolean(invoice.adv_in_net),
        },
        rows: confirmedRows,
      });
      // Learn from this confirmed review (aliases + corrections + supplier
      // layout) in ONE call. Failure only warns — it never blocks applying.
      // If /learn fails, fall back to per-row /alias for changed picks.
      try {
        await axios.post("/api/purchase-ocr/learn", {
          supplier_id: supplier.id,
          supplier_name_printed: result?.supplier_name_printed || result?.supplier?.name_printed
            || result?.supplier_name || invoice.supplier_name_printed || invoice.supplier_name
            || supplier.name || supplierQuery || null,
          format: result?.template?.format || result?.format || null,
          invoice: {
            ...invoice,
            total: numOrNull(invoice.total), gst: numOrNull(invoice.gst),
            further: numOrNull(invoice.further), add_gst: numOrNull(invoice.add_gst), advance_tax: numOrNull(invoice.advance_tax), adv_in_net: Boolean(invoice.adv_in_net),
          },
          rows: rows.map((r, i) => {
            const scanned = { ...(r._scanned || {}) };
            delete scanned.candidates;
            NUM_FIELDS.forEach((f) => { if (f in scanned) scanned[f] = numOrNull(scanned[f]); });
            return {
              invoice_name: r.invoice_name,
              status: r.status,
              preselected: Boolean(r.preselected),
              remember: Boolean(r.remember),
              scanned,
              corrected: confirmedRows[i],
            };
          }),
        });
      } catch {
        const aliasRows = rows.filter((r) => r.pickedChanged && r.remember && r.product_id && r.invoice_name);
        let aliasFailed = 0;
        for (const r of aliasRows) {
          try {
            await axios.post("/api/purchase-ocr/alias", {
              supplier_id: supplier.id, invoice_name: r.invoice_name, product_id: r.product_id,
            });
          } catch { aliasFailed += 1; }
        }
        toast.error(aliasFailed
          ? "Form filled, but this review could not be remembered for next time."
          : "Form filled, but learning from this review failed — name matches were still remembered.");
      }
      onApply(data?.initialData || data?.data || data);
      toast.success(successMessage || "Invoice filled into the form — check it and press Save. Nothing is saved yet.");
      setFiles([]); discard();
    } catch (e) {
      setError(errText(e, "Could not fill the form from this scan. Your review is still here."));
    } finally {
      setApplying(false);
    }
  };

  const statusCounts = { auto: 0, alias: 0, review: 0, none: 0, po: 0 };
  rows.forEach((r) => { if (r.status in statusCounts) statusCounts[r.status] += 1; });
  const flagsCount = rows.reduce((s, r) => s + (r.flags || []).length, 0);
  const saleChecksCount = rows.filter((r) => r.sale_price_flag).length;
  const liveRowsTotal = rows.reduce((s, r) => s + (numOrNull(r.net) || 0) + (invoice.adv_in_net ? 0 : (numOrNull(r.adv) || 0)), 0);
  const invoiceTotal = numOrNull(invoice.total);
  const totalDiff = invoiceTotal == null ? null : liveRowsTotal - invoiceTotal;
  const engineBlocked = status && status.models_present === false; // engine loads lazily on first scan
  const totals = result?.totals && typeof result.totals === "object" ? Object.entries(result.totals) : [];

  if (!open) {
    return (
      <div data-purchase-ocr-panel className="mx-auto mb-3 flex w-full max-w-[1280px] justify-end">
        <button
          type="button"
          data-purchase-ocr-open
          aria-expanded={false}
          onClick={() => setOpen(true)}
          className="g-btn-primary inline-flex items-center gap-2"
        >
          <DocumentMagnifyingGlassIcon className="h-5 w-5" />
          Scan Invoice
          <ChevronDownIcon className="h-4 w-4" />
        </button>
      </div>
    );
  }

  return (
    <div data-purchase-ocr-panel className="mx-auto mb-3 w-full max-w-[1280px] rounded-2xl border border-teal-200 dark:border-teal-900 bg-teal-50/60 dark:bg-slate-900 p-3">
      <div className="flex items-center gap-2">
        <DocumentMagnifyingGlassIcon className="h-5 w-5 text-teal-700 dark:text-teal-300" />
        <h2 className="text-sm font-bold">Scan Supplier Invoice</h2>
        <span className="flex-1 text-xs text-gray-600 dark:text-slate-300">
          Add an invoice photo or PDF, review the rows, then import. Nothing is saved until you press Save on the purchase form.
        </span>
        <button
          type="button"
          data-purchase-ocr-close
          aria-expanded={true}
          onClick={() => (onClose ? onClose() : setOpen(false))}
          className="g-btn-secondary inline-flex items-center gap-1"
        >
          Hide
          <ChevronUpIcon className="h-4 w-4" />
        </button>
      </div>

      {status && status.models_present === false && (
        <p className="mt-2 text-xs font-semibold text-amber-700 dark:text-amber-300" role="alert">
          {status.models_source === "dev"
            ? "Invoice scanning files are not downloaded in this project folder yet (they are not in git). Run: npm run ocr:models — then restart Karobar."
            : "Invoice scanning is not available on this computer yet. Please install the full update to add the scanning files."}
        </p>
      )}
      {error && <p className="mt-2 text-xs font-semibold text-red-700 dark:text-red-300" role="alert">{error}</p>}

      {!result && (
        <>
          <div
            role="button" tabIndex={0}
            aria-label="Drop supplier invoice photo or PDF here, or click to choose"
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInputRef.current?.click(); } }}
            onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files); }}
            className={`mt-2 cursor-pointer rounded-xl border-2 border-dashed p-4 text-center text-sm ${
              dragOver ? "border-teal-600 bg-teal-100 dark:bg-teal-900/30" : "border-teal-300 dark:border-teal-800 bg-white/70 dark:bg-slate-800/60"
            }`}
          >
            Drag and drop the invoice photo or PDF here, click to choose a file, or paste it with Ctrl+V.
            <span className="block text-xs text-gray-500 dark:text-slate-400">For a multi-page invoice, add every page, then select Scan.</span>
          </div>
          <input
            ref={fileInputRef} type="file" accept="image/*,.pdf,application/pdf" multiple className="hidden"
            onChange={(e) => { addFiles(e.target.files); e.target.value = ""; }}
          />
          {!capture && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <button type="button" disabled={engineBlocked} onClick={startCapture}
                data-purchase-ocr-phone-capture className="g-btn-primary disabled:opacity-50">
                Scan with Phone
              </button>
              <span className="text-xs text-gray-600 dark:text-slate-300">
                Keep the phone and computer on the same Wi-Fi network. Scan the QR code and take a photo; the invoice will open here for review.
              </span>
              <button type="button" disabled={engineBlocked} onClick={showPhoneSetup}
                data-purchase-ocr-phone-setup className="g-btn-secondary disabled:opacity-50">
                Phone Setup (One Time)
              </button>
            </div>
          )}
          {phoneSetup && (
            <div data-purchase-ocr-setup-box className="mt-2 flex flex-wrap items-center gap-4 rounded-xl border border-teal-300 dark:border-teal-800 bg-white dark:bg-slate-800 p-3">
              {phoneSetup.qr_data_url && <img src={phoneSetup.qr_data_url} alt="Scan this setup QR code with the phone camera" className="h-44 w-44 rounded-lg bg-white p-1" />}
              <div className="min-w-[220px] flex-1">
                <p className="text-sm font-bold">Phone Setup — One Time Only</p>
                <p className="text-xs text-gray-600 dark:text-slate-300">
                  Scan this QR code with the shop phone and follow the steps on the phone. After this setup, the invoice QR code opens without a security warning.
                </p>
                <p className="mt-1 text-xs text-gray-600 dark:text-slate-300">
                  iPhone: if Safari says &ldquo;This Connection Is Not Private&rdquo;, tap <b>Show Details</b>, then <b>visit this website</b>, then <b>Visit Website</b>. This page is your shop computer.
                </p>
                <div className="mt-2">
                  <button type="button" onClick={() => setPhoneSetup(null)} className="g-btn-secondary">Done</button>
                </div>
              </div>
            </div>
          )}
          {capture && (
            <div data-purchase-ocr-capture-box className="mt-2 flex flex-wrap items-center gap-4 rounded-xl border border-teal-300 dark:border-teal-800 bg-white dark:bg-slate-800 p-3">
              {capture.qr_data_url && <img src={capture.qr_data_url} alt="Scan this QR code with the phone camera" className="h-44 w-44 rounded-lg bg-white p-1" />}
              <div className="min-w-[220px] flex-1">
                <p className="text-sm font-bold">Scan the QR Code with Your Phone</p>
                <p className="text-xs text-gray-600 dark:text-slate-300">Keep the phone and computer on the same Wi-Fi network. Confirm that the code below matches the code on the phone.</p>
                {capture.https === false ? (
                  <p className="mt-1 text-xs font-semibold text-amber-700 dark:text-amber-300">
                    The secure phone connection could not start on this computer, so this QR code uses the normal connection. Android phones will work; an iPhone may refuse it. Please restart Karobar and try again.
                  </p>
                ) : (
                  <p className="mt-1 text-xs text-gray-600 dark:text-slate-300">
                    iPhone: if Safari says &ldquo;This Connection Is Not Private&rdquo;, tap <b>Show Details</b>, then <b>visit this website</b>, then <b>Visit Website</b>. This page is your shop computer. Use <b>Phone Setup (One Time)</b> to remove this warning for next time.
                  </p>
                )}
                <p className="mt-1 text-2xl font-extrabold tracking-[0.3em]" data-purchase-ocr-capture-code>{capture.code}</p>
                <p className="mt-1 text-xs font-semibold" role="status">
                  {capture.status === "waiting" && "Waiting for phone…"}
                  {capture.status === "phone_connected" && "Phone connected. Confirm the code matches, then approve."}
                  {capture.status === "approved" && "Approved. Take the invoice photo on the phone."}
                  {capture.status === "receiving" && `Photo received (${capture.pages_received || 0} page${capture.pages_received === 1 ? "" : "s"}). Press Send on the phone when all pages are added.`}
                  {capture.status === "ocr" && (capture.progress?.pages > 1
                    ? `${capture.progress.stage} — page ${capture.progress.page} of ${capture.progress.pages}. Please wait…`
                    : "Reading invoice… please wait.")}
                </p>
                <div className="mt-2 flex gap-2">
                  {capture.status === "phone_connected" && (
                    <button type="button" onClick={approveCapture} className="g-btn-primary">Codes Match — Approve</button>
                  )}
                  <button type="button" onClick={cancelCapture} className="g-btn-secondary">Cancel</button>
                </div>
              </div>
            </div>
          )}
          {files.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {files.map((f, i) => (
                <span key={i} className="relative inline-flex items-center gap-1 rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 p-1 text-[11px]">
                  {f.previewUrl
                    ? <img src={f.previewUrl} alt={f.name} className="h-12 w-12 rounded object-cover" />
                    : <span className="flex h-12 w-12 items-center justify-center rounded bg-red-50 font-bold text-red-700">PDF</span>}
                  <span className="max-w-[110px] truncate">{f.name}</span>
                  <button type="button" aria-label={`Remove ${f.name}`} className="text-gray-500 hover:text-red-600"
                    onClick={() => setFiles((prev) => prev.filter((_, j) => j !== i))}>
                    <XMarkIcon className="h-4 w-4" />
                  </button>
                </span>
              ))}
              <button type="button" disabled={scanning || engineBlocked} onClick={scan}
                className="g-btn-primary disabled:opacity-50">
                {scanning ? (scanProgress || "Reading invoice…") : `Scan ${files.length} page${files.length > 1 ? "s" : ""}`}
              </button>
              <button type="button" disabled={scanning} onClick={() => { setFiles([]); setError(""); }} className="g-btn-secondary">
                Clear
              </button>
            </div>
          )}
        </>
      )}

      {result && (
        <div
          ref={reviewRef}
          data-purchase-ocr-review className="mt-2"
          onKeyDown={(e) => {
            // Enter inside the review must never submit the purchase invoice.
            if ((e.ctrlKey && e.key === "Enter") || (e.altKey && (e.key === "a" || e.key === "A"))) {
              e.preventDefault();
              if (canApply) apply();
              return;
            }
            if (e.key === "F2") { e.preventDefault(); jumpProblem(false); return; }
            if (e.key === "F4") { e.preventDefault(); jumpProblem(true); return; }
            const field = e.target.dataset?.ocrField;
            const rowIdx = Number(e.target.dataset?.ocrRowIdx);
            if (field && Number.isFinite(rowIdx) && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              // Same field, next/previous row (row fields only — never in
              // select or product-search inputs, which carry no ocrField).
              e.preventDefault();
              const target = rows[rowIdx + (e.key === "ArrowDown" ? 1 : -1)];
              const el = target && reviewRef.current?.querySelector(
                `[data-ocr-row="${target._key}"][data-ocr-field="${field}"]`);
              if (el) { el.focus(); el.select?.(); }
              return;
            }
            if (e.key === "Enter" && /INPUT|SELECT/.test(e.target.tagName)) {
              e.preventDefault();
              if (!field || !Number.isFinite(rowIdx)) return;
              const step = e.shiftKey ? -1 : 1;
              let nextRow = rowIdx;
              let nextField = ROW_FIELDS[ROW_FIELDS.indexOf(field) + step];
              if (!nextField) {
                nextRow = rowIdx + step;
                nextField = step > 0 ? ROW_FIELDS[0] : ROW_FIELDS[ROW_FIELDS.length - 1];
              }
              const target = rows[nextRow];
              const el = target && reviewRef.current?.querySelector(
                `[data-ocr-row="${target._key}"][data-ocr-field="${nextField}"]`);
              if (el) { el.focus(); el.select?.(); }
            }
          }}
        >
          {duplicate && (
            <div className={`mb-2 rounded-lg px-3 py-2 text-sm font-bold ${duplicateExact
              ? "bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200"
              : "bg-amber-100 dark:bg-amber-900/40 text-amber-900 dark:text-amber-200"}`} role="alert">
              ⚠ {duplicateExact
                ? "This invoice looks like an exact duplicate — it is already entered"
                : "This invoice may already be entered (possible duplicate)"}
              {duplicate.posted_number ? ` as ${duplicate.posted_number}` : ""}
              {duplicate.posted_date ? ` on ${String(duplicate.posted_date).slice(0, 10)}` : ""}
              {duplicate.total_amount != null ? `, total ${fmt(duplicate.total_amount)}` : ""}
              {duplicate.exact_total_match ? " (total matches exactly)" : ""}
              {duplicate.reason ? ` — ${duplicate.reason}` : ""}. Check before saving — do not enter it twice.
              {duplicateExact && (
                <label className="mt-1 flex items-center gap-2 text-sm font-semibold">
                  <input type="checkbox" checked={duplicateAck}
                    onChange={(e) => setDuplicateAck(e.target.checked)} />
                  This is not a duplicate — enter it anyway
                </label>
              )}
            </div>
          )}
          {(result.template?.remembered || Number(result.learning?.corrections_applied) > 0) && (
            <div className="mb-2 flex flex-wrap gap-1">
              {result.template?.remembered && (
                <span className={`${badgeCls} bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200`}>
                  Supplier layout remembered{result.template.times_confirmed != null
                    ? ` (confirmed ${result.template.times_confirmed}x)` : ""}
                </span>
              )}
              {Number(result.learning?.corrections_applied) > 0 && (
                <span className={`${badgeCls} bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-200`}
                  title={(result.learning.correction_hints || []).join("; ")}>
                  {result.learning.corrections_applied} learned correction(s) applied
                </span>
              )}
            </div>
          )}
          {poCandidates.length > 0 && (
            <div data-purchase-ocr-po className="mb-2 rounded-lg border border-teal-300 dark:border-teal-800 bg-teal-50 dark:bg-teal-900/20 px-3 py-2">
              <p className="text-sm font-bold">
                {result.po_ambiguous
                  ? "More than one Purchase Order matches — pick the right one"
                  : "Purchase Order found for this invoice"}
              </p>
              <p className="text-xs text-gray-600 dark:text-slate-300">
                Invoice quantity, rate, batch and expiry are used as printed. Extra products stay as invoice rows;
                PO products missing from the invoice are not added — they stay short on the PO.
              </p>
              <div className="mt-1 space-y-1">
                {poCandidates.map((c) => (
                  <label key={c.purchase_order_id}
                    className="flex cursor-pointer items-start gap-2 rounded border border-teal-200 dark:border-teal-800 bg-white dark:bg-slate-800 px-2 py-1 text-xs">
                    <input type="radio" name="ocr-po" className="mt-0.5"
                      checked={String(selectedPoId) === String(c.purchase_order_id)}
                      onChange={() => {
                        setSelectedPoId(c.purchase_order_id);
                        if (c.supplier_differs && c.supplier_id) {
                          setSupplier({ id: c.supplier_id, name: c.supplier_name || "" });
                          setSupplierQuery(c.supplier_name || "");
                        }
                      }} />
                    <span>
                      <b>{c.number}</b> · {Math.round(Number(c.confidence || 0) * 100)}% match ·
                      {" "}{c.matched_rows}/{c.invoice_rows} invoice rows on PO
                      {c.date ? ` · PO date ${c.date}` : ""}
                      {c.supplier_name ? ` · ${c.supplier_name}` : ""}
                      {c.remaining_value != null ? ` · still to receive ${fmt(c.remaining_value)}` : ""}
                      {c.extra?.length > 0 && <> · <b className="text-amber-700 dark:text-amber-300">{c.extra.length} extra product(s) not on PO</b></>}
                      {c.not_on_invoice?.length > 0 && <> · <b className="text-amber-700 dark:text-amber-300">{c.not_on_invoice.length} PO product(s) missing — short on PO</b></>}
                      {(c.differences || []).length > 0 && (
                        <span className="mt-0.5 block max-h-24 overflow-auto text-[11px] text-gray-600 dark:text-slate-300">
                          {c.differences.map((d, i) => <span key={i} className="block">• {d}</span>)}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="mb-2 flex flex-wrap items-center gap-1" aria-label="Scan summary">
            {[
              `${rows.length} rows`,
              `Matched ${statusCounts.auto}`,
              `Remembered ${statusCounts.alias}`,
              `Check ${statusCounts.review}`,
              `No match ${statusCounts.none}`,
              ...(statusCounts.po ? [`PO match ${statusCounts.po}`] : []),
              `Flags ${flagsCount}`,
              `Sale checks ${saleChecksCount}`,
            ].map((chip) => (
              <span key={chip} className={`${badgeCls} bg-gray-100 text-gray-800 dark:bg-slate-700 dark:text-slate-100`}>{chip}</span>
            ))}
            <span className={`${badgeCls} ${totalDiff == null
              ? "bg-gray-100 text-gray-800 dark:bg-slate-700 dark:text-slate-100"
              : Math.abs(totalDiff) <= 1
                ? "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200"
                : "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"}`}>
              {totalDiff == null
                ? `Total check: rows ${fmt(liveRowsTotal)} (no invoice total)`
                : `Total check: rows ${fmt(liveRowsTotal)} vs invoice ${fmt(invoiceTotal)} (diff ${fmt(totalDiff)})`}
            </span>
          </div>
          <p className="mb-2 text-[11px] text-gray-600 dark:text-slate-300">
            Keyboard: Enter = next field · Shift+Enter = previous · ↑/↓ = same field, row above/below ·
            F2 = first problem row · F4 = next problem · Ctrl+Enter or Alt+A = Apply · Esc = discard
          </p>
          {(result.warnings || []).length > 0 && (
            <ul className="mb-2 list-disc rounded-lg bg-amber-50 dark:bg-amber-900/20 px-6 py-2 text-xs text-amber-800 dark:text-amber-200">
              {result.warnings.map((w, i) => <li key={i}>{String(w)}</li>)}
            </ul>
          )}

          <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-8">
            <label className="relative col-span-2 text-[11px] font-semibold">
              Supplier{result.supplier?.confidence != null ? ` (scan${confText(result.supplier.confidence)})` : ""}
              <input ref={supplierInputRef} className={inputCls} value={supplierQuery} placeholder="Search supplier…"
                onChange={(e) => { setSupplier(null); searchSuppliers(e.target.value); }} />
              {supplierHits.length > 0 && (
                <span className="absolute left-0 right-0 top-full z-20 block max-h-44 overflow-auto rounded border border-gray-300 bg-white shadow dark:border-slate-600 dark:bg-slate-800">
                  {supplierHits.map((s) => (
                    <button key={s.id} type="button" className="block w-full px-2 py-1 text-left text-xs hover:bg-teal-50 dark:hover:bg-slate-700"
                      onClick={() => { setSupplier({ id: s.id, name: s.name }); setSupplierQuery(s.name); setSupplierHits([]); }}>
                      {s.name}
                    </button>
                  ))}
                </span>
              )}
              {!supplier?.id && <span className="font-normal text-red-600">Pick the supplier to continue.</span>}
            </label>
            {[["number", "Invoice no."], ["date", "Date"], ["total", "Invoice total"],
              ["gst", "GST"], ["further", "Further"], ["add_gst", "Add GST"], ["advance_tax", "Advance tax"]].map(([f, label]) => (
              <label key={f} className="text-[11px] font-semibold">
                {label}
                <input className={inputCls} value={invoice[f] ?? ""}
                  onFocus={["total", "gst", "further", "add_gst", "advance_tax"].includes(f) ? (e) => e.target.select() : undefined}
                  inputMode={["total", "gst", "further", "add_gst", "advance_tax"].includes(f) ? "decimal" : undefined}
                  onChange={(e) => setInvoice((s) => ({ ...s, [f]: e.target.value }))} />
              </label>
            ))}
          </div>

          <div className="mt-2 overflow-x-hidden rounded-lg border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900">
            <table className="w-full table-fixed text-[11px]">
              <colgroup>
                <col style={{ width: "2.5%" }} /><col style={{ width: "20%" }} /><col style={{ width: "6%" }} />
                <col style={{ width: "5%" }} /><col style={{ width: "5.5%" }} /><col style={{ width: "3.5%" }} />
                <col style={{ width: "3.5%" }} /><col style={{ width: "7%" }} /><col style={{ width: "7.5%" }} />
                <col style={{ width: "7%" }} /><col style={{ width: "4%" }} /><col style={{ width: "5%" }} /><col style={{ width: "5%" }} />
                <col style={{ width: "5%" }} /><col style={{ width: "5%" }} /><col style={{ width: "5%" }} />
                <col style={{ width: "5.5%" }} />
              </colgroup>
              <thead>
                <tr className="bg-gray-50 dark:bg-slate-800 text-left">
                  {["#", "Invoice name → your product", "Match", "MRP", "TP", "Qty", "Bonus", "Batch",
                    "Expiry", "Amount", "Disc%", "Disc Amt", "GST", "Further", "Add GST", "Adv", "Net"].map((h) => (
                    <th key={h} className="px-1 py-1 font-semibold">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, idx) => {
                  const candidates = (row.candidates || []).map((c) => ({ ...c, id: c.id ?? c.product_id, name: c.name ?? c.product_name }));
                  const pickedCandidate = candidates.find((c) => String(c.id) === String(row.product_id));
                  const search = rowSearch[row._key] || { q: "", hits: [] };
                  const cell = (field, mode = "decimal") => (
                    <input className={inputCls} value={row[field] ?? ""} inputMode={mode}
                      data-ocr-row={row._key} data-ocr-row-idx={idx} data-ocr-field={field}
                      aria-label={`${field} row ${idx + 1}`}
                      onFocus={mode === "decimal" ? (e) => e.target.select() : undefined}
                      onChange={(e) => setRow(row._key, { [field]: e.target.value })} />
                  );
                  const mathDiff = rowMathDiff(row, invoice.adv_in_net);
                  return (
                    <tr key={row._key} className={`border-t border-gray-100 dark:border-slate-800 align-top ${row.product_id ? "" : "bg-red-50/70 dark:bg-red-900/10"}`}>
                      <td className="px-1 py-1">{idx + 1}</td>
                      <td className="px-1 py-1">
                        <input className={inputCls} value={row.invoice_name ?? ""} aria-label={`Invoice name row ${idx + 1}`}
                          onChange={(e) => setRow(row._key, { invoice_name: e.target.value })} />
                        {candidates.length > 0 ? (
                          <select className={`${inputCls} mt-1`} value={row.product_id ?? ""} aria-label={`Product row ${idx + 1}`}
                            onChange={(e) => {
                              const c = candidates.find((x) => String(x.id) === e.target.value);
                              if (c) pickProduct(row, c.id, c.name); else setRow(row._key, { product_id: null, product_name: "" });
                            }}>
                            <option value="">— pick product —</option>
                            {row.product_id && !pickedCandidate && (
                              <option value={row.product_id}>{row.product_name || `Product #${row.product_id}`}</option>
                            )}
                            {candidates.map((c) => (
                              <option key={c.id} value={c.id}>
                                {c.name}{c.score != null ? ` (${Math.round(Number(c.score) <= 1 ? Number(c.score) * 100 : Number(c.score))}%)` : ""}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <div className={`mt-1 ${badgeCls} ${row.product_id ? "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200" : "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200"}`}>
                            {row.product_id ? row.product_name : "No product picked"}
                          </div>
                        )}
                        <span className="relative block">
                          <input className={`${inputCls} mt-1`} value={search.q} placeholder="Search product to change…"
                            data-ocr-search={row._key} data-ocr-row-idx={idx}
                            aria-label={`Search product row ${idx + 1}`}
                            onChange={(e) => searchProducts(row, e.target.value)} />
                          {search.hits.length > 0 && (
                            <span className="absolute left-0 right-0 top-full z-20 block max-h-44 overflow-auto rounded border border-gray-300 bg-white shadow dark:border-slate-600 dark:bg-slate-800">
                              {search.hits.map((p) => (
                                <button key={p.id} type="button" className="block w-full px-2 py-1 text-left text-xs hover:bg-teal-50 dark:hover:bg-slate-700"
                                  onClick={() => pickProduct(row, p.id, p.name)}>
                                  {p.name}
                                </button>
                              ))}
                            </span>
                          )}
                        </span>
                        {pickedCandidate?.blockers?.length > 0 && (
                          <span className="mt-1 block text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                            ⚠ {pickedCandidate.blockers.join("; ")}
                          </span>
                        )}
                        {(row.pickedChanged || row.preselected) && row.product_id && (
                          <label className="mt-1 flex items-center gap-1 text-[10px]">
                            <input type="checkbox" checked={row.remember}
                              onChange={(e) => setRow(row._key, { remember: e.target.checked })} />
                            Remember for this supplier
                          </label>
                        )}
                        <span className="mt-1 flex flex-wrap gap-1">
                          {row.sale_price_flag && (
                            <span className={`${badgeCls} bg-amber-200 text-amber-900 dark:bg-amber-800 dark:text-amber-100`}
                              title="Sale price is NOT changed automatically — check it yourself">
                              {saleFlagText(row)}
                            </span>
                          )}
                          {row.purchase_price_changed && (
                            <span className={`${badgeCls} bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200`}>
                              {purchaseFlagText(row)}
                            </span>
                          )}
                          {mathDiff != null && (
                            <span className={`${badgeCls} bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200`}
                              title="Qty × TP less discount, plus GST/Further/Add GST, does not equal Net">
                              row math diff {fmt(mathDiff)}
                            </span>
                          )}
                          {(row.flags || []).map((f, i) => (
                            <span key={i} className={`${badgeCls} bg-gray-100 text-gray-700 dark:bg-slate-700 dark:text-slate-200`}>{String(f)}</span>
                          ))}
                        </span>
                      </td>
                      <td className="px-1 py-1">
                        <span className={`${badgeCls} ${STATUS_BADGE[row.status] || STATUS_BADGE.review}`}>
                          {STATUS_LABEL[row.status] || row.status || "Check"}{confText(row.confidence)}
                        </span>
                      </td>
                      <td className="px-1 py-1">{cell("mrp")}</td>
                      <td className="px-1 py-1">{cell("tp")}</td>
                      <td className="px-1 py-1">{cell("qty")}</td>
                      <td className="px-1 py-1">{cell("bonus")}</td>
                      <td className="px-1 py-1">{cell("batch", "text")}</td>
                      <td className="px-1 py-1">{cell("expiry", "text")}</td>
                      <td className="px-1 py-1">{cell("amount")}</td>
                      <td className="px-1 py-1">{cell("disc_pct")}</td>
                      <td className="px-1 py-1">{cell("disc_amt")}</td>
                      <td className="px-1 py-1">{cell("gst")}</td>
                      <td className="px-1 py-1">{cell("further")}</td>
                      <td className="px-1 py-1">{cell("add_gst")}</td>
                      <td className="px-1 py-1">{cell("adv")}</td>
                      <td className="px-1 py-1">{cell("net")}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {rows.length === 0 && <p className="p-3 text-sm">No rows could be read from this photo. Try a clearer, straight photo.</p>}
          </div>

          <div className="mt-2 flex flex-wrap items-center gap-2">
            {poCandidates.length > 0 ? (
              <>
                <button ref={applyRef} type="button" disabled={!canApply || !selectedPo}
                  onClick={() => apply("po")} className="g-btn-primary disabled:opacity-50">
                  {applying ? "Filling form…" : selectedPo
                    ? `Receive against ${selectedPo.number}` : "Pick a Purchase Order first"}
                </button>
                <button type="button" disabled={!canApply} onClick={() => apply("none")}
                  className="g-btn-secondary disabled:opacity-50">
                  Import without PO
                </button>
              </>
            ) : (
              <button ref={applyRef} type="button" disabled={!canApply} onClick={() => apply()} className="g-btn-primary disabled:opacity-50">
                {applying ? "Filling form…" : applyLabel}
              </button>
            )}
            <button type="button" disabled={applying} onClick={discard} className="g-btn-secondary">
              Cancel (Esc) — discard scan
            </button>
            {duplicateExact && !duplicateAck && (
              <span className="text-xs font-semibold text-red-700 dark:text-red-300">
                Exact duplicate — tick “This is not a duplicate — enter it anyway” above to apply.
              </span>
            )}
            {missingProduct.length > 0 && (
              <span className="text-xs font-semibold text-red-700 dark:text-red-300">
                {missingProduct.length} row(s) still need a product picked before applying.
              </span>
            )}
            <span className="text-xs text-gray-500 dark:text-slate-400">
              {totals.length > 0 && <>Scan totals: {totals.filter(([, v]) => v == null || typeof v !== "object").map(([k, v]) => `${k} ${v}`).join(" · ")} · </>}
              {result.seconds != null && <>Read in {result.seconds}s · </>}
              Importing only fills the purchase form — you review and press Save there.
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
