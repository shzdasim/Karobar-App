import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconDownload,
  IconEye,
  IconFileText,
  IconPrinter,
  IconQrcode,
  IconRefresh,
  IconTrash,
  IconUpload,
  IconX,
  IconZoomIn,
  IconZoomOut,
} from "@tabler/icons-react";
import {
  DOCUMENT_ACCEPT,
  documentSlotLabel,
  formatBytes,
  validateDocumentFile,
} from "./licenceStatus.js";

// Two optional document slots per distribution customer: primary
// licence/registration copy + NTN certificate. Never compulsory, never
// blocks saving or billing. Existing customer: uploads go straight to
// POST /api/customers/:id/documents (multipart slot licence|ntn_certificate).
// New customer (no id yet): files are staged via onPendingChange and the
// Create page uploads them right after the customer is created.
// "Scan with Phone" (existing customer only — a new customer has no id
// to target yet) is a shortcut into the Phone Upload hub
// (Malik-approved design 2026-12-27): it pre-fills this customer +
// section on the connected phone; the upload waits in Upload Inbox
// and approval stores it in this slot with the same validation as a
// direct upload. The old one-time QR is superseded.

const SLOTS = ["licence", "ntn_certificate"];

const docName = (d) => d?.original_name || d?.filename || d?.file_name || d?.name || "Document";
const docMime = (d) => String(d?.mime_type || d?.content_type || d?.mime || "").toLowerCase();
const docSize = (d) => d?.size_bytes ?? d?.size ?? d?.file_size ?? d?.bytes;
const docDate = (d) => String(d?.created_at || d?.uploaded_at || "").slice(0, 10);
const docBy = (d) => d?.uploaded_by_name || d?.uploaded_by || d?.created_by_name || "";
const isImageDoc = (d) => docMime(d).startsWith("image/") || /\.(jpe?g|png)$/i.test(docName(d));
const isPdfDoc = (d) => docMime(d) === "application/pdf" || /\.pdf$/i.test(docName(d));

