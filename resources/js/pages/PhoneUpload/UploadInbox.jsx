import React, { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconInbox as InboxIcon,
  IconCheck as CheckIcon,
  IconX as XIcon,
  IconEye as EyeIcon,
  IconDownload as DownloadIcon,
  IconFileInvoice as InvoiceIcon,
} from "@tabler/icons-react";

// Upload Inbox (Malik-approved design 2026-12-27): everything a
// connected phone sends waits here. Approve sends it to the right
// place — purchase invoice opens OCR review, drug licence / NTN go
// to the customer document slot, other documents stay in this
// inbox archive. Reject tells the phone, with Retake.
const errText = (e, fallback) =>
  e?.response?.data?.message || e?.message || fallback;

const TABS = [
  { id: "waiting", label: "Waiting" },
  { id: "approved", label: "Approved" },
  { id: "rejected", label: "Rejected" },
  { id: "all", label: "All" },
];

function whenText(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString();
}

export default function UploadInbox() {
  const navigate = useNavigate();
  const [tab, setTab] = useState("waiting");
  const [items, setItems] = useState([]);
  const [waitingCount, setWaitingCount] = useState(0);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [preview, setPreview] = useState(null); // {item, file, url}
  const timer = useRef(null);

  const load = useCallback(async (which = tab) => {
    try {
      const { data } = await axios.get("/api/phone-upload/inbox", {
        params: { status: which },
      });
      setItems(data.items || []);
      setWaitingCount(data.waiting_count || 0);
      setError("");
    } catch (e) {
      setError(errText(e, "Could not load the Upload Inbox."));
    }
  }, [tab]);

  useEffect(() => {
    load(tab);
    timer.current = setInterval(() => load(tab), 3000);
    return () => clearInterval(timer.current);
  }, [tab, load]);

  const openOcrReview = (result) => {
    navigate("/purchase-invoices/create", {
      state: { phoneUploadOcrResult: result },
    });
  };

  const approve = async (item) => {
    setBusyId(item.id);
    try {
      const { data } = await axios.post(`/api/phone-upload/inbox/${item.id}/approve`);
      if (item.section === "purchase_invoice" && data.ocr_result) {
        toast.success("Invoice read. Please review the rows, then Save.");
        openOcrReview(data.ocr_result);
        return;
      }
      toast.success(
        item.section === "other_document"
          ? "Document approved and kept in the inbox."
          : `Saved on ${item.target_label || "the customer"} record.`);
      await load(tab);
    } catch (e) {
      toast.error(errText(e, "Approve failed. It is still waiting in the inbox."));
      await load(tab);
    } finally {
      setBusyId(null);
    }
  };

  const reject = async (item) => {
    const reason = window.prompt(
      "Why is this rejected? The phone will see this and can Retake.",
      "Photo was not clear. Please take it again.");
    if (reason === null) return;
    setBusyId(item.id);
    try {
      await axios.post(`/api/phone-upload/inbox/${item.id}/reject`, { reason });
      toast.success("Rejected. The phone can Retake it.");
      await load(tab);
    } catch (e) {
      toast.error(errText(e, "Reject failed."));
    } finally {
      setBusyId(null);
    }
  };

  const reopenReview = async (item) => {
    setBusyId(item.id);
    try {
      const { data } = await axios.get(`/api/phone-upload/inbox/${item.id}`);
      if (data.ocr_result) openOcrReview(data.ocr_result);
      else toast.error("OCR review is not ready for this invoice.");
    } catch (e) {
      toast.error(errText(e, "Could not open the OCR review."));
    } finally {
      setBusyId(null);
    }
  };

  const showPreview = async (item, file) => {
    try {
      const resp = await axios.get(
        `/api/phone-upload/inbox/${item.id}/files/${file.id}`,
        { responseType: "blob" });
      const url = URL.createObjectURL(resp.data);
      setPreview({ item, file, url });
    } catch (e) {
      toast.error(errText(e, "Could not open the file."));
    }
  };
  const closePreview = () => {
    if (preview?.url) URL.revokeObjectURL(preview.url);
    setPreview(null);
  };
  const download = async (item, file) => {
    try {
      const resp = await axios.get(
        `/api/phone-upload/inbox/${item.id}/files/${file.id}?download=1`,
        { responseType: "blob" });
      const url = URL.createObjectURL(resp.data);
      const a = document.createElement("a");
      a.href = url;
      a.download = file.original_name || "document";
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast.error(errText(e, "Download failed."));
    }
  };

  return (
    <div data-upload-inbox-page className="p-6 space-y-4 max-w-6xl mx-auto">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h1 className="text-xl font-bold flex items-center gap-2">
            <InboxIcon className="w-6 h-6" aria-hidden="true" />
            Upload Inbox
            {waitingCount > 0 && (
              <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-500 text-white">
                {waitingCount} waiting
              </span>
            )}
          </h1>
          <p className="text-sm text-gray-600 dark:text-slate-300">
            Documents sent from connected phones. Approve sends each one to
            the right place; nothing is saved before approval (unless Settings
            allows documents to save directly).
          </p>
        </div>
        <Link
          to="/phone-upload"
          className="rounded-[5px] border border-gray-300 dark:border-slate-600 px-4 py-2 text-sm font-semibold"
        >
          Phone Upload
        </Link>
      </div>

      <div className="flex gap-2" role="tablist" aria-label="Upload Inbox filter">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-[5px] px-4 py-2 text-sm font-semibold border ${
              tab === t.id
                ? "bg-[#0e7490] text-white border-[#0e7490]"
                : "border-gray-300 dark:border-slate-600"
            }`}
          >
            {t.label}
            {t.id === "waiting" && waitingCount > 0 ? ` (${waitingCount})` : ""}
          </button>
        ))}
      </div>

      {error && (
        <div className="rounded-[5px] border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 p-3 text-sm text-red-700 dark:text-red-300">
          {error}
        </div>
      )}

      {items.length === 0 ? (
        <div className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-6 text-sm text-gray-600 dark:text-slate-300">
          {tab === "waiting"
            ? "Nothing waiting. When a connected phone sends a document, it will appear here."
            : "Nothing here yet."}
        </div>
      ) : (
        <div className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left border-b border-gray-200 dark:border-slate-700">
                <th className="p-3">Document</th>
                <th className="p-3">For</th>
                <th className="p-3">From phone</th>
                <th className="p-3">Received</th>
                <th className="p-3">Status</th>
                <th className="p-3 text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {items.map((item) => (
                <tr key={item.id} data-inbox-item={item.id}
                  className="border-b border-gray-100 dark:border-slate-800 align-top">
                  <td className="p-3">
                    <div className="font-semibold">{item.section_label}</div>
                    <div className="text-gray-500">
                      {item.file_count} file{item.file_count === 1 ? "" : "s"}
                      {item.note ? ` · ${item.note}` : ""}
                    </div>
                    {item.duplicate_of_id && (
                      <div className="text-amber-700 dark:text-amber-300">
                        Looks like a repeat of inbox #{item.duplicate_of_id}. Check before approving.
                      </div>
                    )}
                    {item.ocr_error && item.status === "waiting" && (
                      <div className="text-red-600">Last read failed: {item.ocr_error}</div>
                    )}
                    <div className="flex gap-2 mt-1 flex-wrap">
                      {(item.files || []).map((file) => (
                        <span key={file.id} className="inline-flex gap-1">
                          <button type="button" onClick={() => showPreview(item, file)}
                            className="inline-flex items-center gap-1 rounded-[5px] border border-gray-300 dark:border-slate-600 px-2 py-1 text-xs font-semibold">
                            <EyeIcon className="w-3.5 h-3.5" aria-hidden="true" />
                            {item.section === "purchase_invoice" ? `Page ${file.page_no}` : "View"}
                          </button>
                          <button type="button" onClick={() => download(item, file)}
                            aria-label={`Download ${file.original_name}`}
                            className="inline-flex items-center rounded-[5px] border border-gray-300 dark:border-slate-600 px-2 py-1 text-xs font-semibold">
                            <DownloadIcon className="w-3.5 h-3.5" aria-hidden="true" />
                          </button>
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="p-3">{item.target_label || "—"}</td>
                  <td className="p-3">{item.phone_name || "—"}</td>
                  <td className="p-3">{whenText(item.created_at)}</td>
                  <td className="p-3">
                    <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${
                      item.status === "approved"
                        ? "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200"
                        : item.status === "rejected"
                          ? "bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200"
                          : "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200"
                    }`}>
                      {item.status === "waiting" ? "Waiting"
                        : item.status === "receiving" ? "Receiving…"
                        : item.status}
                      {item.direct_saved ? " · saved directly" : ""}
                    </span>
                    {item.reject_reason && (
                      <div className="text-gray-500 mt-1">{item.reject_reason}</div>
                    )}
                  </td>
                  <td className="p-3">
                    <div className="flex gap-2 justify-end flex-wrap">
                      {item.status === "waiting" && (
                        <>
                          <button type="button" disabled={busyId === item.id}
                            onClick={() => approve(item)}
                            className="inline-flex items-center gap-1 rounded-[5px] bg-[#0e7490] text-white px-3 py-1.5 text-sm font-semibold disabled:opacity-50">
                            <CheckIcon className="w-4 h-4" aria-hidden="true" />
                            {busyId === item.id
                              ? (item.section === "purchase_invoice" ? "Reading invoice…" : "Saving…")
                              : item.section === "purchase_invoice" ? "Approve & read" : "Approve"}
                          </button>
                          <button type="button" disabled={busyId === item.id}
                            onClick={() => reject(item)}
                            className="inline-flex items-center gap-1 rounded-[5px] border border-gray-300 dark:border-slate-600 px-3 py-1.5 text-sm font-semibold disabled:opacity-50">
                            <XIcon className="w-4 h-4" aria-hidden="true" /> Reject
                          </button>
                        </>
                      )}
                      {item.status === "approved" && item.has_ocr_result && (
                        <button type="button" disabled={busyId === item.id}
                          onClick={() => reopenReview(item)}
                          className="inline-flex items-center gap-1 rounded-[5px] bg-[#0e7490] text-white px-3 py-1.5 text-sm font-semibold disabled:opacity-50">
                          <InvoiceIcon className="w-4 h-4" aria-hidden="true" />
                          Open OCR review
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {preview && (
        <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4"
          role="dialog" aria-label="Document preview" onClick={closePreview}>
          <div className="bg-white dark:bg-slate-900 rounded-[5px] max-w-3xl w-full max-h-[90vh] overflow-auto p-4"
            onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between gap-3 mb-3">
              <b className="text-sm">
                {preview.item.section_label}
                {preview.item.target_label ? ` — ${preview.item.target_label}` : ""}
                {" · "}{preview.file.original_name}
              </b>
              <button type="button" onClick={closePreview}
                className="rounded-[5px] border border-gray-300 dark:border-slate-600 px-3 py-1 text-sm font-semibold">
                Close
              </button>
            </div>
            {preview.file.mime_type === "application/pdf" ? (
              <iframe title="Document PDF" src={preview.url} className="w-full h-[70vh]" />
            ) : (
              <img src={preview.url} alt={preview.file.original_name} className="max-w-full mx-auto" />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
