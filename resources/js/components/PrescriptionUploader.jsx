// PrescriptionUploader — compact FilePond dropzone + attachment list for
// sale invoices (retail + wholesale), on the create page and the show page.
//
// Workflow (Malik, 2026-12-13): customer sends the prescription on
// WhatsApp; staff opens the chat in the app, grabs the image/PDF and drops
// it here — it uploads straight onto the invoice. OS file drag + browse
// work too. WhatsApp media drags carry the custom data type below (set in
// WhatsAppMedia.jsx); on drop we fetch the media blob with the authed
// axios client and upload it as a File, tagged source=whatsapp.
//
// Create page (no invoice id yet): uploads are STAGED server-side and the
// staged ids are reported via onStagedChange; the form sends them as
// prescription_upload_ids and the create transaction attaches them.
// Abandoned staged uploads are swept server-side after 24h.
// Show/edit page (invoiceId set): uploads attach directly; the existing
// list loads from the API with signed thumbnail URLs.
import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { FilePond, registerPlugin } from "react-filepond";
import FilePondPluginImagePreview from "filepond-plugin-image-preview";
import FilePondPluginFileValidateType from "filepond-plugin-file-validate-type";
import FilePondPluginFileValidateSize from "filepond-plugin-file-validate-size";
import "filepond/dist/filepond.min.css";
import "filepond-plugin-image-preview/dist/filepond-plugin-image-preview.css";
import { IconFile as DocumentIcon, IconTrash as TrashIcon, IconEye as EyeIcon, IconDownload as ArrowDownTrayIcon, IconX as XMarkIcon, IconPlus as PlusIcon, IconChevronDown as ChevronDownIcon, IconPaperclip as PaperClipIcon } from "@tabler/icons-react";
import PdfViewerModal from "./PdfViewerModal.jsx";

registerPlugin(FilePondPluginImagePreview, FilePondPluginFileValidateType, FilePondPluginFileValidateSize);

export const WHATSAPP_MEDIA_DRAG_TYPE = "application/x-karobar-whatsapp-media";