export default function CustomerDocuments({
  customerId,
  customer,
  doctorLabel,
  pending = {},
  onPendingChange,
}) {
  const [documents, setDocuments] = useState([]);
  const [loading, setLoading] = useState(false);
  const [busySlot, setBusySlot] = useState("");
  const [dragSlot, setDragSlot] = useState("");
  const [viewing, setViewing] = useState(null); // {slot, title, url, isPdf, meta}
  const [zoomed, setZoomed] = useState(false);
  const [thumbs, setThumbs] = useState({}); // docId -> object URL (images)
  const [scan, setScan] = useState(null); // {slot} hub shortcut modal
  const fileInputs = useRef({});
  const objectUrls = useRef([]);

  const trackUrl = (url) => {
    objectUrls.current.push(url);
    return url;
  };
  useEffect(
    () => () => {
      objectUrls.current.forEach((u) => URL.revokeObjectURL(u));
      objectUrls.current = [];
    },
    []
  );

  const loadDocuments = useCallback(async () => {
    if (!customerId) return;
    setLoading(true);
    try {
      const { data } = await axios.get(`/api/customers/${customerId}/documents`);
      const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
      setDocuments(list);
    } catch {
      // Documents are optional; a load failure must not break the form.
      setDocuments([]);
    } finally {
      setLoading(false);
    }
  }, [customerId]);

  useEffect(() => {
    loadDocuments();
  }, [loadDocuments]);

  const stagedThumbs = useMemo(() => {
    const out = {};
    for (const [slot, file] of Object.entries(pending || {})) {
      if (file && /\.(jpe?g|png)$/i.test(file.name || "")) {
        out[slot] = trackUrl(URL.createObjectURL(file));
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending]);

  const docForSlot = (slot) =>
    documents.find((d) => String(d.slot || "") === slot) || null;

  const fetchDocBlob = async (doc) => {
    const res = await axios.get(
      `/api/customers/${customerId}/documents/${doc.id}/download`,
      { responseType: "blob" }
    );
    return res.data;
  };

  // Image thumbnails for uploaded photos (lazy, one per slot).
  useEffect(() => {
    let cancelled = false;
    documents.forEach(async (doc) => {
      if (!doc?.id || !isImageDoc(doc) || thumbs[doc.id]) return;
      try {
        const blob = await fetchDocBlob(doc);
        if (cancelled) return;
        const url = trackUrl(URL.createObjectURL(blob));
        setThumbs((prev) => ({ ...prev, [doc.id]: url }));
      } catch {
        /* thumbnail is a nicety only */
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [documents, customerId]);

  const acceptFile = async (slot, file) => {
    const error = validateDocumentFile(file);
    if (error) {
      toast.error(error);
      return;
    }
    if (!customerId) {
      onPendingChange?.({ ...pending, [slot]: file });
      toast.success("Document will be saved with this customer.");
      return;
    }
    setBusySlot(slot);
    try {
      const body = new FormData();
      body.append("file", file);
      body.append("slot", slot);
      await axios.post(`/api/customers/${customerId}/documents`, body, {
        headers: { "Content-Type": "multipart/form-data" },
      });
      toast.success(`${documentSlotLabel(slot, customer, { doctorLabel })} uploaded.`);
      await loadDocuments();
    } catch (err) {
      toast.error(
        err?.response?.data?.message ||
          "Document could not be uploaded. The customer details are not affected."
      );
    } finally {
      setBusySlot("");
    }
  };

  const removeDocument = async (slot, doc) => {
    const label = documentSlotLabel(slot, customer, { doctorLabel });
    if (!window.confirm(`Remove the ${label}? This deletes the uploaded copy.`)) return;
    if (!customerId || !doc) {
      const next = { ...pending };
      delete next[slot];
      onPendingChange?.(next);
      return;
    }
    setBusySlot(slot);
    try {
      await axios.delete(`/api/customers/${customerId}/documents/${doc.id}`);
      toast.success(`${label} removed.`);
      await loadDocuments();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Document could not be removed.");
    } finally {
      setBusySlot("");
    }
  };

  // ---- Scan with Phone (Phone Upload hub shortcut) ----
  const startScan = async (slot) => {
    const section = slot === "licence" ? "drug_licence" : "ntn_certificate";
    try {
      const { data } = await axios.post("/api/phone-upload/intent", {
        section, customer_id: customerId,
      });
      setScan({ slot, section, phonesConnected: data.phones_connected || 0 });
    } catch (err) {
      toast.error(
        err?.response?.data?.message || "Could not open Phone Upload."
      );
    }
  };
  const cancelScan = () => setScan(null);

  const downloadDocument = async (slot, doc) => {
    try {
      const blob = doc ? await fetchDocBlob(doc) : pending[slot];
      if (!blob) return;
      const url = trackUrl(URL.createObjectURL(blob));
      const a = document.createElement("a");
      a.href = url;
      a.download = doc ? docName(doc) : pending[slot]?.name || "document";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      toast.error("Document could not be downloaded.");
    }
  };

  const viewDocument = async (slot, doc) => {
    const title = documentSlotLabel(slot, customer, { doctorLabel });
    try {
      const blob = doc ? await fetchDocBlob(doc) : pending[slot];
      if (!blob) return;
      const url = trackUrl(URL.createObjectURL(blob));
      setZoomed(false);
      setViewing({
        slot,
        doc,
        title,
        url,
        isPdf: doc ? isPdfDoc(doc) : /\.pdf$/i.test(pending[slot]?.name || ""),
        meta: doc
          ? [docName(doc), formatBytes(docSize(doc)), docDate(doc) && `Uploaded ${docDate(doc)}`, docBy(doc) && `by ${docBy(doc)}`]
              .filter(Boolean)
              .join(" · ")
          : pending[slot]?.name || "",
      });
    } catch {
      toast.error("Document could not be opened.");
    }
  };

  useEffect(() => {
    if (!scan) return;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        cancelScan();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scan]);

  useEffect(() => {
    if (!viewing) return;
    const onKey = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setViewing(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [viewing]);

  const printViewing = () => {
    if (!viewing?.url) return;
    const win = window.open(viewing.url, "_blank", "noopener,noreferrer");
    if (win) {
      win.addEventListener?.("load", () => {
        try {
          win.print();
        } catch {
          /* user can print from the opened tab */
        }
      });
    }
  };

  const btn =
    "inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[5px] text-[11px] font-semibold border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer disabled:opacity-50";
  const btnPrimary =
    "inline-flex items-center gap-1 px-2.5 py-1.5 rounded-[5px] text-[11px] font-bold bg-[#0E7490] hover:bg-[#155E75] text-white cursor-pointer disabled:opacity-50";

  const renderSlot = (slot) => {
    const doc = customerId ? docForSlot(slot) : null;
    const staged = !customerId ? pending[slot] : null;
    const label = documentSlotLabel(slot, customer, { doctorLabel });
    const busy = busySlot === slot;
    const stagedThumb = stagedThumbs[slot] || null;
    const thumb = doc && thumbs[doc.id] ? thumbs[doc.id] : stagedThumb;

    return (
      <div
        key={slot}
        data-distribution-document-slot={slot}
        onDragOver={(e) => {
          e.preventDefault();
          setDragSlot(slot);
        }}
        onDragLeave={() => setDragSlot("")}
        onDrop={(e) => {
          e.preventDefault();
          setDragSlot("");
          const file = e.dataTransfer?.files?.[0];
          if (file) acceptFile(slot, file);
        }}
        className={`rounded-[5px] border p-3 space-y-2 ${
          dragSlot === slot
            ? "border-[#0E7490] bg-cyan-50/70 dark:bg-cyan-950/30 border-dashed"
            : "border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/50"
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-bold text-slate-800 dark:text-slate-100">{label}</span>
          {(doc || staged) && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
              {staged ? "Ready to save" : "Uploaded"}
            </span>
          )}
        </div>

        <input
          ref={(el) => (fileInputs.current[slot] = el)}
          type="file"
          accept={DOCUMENT_ACCEPT}
          className="hidden"
          aria-label={`Upload ${label}`}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) acceptFile(slot, file);
          }}
        />

        {doc || staged ? (
          <>
            <div className="h-24 rounded-[5px] border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 flex items-center justify-center overflow-hidden">
              {thumb ? (
                <img src={thumb} alt={`${label} preview`} className="max-h-full max-w-full object-contain" />
              ) : (
                <IconFileText className="w-10 h-10 text-slate-400" aria-hidden="true" />
              )}
            </div>
            <div className="text-[11px] text-slate-600 dark:text-slate-300 break-all">
              <span className="font-semibold">{doc ? docName(doc) : staged.name}</span>
              <span className="text-slate-400">
                {" · "}
                {formatBytes(doc ? docSize(doc) : staged.size)}
                {doc && docDate(doc) ? ` · Uploaded ${docDate(doc)}` : ""}
                {doc && docBy(doc) ? ` by ${docBy(doc)}` : ""}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button type="button" className={btnPrimary} disabled={busy} onClick={() => viewDocument(slot, doc)}>
                <IconEye className="w-3.5 h-3.5" /> View
              </button>
              <button type="button" className={btn} disabled={busy} onClick={() => downloadDocument(slot, doc)}>
                <IconDownload className="w-3.5 h-3.5" /> Download
              </button>
              <button
                type="button"
                className={btn}
                disabled={busy}
                onClick={() => fileInputs.current[slot]?.click()}
              >
                <IconRefresh className="w-3.5 h-3.5" /> Replace
              </button>
              {customerId && (
                <button
                  type="button"
                  className={btn}
                  disabled={busy}
                  data-distribution-document-scan={slot}
                  onClick={() => startScan(slot)}
                >
                  <IconQrcode className="w-3.5 h-3.5" /> Scan with Phone
                </button>
              )}
              <button
                type="button"
                className={btn}
                disabled={busy}
                onClick={() => removeDocument(slot, doc)}
              >
                <IconTrash className="w-3.5 h-3.5" /> Remove
              </button>
            </div>
          </>
        ) : (
          <div className="text-center py-3 space-y-2">
            <IconUpload className="w-6 h-6 mx-auto text-[#0E7490]" aria-hidden="true" />
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
              Drag photo / PDF here
            </p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              or browse from computer. Photo (JPG/PNG) or PDF · maximum 10 MB
            </p>
            <div className="flex flex-wrap justify-center gap-1.5">
              <button
                type="button"
                className={btnPrimary}
                disabled={busy || loading}
                onClick={() => fileInputs.current[slot]?.click()}
              >
                {busy ? "Uploading…" : "Browse File"}
              </button>
              {customerId && (
                <button
                  type="button"
                  className={btn}
                  disabled={busy || loading}
                  data-distribution-document-scan={slot}
                  onClick={() => startScan(slot)}
                >
                  <IconQrcode className="w-3.5 h-3.5" /> Scan with Phone
                </button>
              )}
            </div>
            {!customerId && (
              <p className="text-[11px] text-slate-400">
                Save the customer first to scan with phone.
              </p>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-2">
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {SLOTS.map(renderSlot)}
      </div>
      {loading && <p className="text-[11px] text-slate-400">Loading documents…</p>}

      {scan && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Scan ${documentSlotLabel(scan.slot, customer, { doctorLabel })} with phone`}
            data-distribution-document-scan-box={scan.slot}
            className="bg-white dark:bg-slate-800 rounded-[5px] shadow-2xl max-w-lg w-full p-4 space-y-3"
          >
            <div className="flex items-start justify-between gap-3">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                Scan {documentSlotLabel(scan.slot, customer, { doctorLabel })} with Phone
                {customer?.name ? ` — ${customer.name}` : ""}
              </h3>
              <button
                type="button"
                autoFocus
                onClick={cancelScan}
                aria-label="Close phone scan"
                className="p-1.5 rounded-[5px] border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
              >
                <IconX className="w-4 h-4" />
              </button>
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-300">
              {scan.phonesConnected > 0
                ? "On the connected phone, this customer and document are already picked. Take the photo there and press Send."
                : "No phone is connected yet. Open Phone Upload, connect the phone once with the QR code, and this customer and document will be picked on the phone."}
              {" "}The photo waits in <b>Upload Inbox</b>; approve it there and it
              saves in this slot. The phone stays connected while this computer is on.
            </p>
            <div className="flex gap-1.5 flex-wrap">
              <button
                type="button"
                className={btnPrimary}
                onClick={() => window.location.assign(
                  `/phone-upload?section=${scan.section}&customer_id=${customerId}`)}
              >
                Open Phone Upload
              </button>
              <button
                type="button"
                className={btn}
                onClick={() => window.location.assign("/phone-upload/inbox")}
              >
                Open Upload Inbox
              </button>
              <button type="button" className={btn} onClick={cancelScan}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {viewing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-label={viewing.title}
            className="bg-white dark:bg-slate-800 rounded-[5px] shadow-2xl max-w-3xl w-full max-h-[90vh] flex flex-col"
          >
            <div className="flex items-start justify-between gap-3 p-4 border-b border-slate-200 dark:border-slate-700">
              <div className="min-w-0">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white truncate">
                  {viewing.title}
                  {customer?.name ? ` — ${customer.name}` : ""}
                </h3>
                {viewing.meta && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">{viewing.meta}</p>
                )}
              </div>
              <button
                type="button"
                autoFocus
                onClick={() => setViewing(null)}
                aria-label="Close document view"
                className="p-1.5 rounded-[5px] border border-slate-300 dark:border-slate-600 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer"
              >
                <IconX className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto bg-slate-100 dark:bg-slate-900 p-4 flex items-start justify-center">
              {viewing.isPdf ? (
                <iframe
                  title={viewing.title}
                  src={viewing.url}
                  className="w-full h-[60vh] bg-white rounded-[5px] border border-slate-200 dark:border-slate-700"
                />
              ) : (
                <img
                  src={viewing.url}
                  alt={viewing.title}
                  className={zoomed ? "max-w-none w-[150%]" : "max-w-full max-h-[60vh] object-contain"}
                />
              )}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 p-3 border-t border-slate-200 dark:border-slate-700">
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                <kbd className="px-1 py-0.5 rounded border border-slate-300 dark:border-slate-600 font-mono text-[10px]">Esc</kbd>{" "}
                close
              </span>
              <div className="flex gap-1.5">
                {!viewing.isPdf && (
                  <button type="button" className={btn} onClick={() => setZoomed((z) => !z)}>
                    {zoomed ? <IconZoomOut className="w-3.5 h-3.5" /> : <IconZoomIn className="w-3.5 h-3.5" />}
                    Zoom
                  </button>
                )}
                <button type="button" className={btn} onClick={printViewing}>
                  <IconPrinter className="w-3.5 h-3.5" /> Print
                </button>
                <button
                  type="button"
                  className={btnPrimary}
                  onClick={() => downloadDocument(viewing.slot, viewing.doc)}
                >
                  <IconDownload className="w-3.5 h-3.5" /> Download
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