function formatBytes(n) {
  const size = Number(n || 0);
  if (!size) return "";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatWhen(v) {
  if (!v) return "";
  const d = new Date(String(v).replace(" ", "T") + (String(v).includes("T") ? "" : "Z"));
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
}

// Auto-naming (Malik): "Malik Asim's prescription", "... prescription 2".
// Computed from the live patient/customer props, so typing or changing the
// patient name after upload renames instantly. Mirrors the server helper.
export function prescriptionDisplayName(patientName, customerName, index = 1) {
  const who = String(patientName || "").trim() || String(customerName || "").trim();
  const suffix = Number(index) > 1 ? ` ${Number(index)}` : "";
  if (!who) return `Prescription${suffix}`;
  return `${/s$/i.test(who) ? `${who}'` : `${who}'s`} prescription${suffix}`;
}
export function prescriptionDownloadName(item, displayName) {
  const m = String(item?.original_name || "").match(/\.[a-z0-9]+$/i);
  const ext = m ? m[0].toLowerCase()
    : ({ "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/gif": ".gif", "application/pdf": ".pdf" }[item?.mime_type] || "");
  return `${displayName}${ext}`;
}

export default function PrescriptionUploader({ invoiceId = null, canEdit = true, onStagedChange, compact = false, inline = false, patientName = "", customerName = "" }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(Boolean(invoiceId));
  const [dragging, setDragging] = useState(false);
  const [pageDrag, setPageDrag] = useState(false);
  const pageDragTimer = useRef(null);
  const [viewing, setViewing] = useState(null);
  const [open, setOpen] = useState(false);
  const [popPos, setPopPos] = useState(null);
  const [uploading, setUploading] = useState(0);
  const rootRef = useRef(null);
  const pondRef = useRef(null);
  const staged = !invoiceId;
  const nameOf = (item) => prescriptionDisplayName(patientName, customerName, items.findIndex((i) => i.id === item.id) + 1 || 1);

  useEffect(() => {
    if (!invoiceId) return undefined;
    let cancelled = false;
    setLoading(true);
    axios.get(`/api/sale-invoices/${invoiceId}/prescriptions`, { cache: false })
      .then((r) => { if (!cancelled) setItems(r.data?.prescriptions || []); })
      .catch(() => { if (!cancelled) setItems([]); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [invoiceId]);

  useEffect(() => {
    if (staged && typeof onStagedChange === "function") {
      onStagedChange(items.map((i) => i.id));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, staged]);

  const uploadFile = useCallback(async (file, { source = "upload", whatsappMessageId = null, onProgress } = {}) => {
    setUploading((n) => n + 1);
    try { return await uploadFileInner(file, { source, whatsappMessageId, onProgress }); }
    finally { setUploading((n) => Math.max(0, n - 1)); }
  }, [invoiceId, staged]);

  const uploadFileInner = useCallback(async (file, { source = "upload", whatsappMessageId = null, onProgress } = {}) => {
    const form = new FormData();
    form.append("prescription", file, file.name || "prescription");
    form.append("source", source);
    if (patientName) form.append("patient_name", patientName);
    if (customerName) form.append("customer_name", customerName);
    if (whatsappMessageId) form.append("whatsapp_message_id", String(whatsappMessageId));
    const url = staged
      ? "/api/sale-invoices/prescriptions/stage"
      : `/api/sale-invoices/${invoiceId}/prescriptions`;
    const { data } = await axios.post(url, form, {
      headers: { "Content-Type": "multipart/form-data" },
      onUploadProgress: onProgress
        ? (e) => { if (e.total) onProgress(e.loaded / e.total); }
        : undefined,
    });
    const rx = data?.prescription;
    if (rx) setItems((prev) => [...prev.filter((i) => i.id !== rx.id), rx]);
    return rx;
  }, [invoiceId, staged, patientName, customerName]);

  // FilePond custom server: process uploads through axios (Bearer auth),
  // then the file leaves the pond and joins the attachment list below —
  // the pond stays a compact dropzone, never a growing file stack.
  const pondServer = {
    process: (fieldName, file, metadata, load, error, progress) => {
      let cancelled = false;
      uploadFile(file, { onProgress: (p) => progress(true, p * 100, 100) })
        .then((rx) => {
          if (cancelled) return;
          load(String(rx?.id || ""));
          toast.success(staged ? "Prescription staged — attaches when the invoice is saved" : "Prescription attached");
          setTimeout(() => { try { pondRef.current?.removeFile(); } catch (_) {} }, 600);
        })
        .catch((e) => {
          if (cancelled) return;
          const msg = e?.response?.data?.message || "Prescription upload failed";
          toast.error(msg);
          error(msg);
        });
      return { abort: () => { cancelled = true; } };
    },
  };

  const handleDropCapture = async (e) => {
    const types = Array.from(e.dataTransfer?.types || []);
    // OS file drop: upload directly here (capture + stopPropagation so
    // FilePond does not also process the same drop — one upload per file).
    if (!types.includes(WHATSAPP_MEDIA_DRAG_TYPE)) {
      const files = Array.from(e.dataTransfer?.files || []);
      if (!files.length || !canEdit) return;
      e.preventDefault();
      e.stopPropagation();
      setDragging(false);
      for (const file of files.slice(0, 10)) {
        try {
          await uploadFile(file);
          toast.success(staged ? "Prescription staged — attaches when the invoice is saved" : "Prescription attached");
        } catch (err) {
          toast.error(err?.response?.data?.message || `Could not upload ${file.name}`);
        }
      }
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    if (!canEdit) return;
    let payload = null;
    try { payload = JSON.parse(e.dataTransfer.getData(WHATSAPP_MEDIA_DRAG_TYPE)); } catch (_) {}
    if (!payload?.message_id) return;
    try {
      const { data: blob } = await axios.get(`/api/whatsapp/media/${payload.message_id}`, { responseType: "blob" });
      const name = payload.name || `prescription-${payload.message_id}`;
      const file = new File([blob], name, { type: payload.mime || blob.type || "application/octet-stream" });
      await uploadFile(file, { source: "whatsapp", whatsappMessageId: payload.message_id });
      toast.success(staged ? "Prescription staged — attaches when the invoice is saved" : "Prescription attached from WhatsApp");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not attach that WhatsApp file");
    }
  };

  const handleDelete = async (item) => {
    if (!window.confirm(`Delete prescription "${nameOf(item)}"? This cannot be undone.`)) return;
    try {
      const url = staged
        ? `/api/sale-invoices/prescriptions/staged/${item.id}`
        : `/api/sale-invoices/${invoiceId}/prescriptions/${item.id}`;
      await axios.delete(url);
      setItems((prev) => prev.filter((i) => i.id !== item.id));
      toast.success("Prescription deleted");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Delete failed");
    }
  };


  // Whole page is a drop target (Malik): the WhatsApp popup covers the
  // uploader, so dragging a file / WhatsApp media ANYWHERE onto the invoice
  // page shows a full-page overlay and the drop uploads here. Only file /
  // WhatsApp-media drags activate it — document drags to WhatsApp and row
  // drags carry other types and are untouched.
  useEffect(() => {
    if (!canEdit) return undefined;
    const isRxDrag = (e) => {
      const types = Array.from(e.dataTransfer?.types || []);
      return types.includes("Files") || types.includes(WHATSAPP_MEDIA_DRAG_TYPE);
    };
    // Overlay is visible ONLY while a file is physically dragged over the
    // page (Malik). It must never block invoicing: pointer-events-none,
    // and it self-clears — dragover fires continuously during a real
    // drag, so a watchdog hides it the moment drag events stop (drag
    // cancelled, left the window, dropped elsewhere). OS file drags
    // never fire dragend in this window, so depth counting alone stuck.
    const clear = () => {
      if (pageDragTimer.current) { clearTimeout(pageDragTimer.current); pageDragTimer.current = null; }
      setPageDrag(false);
    };
    const arm = () => {
      setPageDrag(true);
      if (pageDragTimer.current) clearTimeout(pageDragTimer.current);
      pageDragTimer.current = setTimeout(clear, 250);
    };
    const onEnter = (e) => { if (isRxDrag(e)) arm(); };
    const onOver = (e) => { if (isRxDrag(e)) { e.preventDefault(); arm(); } };
    const onLeave = (e) => {
      // Leaving the window: relatedTarget null / coords outside viewport.
      if (!e.relatedTarget || e.clientX <= 0 || e.clientY <= 0
        || e.clientX >= window.innerWidth || e.clientY >= window.innerHeight) clear();
    };
    const onDrop = (e) => {
      clear();
      if (!isRxDrag(e)) return;
      // Drops on the component itself are handled there (capture +
      // stopPropagation), so this only fires for the rest of the page.
      handleDropCapture(e);
    };
    const onKey = (e) => { if (e.key === "Escape") clear(); };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragover", onOver);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("drop", onDrop);
    window.addEventListener("dragend", clear);
    window.addEventListener("keydown", onKey);
    window.addEventListener("blur", clear);
    document.addEventListener("visibilitychange", clear);
    return () => {
      clear();
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("drop", onDrop);
      window.removeEventListener("dragend", clear);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", clear);
      document.removeEventListener("visibilitychange", clear);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canEdit, invoiceId, staged]);

  // ONE unified component (Malik): uploader + uploaded display in a single
  // h-7 field, exactly like Doctor/Patient — same height, label, alignment.
  // Files live INSIDE the field as thumbnails + count; the full list opens
  // in a popover, so the header row height never grows (0, 1 or many).
  const browse = () => { try { pondRef.current?.browse(); } catch (_) {} };
  const toggleOpen = () => {
    if (!items.length) { if (canEdit) browse(); return; }
    if (!open && rootRef.current) {
      const r = rootRef.current.getBoundingClientRect();
      setPopPos({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - 328)), width: Math.max(r.width, 320) });
    }
    setOpen((v) => !v);
  };
  useEffect(() => {
    if (!open) return undefined;
    const close = (e) => { if (!e.target.closest?.("[data-rx-popover]") && !rootRef.current?.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", esc); };
  }, [open]);

  const fieldLabel = loading
    ? "Loading…"
    : uploading
      ? "Uploading…"
      : items.length === 0
        ? (canEdit ? "Drop / browse" : "No prescription")
        : items.length === 1
          ? nameOf(items[0])
          : `${items.length} files`;

  return (
    <div
      ref={rootRef}
      data-testid="prescription-uploader"
      className="relative h-7 w-full min-w-0"
      onDragOver={(e) => {
        const types = Array.from(e.dataTransfer?.types || []);
        if (types.includes("Files") || types.includes(WHATSAPP_MEDIA_DRAG_TYPE)) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={() => setDragging(false)}
      onDropCapture={handleDropCapture}
      onDrop={() => setDragging(false)}
    >
      {/* FilePond stays the upload engine (validation + process), visually
          folded into the field; browse() opens its file dialog. */}
      {canEdit && (
        <div className="rx-pond pointer-events-none absolute h-px w-px overflow-hidden opacity-0" aria-hidden="true">
          <style>{`.rx-pond .filepond--root{margin-bottom:0}.rx-pond .filepond--list,.rx-pond .filepond--list-scroller{pointer-events:none}`}</style>
          <FilePond
            ref={pondRef}
            allowMultiple
            maxFiles={10}
            maxFileSize="10MB"
            acceptedFileTypes={["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf"]}
            labelIdle='Drop / <span class="filepond--label-action">browse</span>'
            credits={false}
            stylePanelLayout="compact"
            server={pondServer}
            instantUpload
          />
        </div>
      )}

      <div
        className={`flex h-7 w-full items-center gap-1.5 rounded-md border px-2 text-xs transition-colors ${
          dragging
            ? "border-emerald-500 bg-emerald-50 ring-2 ring-emerald-500/40 dark:bg-emerald-900/20"
            : "border-gray-300 bg-white text-gray-900 dark:border-slate-600 dark:bg-slate-700 dark:text-slate-100"
        }`}
        title="Drag prescription from WhatsApp chat, or drop image/PDF"
      >
        <button
          type="button"
          data-testid="prescription-field"
          onClick={toggleOpen}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
          aria-haspopup={items.length ? "dialog" : undefined}
          aria-expanded={items.length ? open : undefined}
        >
          {items.length > 0 ? (
            <span className="flex shrink-0 -space-x-1.5">
              {items.slice(0, 3).map((item) => (
                item.is_image && item.url ? (
                  <img key={item.id} src={item.url} alt="" className="h-5 w-5 rounded border border-white object-cover dark:border-slate-700" />
                ) : (
                  <span key={item.id} className="flex h-5 w-5 items-center justify-center rounded border border-white bg-red-50 text-red-600 dark:border-slate-700 dark:bg-red-900/30">
                    <DocumentIcon className="h-3.5 w-3.5" aria-hidden="true" />
                  </span>
                )
              ))}
              {items.length > 3 && (
                <span className="flex h-5 w-5 items-center justify-center rounded border border-white bg-gray-200 text-[9px] font-bold text-gray-700 dark:border-slate-700 dark:bg-slate-600 dark:text-slate-100">
                  +{items.length - 3}
                </span>
              )}
            </span>
          ) : (
            <PaperClipIcon className="h-4 w-4 shrink-0 text-gray-400 dark:text-slate-400" aria-hidden="true" />
          )}
          <span className={`min-w-0 flex-1 truncate ${items.length ? "font-medium" : "text-gray-500 dark:text-slate-400"}`} title={fieldLabel}>
            {fieldLabel}
          </span>
          {items.length > 0 && <ChevronDownIcon className="h-3.5 w-3.5 shrink-0 text-gray-400" aria-hidden="true" />}
        </button>
        {canEdit && (
          <button
            type="button"
            onClick={browse}
            className="shrink-0 rounded p-0.5 text-gray-500 hover:bg-gray-100 hover:text-gray-800 dark:text-slate-300 dark:hover:bg-slate-600"
            title="Add prescription"
            aria-label="Add prescription"
          >
            <PlusIcon className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {open && popPos && createPortal(
        <div
          data-rx-popover
          role="dialog"
          aria-label="Prescriptions"
          className="fixed z-[120] rounded-lg border border-gray-200 bg-white p-1.5 shadow-xl dark:border-slate-700 dark:bg-slate-800"
          style={{ top: popPos.top, left: popPos.left, width: popPos.width }}
        >
          <div className="flex items-center justify-between px-1.5 py-1">
            <span className="text-[11px] font-bold uppercase tracking-wide text-gray-700 dark:text-slate-300">
              Prescription ({items.length})
            </span>
            {canEdit && (
              <button type="button" onClick={browse} className="rounded px-1.5 py-0.5 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-900/20">
                + Add
              </button>
            )}
          </div>
          <ul className="max-h-64 space-y-1 overflow-y-auto">
            {items.map((item) => { const displayName = nameOf(item); return (
              <li
                key={item.id}
                data-testid="prescription-item"
                className="flex items-center gap-2 rounded-md border border-gray-200 bg-gray-50 px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900/40"
              >
                {item.is_image && item.url ? (
                  <img src={item.url} alt={displayName} className="h-9 w-9 shrink-0 rounded object-cover" />
                ) : (
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded bg-red-50 text-red-600 dark:bg-red-900/20">
                    <DocumentIcon className="h-5 w-5" aria-hidden="true" />
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[11px] font-semibold text-gray-800 dark:text-slate-200" title={displayName}>
                    {displayName}
                  </span>
                  <span className="block truncate text-[10px] text-gray-500 dark:text-slate-400">
                    {[item.original_name, formatBytes(item.size_bytes), item.source === "whatsapp" ? "WhatsApp" : null,
                      item.uploaded_by_name, formatWhen(item.created_at)].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => { setViewing(item); setOpen(false); }}
                  className="shrink-0 rounded p-1 text-gray-600 hover:bg-gray-200 dark:text-slate-300 dark:hover:bg-slate-700"
                  title="View prescription"
                  aria-label={`View ${item.original_name}`}
                >
                  <EyeIcon className="h-4 w-4" aria-hidden="true" />
                </button>
                <a
                  href={item.url}
                  download={prescriptionDownloadName(item, displayName)}
                  className="shrink-0 rounded p-1 text-gray-600 hover:bg-gray-200 dark:text-slate-300 dark:hover:bg-slate-700"
                  title="Download prescription"
                  aria-label={`Download ${displayName}`}
                >
                  <ArrowDownTrayIcon className="h-4 w-4" aria-hidden="true" />
                </a>
                {canEdit && (
                  <button
                    type="button"
                    onClick={() => handleDelete(item)}
                    className="shrink-0 rounded p-1 text-red-600 hover:bg-red-100 dark:hover:bg-red-900/30"
                    title="Delete prescription"
                    aria-label={`Delete ${item.original_name}`}
                  >
                    <TrashIcon className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </li>
            ); })}
          </ul>
          {canEdit && (
            <div className="px-1.5 py-1 text-[10px] text-gray-500 dark:text-slate-400">
              Drag from WhatsApp chat onto the field, or drop image/PDF.
            </div>
          )}
        </div>,
        document.body,
      )}


      {pageDrag && createPortal(
        <div
          data-testid="prescription-page-drop-overlay"
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 z-[140] flex items-center justify-center bg-emerald-600/20 backdrop-blur-[1px]"
        >
          <div className="rounded-2xl border-4 border-dashed border-emerald-500 bg-white/95 px-10 py-8 text-center shadow-2xl dark:bg-slate-800/95">
            <PaperClipIcon className="mx-auto h-10 w-10 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />
            <div className="mt-2 text-lg font-bold text-gray-900 dark:text-slate-100">Drop prescription to upload</div>
            <div className="text-xs text-gray-500 dark:text-slate-400">Image or PDF — attaches to this invoice</div>
          </div>
        </div>,
        document.body,
      )}

      {viewing && viewing.is_pdf && (
        <PdfViewerModal
          src={viewing.url}
          name={nameOf(viewing)}
          size={formatBytes(viewing.size_bytes)}
          onClose={() => setViewing(null)}
        />
      )}
      {viewing && viewing.is_image && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={`Prescription: ${nameOf(viewing)}`}
          className="fixed inset-0 z-[130] flex flex-col bg-black/70 p-3 sm:p-6"
          onClick={() => setViewing(null)}
        >
          <div className="flex items-center gap-2 px-1 py-2 text-white">
            <span className="min-w-0 flex-1 truncate text-[14px] font-medium">{nameOf(viewing)}</span>
            <button type="button" onClick={() => setViewing(null)} aria-label="Close" className="rounded p-1 hover:bg-white/20">
              <XMarkIcon className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
          <img
            src={viewing.url}
            alt={nameOf(viewing)}
            className="min-h-0 flex-1 rounded-xl object-contain"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}
