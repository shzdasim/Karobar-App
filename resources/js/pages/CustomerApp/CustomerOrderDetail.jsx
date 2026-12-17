// Customer App order detail modal (Phase 1 Slice D). Every action calls
// the real desk API (server/src/routes/customerAppOrders.js); errors are
// shown plainly. Retail only — there is deliberately no wholesale
// conversion path here; convert-to-invoice creates the retail invoice
// server-side and shows its SI number.
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link } from "react-router-dom";
import { ReceiptsIcon, ViewIcon } from "@/components/ActionIcons.jsx";
import {
  XMarkIcon,
  ExclamationTriangleIcon,
  CheckCircleIcon,
  PhoneIcon,
} from "@heroicons/react/24/outline";
import { GlassBtn, GlassInput } from "@/components/Glass.jsx";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import {
  apiErrorMessages, flagLabel, allowedOrderActions, ACTION_LABELS,
  ACTION_ENDPOINTS, fulfilmentLabel, paymentLabel, linePriceWarning,
  channelMeta, isPrescriptionHold,
} from "@/utils/customerApp.js";
import { StatusBadge, ChannelBadge } from "./badges.jsx";
import useModalFocusTrap from "@/hooks/useModalFocusTrap.js";

function formatDateTime(v) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
}

const LINE_STATE_LABELS = {
  pending: "Pending",
  confirmed: "Confirmed",
  reduced: "Reduced",
  unavailable: "Unavailable",
  substitute: "Substitute agreed",
};

export default function CustomerOrderDetail({ orderId, canManage, onClose, onChanged }) {
  const { formatCurrency } = useCurrency();
  const [order, setOrder] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(null);
  const modalRef = useModalFocusTrap({
    isOpen: true,
    onClose: () => { if (!busy) onClose(); },
  });
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [callNote, setCallNote] = useState("");
  const [refuseOpen, setRefuseOpen] = useState(false);
  const [refuseReason, setRefuseReason] = useState("");
  const [refuseBlocklist, setRefuseBlocklist] = useState(false);
  const [rxView, setRxView] = useState(null); // {ref, message, available}
  const [rxRefDraft, setRxRefDraft] = useState("");
  const [rxBlobs, setRxBlobs] = useState({}); // file index -> object URL (audited view)
  const [rxRejectOpen, setRxRejectOpen] = useState(false);
  const [rxRejectReason, setRxRejectReason] = useState("");
  const rxBlobUrls = useRef([]);
  useEffect(() => () => {
    rxBlobUrls.current.forEach((u) => URL.revokeObjectURL(u));
  }, []);
  const [lineDraft, setLineDraft] = useState({}); // lineId -> {qty, note}

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get(`/api/customer-app/orders/${orderId}`);
      setOrder(data);
    } catch (err) {
      apiErrorMessages(err, "Failed to load order detail").forEach((m) => toast.error(m));
    } finally {
      setLoading(false);
    }
  }, [orderId]);

  useEffect(() => { load(); }, [load]);

  const run = async (key, fn, successMessage) => {
    if (busy) return;
    setBusy(key);
    try {
      const { data } = await fn();
      if (data && data.id) setOrder(data);
      if (successMessage) toast.success(successMessage(data));
      onChanged?.();
      return data;
    } catch (err) {
      apiErrorMessages(err, "Action failed").forEach((m) => toast.error(m));
      return null;
    } finally {
      setBusy(null);
    }
  };

  if (!orderId) return null;

  const linesEditable = order
    && ["received", "under_review", "accepted"].includes(order.status);
  const prescriptionHold = order ? isPrescriptionHold(order) : false;
  const actions = order
    ? allowedOrderActions(order.status, order.fulfilment, prescriptionHold) : [];
  const canConvert = order && ["accepted", "packing"].includes(order.status)
    && !order.sale_invoice_id && !prescriptionHold;

  const transition = (target) => {
    if (target === "rejected") { setRejectOpen(true); return; }
    if (target === "cancelled"
      && !window.confirm(`Cancel order ${order.reference}? The customer will need to order again.`)) return;
    run(target,
      () => axios.post(`/api/customer-app/orders/${order.id}/${ACTION_ENDPOINTS[target]}`, {}),
      () => `Order ${order.reference} — ${ACTION_LABELS[target].toLowerCase()} done.`);
  };

  const submitReject = (e) => {
    e?.preventDefault();
    if (!rejectReason.trim()) { toast.error("A rejection reason is required."); return; }
    run("rejected",
      () => axios.post(`/api/customer-app/orders/${order.id}/reject`,
        { rejected_reason: rejectReason.trim() }),
      () => `Order ${order.reference} rejected.`)
      .then((d) => { if (d) { setRejectOpen(false); setRejectReason(""); } });
  };

  const setLineState = (line, state) => {
    const draft = lineDraft[line.id] || {};
    const body = { line_state: state };
    if (state === "reduced") body.confirmed_qty = Number(draft.qty);
    if (state === "substitute") body.note = (draft.note || "").trim();
    if (draft.note && state !== "substitute") body.note = draft.note.trim();
    run(`line-${line.id}`,
      () => axios.patch(`/api/customer-app/orders/${order.id}/lines/${line.id}`, body),
      () => `${line.product_name || "Line"} marked ${LINE_STATE_LABELS[state].toLowerCase()}.`);
  };

  const viewPrescription = (ref) => {
    run(`rx-${ref}`,
      () => axios.post(`/api/customer-app/orders/${order.id}/prescription-view`, { ref }),
      null)
      .then((d) => { if (d) setRxView(d); });
  };

  // Fetching a file IS the audited view (server logs viewer + order
  // before serving bytes) — deliberately click-to-view, never
  // auto-loaded when the modal opens.
  const viewPrescriptionFile = async (file, download = false) => {
    if (busy) return;
    setBusy(`rx-file-${file.index}`);
    try {
      const { data } = await axios.get(
        `/api/customer-app/orders/${order.id}/prescription-files/${file.index}`,
        { params: download ? { download: 1 } : {}, responseType: "blob" });
      const url = URL.createObjectURL(data);
      rxBlobUrls.current.push(url);
      if (download) {
        const a = document.createElement("a");
        a.href = url;
        a.download = file.file_name || "prescription";
        a.click();
      } else {
        setRxBlobs((m) => ({ ...m, [file.index]: url }));
      }
      // Viewing stamps prescription_viewed_by server-side; reload so
      // Accept enables for the pharmacist who just viewed.
      await load();
    } catch (err) {
      apiErrorMessages(err, "Could not load prescription file")
        .forEach((m) => toast.error(m));
    } finally {
      setBusy(null);
    }
  };

  const acceptPrescription = () => {
    run("rx-accept",
      () => axios.post(`/api/customer-app/orders/${order.id}/prescription-accept`, {}),
      () => `Prescription accepted for ${order.reference} — hold lifted.`);
  };

  const rejectPrescription = () => {
    if (!rxRejectReason.trim()) {
      toast.error("A reason is required to reject a prescription.");
      return;
    }
    run("rx-reject",
      () => axios.post(`/api/customer-app/orders/${order.id}/prescription-reject`,
        { reason: rxRejectReason.trim() }),
      () => `Prescription rejected for ${order.reference} — order held.`)
      .then((d) => { if (d) { setRxRejectOpen(false); setRxRejectReason(""); } });
  };

  const recordPrescription = () => {
    const ref = rxRefDraft.trim();
    if (!ref) { toast.error("Enter the prescription reference first."); return; }
    run("record-rx",
      () => axios.post(`/api/customer-app/orders/${order.id}/prescription-refs`, { ref }),
      () => `Prescription recorded for ${order.reference} — hold lifted.`)
      .then((d) => { if (d) setRxRefDraft(""); });
  };

  const convert = () => {
    run("convert",
      () => axios.post(`/api/customer-app/orders/${order.id}/convert-to-invoice`, {}),
      (d) => d?.sale_invoice?.posted_number
        ? `Invoice ${d.sale_invoice.posted_number} created for order ${order.reference}.`
        : `Order ${order.reference} converted to invoice.`);
  };

  return (
    <div
      ref={modalRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={order ? `Order ${order.reference}` : "Order detail"}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div className="w-full max-w-4xl max-h-[92vh] overflow-y-auto rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-5 space-y-4">
        {loading || !order ? (
          <p className="text-sm text-gray-600 dark:text-slate-400">Loading order detail…</p>
        ) : (
          <>
            {/* Header */}
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-lg font-bold text-gray-900 dark:text-white">{order.reference}</h3>
                  <ChannelBadge channel="customer_app" />
                  <StatusBadge status={order.status} />
                  {(order.flags || []).map((f) => (
                    <span key={f} className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                      <ExclamationTriangleIcon className="w-3.5 h-3.5" />
                      {flagLabel(f)}
                    </span>
                  ))}
                  {order.duplicate_flag && !(order.flags || []).includes("possible_duplicate") && (
                    <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                      Possible duplicate
                    </span>
                  )}
                  {order.refused_cod && (
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/30">
                      COD refused
                    </span>
                  )}
                </div>
                <p className="text-sm text-gray-700 dark:text-slate-300 mt-1.5">
                  <span className="font-bold text-gray-900 dark:text-white">{order.customer?.name || "—"}</span>
                  {order.customer?.phone ? ` · ${order.customer.phone}` : ""}
                  {" · "}{fulfilmentLabel(order)} · {paymentLabel(order)}
                  {" · Received "}{formatDateTime(order.received_at || order.created_at)}
                </p>
                {(order.customer?.address || order.customer?.area) && (
                  <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
                    {[order.customer.address, order.customer.area].filter(Boolean).join(" — ")}
                  </p>
                )}
                {order.note && (
                  <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">Customer note: {order.note}</p>
                )}
                {order.status === "rejected" && order.rejected_reason && (
                  <p className="text-sm text-rose-600 dark:text-rose-400 mt-0.5">Rejected: {order.rejected_reason}</p>
                )}
                {order.confirm_call_at && (
                  <p className="text-sm text-emerald-700 dark:text-emerald-300 mt-0.5">
                    <CheckCircleIcon className="inline w-4 h-4 align-text-bottom" />{" "}
                    Confirmation call logged {formatDateTime(order.confirm_call_at)}
                    {order.confirm_call_note ? ` — ${order.confirm_call_note}` : ""}
                  </p>
                )}
                {order.sale_invoice && (
                  <p className="text-sm mt-1">
                    <Link
                      to={`/sale-invoices/${order.sale_invoice.id}`}
                      className="text-blue-600 dark:text-blue-400 hover:underline font-bold"
                    >
                      Invoice {order.sale_invoice.posted_number || `#${order.sale_invoice.id}`}
                    </Link>
                    <span className="text-gray-600 dark:text-slate-400">
                      {" "}— retail invoice created from this order
                      {order.sale_invoice.total !== null && order.sale_invoice.total !== undefined
                        ? ` (${formatCurrency(order.sale_invoice.total)})` : ""}.
                    </span>
                  </p>
                )}
              </div>
              <button
                type="button" onClick={() => !busy && onClose()} aria-label="Close order detail"
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 shrink-0"
              >
                <XMarkIcon className="w-5 h-5" />
              </button>
            </div>

            {/* Narcotic prescription hold */}
            {prescriptionHold && (
              <div className="rounded-xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/30 p-3.5 space-y-2" role="alert">
                <h4 className="text-sm font-bold text-rose-800 dark:text-rose-200">
                  Held — narcotic medicine, no prescription accepted
                </h4>
                <p className="text-sm text-rose-800 dark:text-rose-200">
                  {order.prescription_hold_reason
                    || "This order contains a narcotic ordered without a prescription. It cannot be accepted, packed or invoiced until a prescription is recorded — never dispense a narcotic without one."}
                </p>
                {canManage && (order.prescription_files || []).length > 0 && (
                  <p className="text-sm font-semibold text-rose-800 dark:text-rose-200">
                    View the uploaded prescription below, then Accept it to lift
                    the hold (or Reject it with a reason). A text reference alone
                    cannot lift this hold.
                  </p>
                )}
                {canManage && !(order.prescription_files || []).length && (
                  <div className="flex flex-wrap items-center gap-2">
                    <GlassInput
                      value={rxRefDraft}
                      onChange={(e) => setRxRefDraft(e.target.value)}
                      placeholder="Prescription reference (photo ref / original seen)…"
                      className="flex-1 min-w-[220px] text-sm"
                      aria-label="Prescription reference"
                    />
                    <GlassBtn disabled={busy !== null} onClick={recordPrescription}>
                      <ReceiptsIcon className="w-4 h-4" />
                      {busy === "record-rx" ? "Recording…" : "Record prescription"}
                    </GlassBtn>
                  </div>
                )}
              </div>
            )}

            {/* Prescriptions: uploaded files + legacy references */}
            {((order.prescription_files || []).length > 0
              || (order.prescription_refs || []).length > 0) && (
              <div className="rounded-xl border border-gray-200 dark:border-slate-700 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-sm font-bold text-gray-900 dark:text-white">
                    Prescription
                    {(order.prescription_files || []).length > 0
                      ? ` files (${order.prescription_files.length})` : ""}
                  </h4>
                  {order.prescription_status === "pending_review" && (
                    <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                      Awaiting pharmacist review
                    </span>
                  )}
                  {order.prescription_status === "accepted" && (
                    <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                      Accepted{order.prescription_reviewed_at
                        ? ` · ${formatDateTime(order.prescription_reviewed_at)}` : ""}
                    </span>
                  )}
                  {order.prescription_status === "rejected" && (
                    <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/30">
                      Rejected{order.prescription_reject_reason
                        ? ` — ${order.prescription_reject_reason}` : ""}
                    </span>
                  )}
                  {order.prescription_evidence === "reference_only" && (
                    <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-slate-500/10 text-slate-700 dark:text-slate-300 border border-slate-500/30">
                      Reference only — no uploaded file
                    </span>
                  )}
                </div>

                {(order.prescription_files || []).map((file) => (
                  <div key={file.index} className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-semibold text-gray-800 dark:text-slate-200">
                        {file.file_name}
                      </span>
                      <span className="text-xs text-gray-500 dark:text-slate-400">
                        {file.is_pdf ? "PDF" : "Image"}
                        {file.size_bytes ? ` · ${Math.max(1, Math.round(file.size_bytes / 1024))} KB` : ""}
                        {file.uploaded_at ? ` · uploaded ${formatDateTime(file.uploaded_at)}` : ""}
                        {!file.available ? " · downloading from storage…" : ""}
                      </span>
                      <GlassBtn
                        disabled={busy !== null}
                        onClick={() => viewPrescriptionFile(file)}
                      >
                        <ViewIcon className="w-4 h-4" />
                        {busy === `rx-file-${file.index}` ? "Opening…" : "View"}
                      </GlassBtn>
                      <GlassBtn
                        disabled={busy !== null}
                        onClick={() => viewPrescriptionFile(file, true)}
                      >
                        Download
                      </GlassBtn>
                    </div>
                    {rxBlobs[file.index] && file.is_image && (
                      <img
                        src={rxBlobs[file.index]}
                        alt={`Prescription ${file.file_name}`}
                        className="max-h-96 w-auto rounded-lg border border-gray-200 dark:border-slate-700"
                      />
                    )}
                    {rxBlobs[file.index] && file.is_pdf && (
                      <iframe
                        src={rxBlobs[file.index]}
                        title={`Prescription ${file.file_name}`}
                        className="w-full h-96 rounded-lg border border-gray-200 dark:border-slate-700 bg-white"
                      />
                    )}
                  </div>
                ))}

                {canManage && (order.prescription_files || []).length > 0
                  && ["pending_review", "rejected"].includes(order.prescription_status)
                  && !["delivered", "rejected", "cancelled", "invoiced"].includes(order.status) && (
                  <div className="space-y-2 pt-1 border-t border-gray-200/80 dark:border-slate-700/80">
                    <div className="flex flex-wrap items-center gap-2">
                      <GlassBtn
                        variant="primary"
                        disabled={busy !== null}
                        onClick={acceptPrescription}
                      >
                        <CheckCircleIcon className="w-4 h-4" />
                        {busy === "rx-accept" ? "Accepting…" : "Accept Prescription"}
                      </GlassBtn>
                      <GlassBtn
                        disabled={busy !== null}
                        onClick={() => setRxRejectOpen((v) => !v)}
                        className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                      >
                        Reject Prescription
                      </GlassBtn>
                      <span className="text-xs text-gray-500 dark:text-slate-400">
                        View the prescription first — accept is audited to you.
                      </span>
                    </div>
                    {rxRejectOpen && (
                      <div className="flex flex-wrap items-center gap-2">
                        <GlassInput
                          value={rxRejectReason}
                          onChange={(e) => setRxRejectReason(e.target.value)}
                          placeholder="Reason — e.g. photo unreadable, prescription expired, wrong medicine"
                          className="flex-1 min-w-[240px] text-sm"
                          aria-label="Prescription rejection reason"
                        />
                        <GlassBtn
                          disabled={busy !== null}
                          onClick={rejectPrescription}
                          className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                        >
                          {busy === "rx-reject" ? "Rejecting…" : "Confirm Reject"}
                        </GlassBtn>
                      </div>
                    )}
                  </div>
                )}

                {(order.prescription_refs || []).map((ref) => (
                  <div key={ref} className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-mono text-gray-700 dark:text-slate-300 break-all">{ref}</span>
                    <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                      reference only
                    </span>
                    <GlassBtn disabled={busy !== null} onClick={() => viewPrescription(ref)}>
                      <ViewIcon className="w-4 h-4" />
                      {busy === `rx-${ref}` ? "Opening…" : "View"}
                    </GlassBtn>
                  </div>
                ))}
                {rxView && (
                  <p className="text-sm rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800 px-3 py-2 text-amber-900 dark:text-amber-100" role="status">
                    Reference-only prescription — no uploaded file behind this
                    reference. This view has been audited. Ask the customer to
                    show the original prescription at pickup, or upload it in the app.
                  </p>
                )}
                {!(order.lines || []).length && (
                  <p className="text-sm text-gray-600 dark:text-slate-400">
                    Prescription-only order — no priced lines yet. Call the customer,
                    agree the items, then build the sale at the counter.
                  </p>
                )}
              </div>
            )}

            {/* Lines */}
            <div className="overflow-x-auto rounded-xl border border-gray-200/80 dark:border-slate-700/80">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-gray-50/80 dark:bg-slate-800/70 border-b border-gray-200/80 dark:border-slate-700 text-left text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-slate-400">
                    <th className="px-4 py-3">Product</th>
                    <th className="px-4 py-3 text-right">Qty</th>
                    <th className="px-4 py-3 text-right">Price</th>
                    <th className="px-4 py-3 text-right">Line Total</th>
                    <th className="px-4 py-3">Desk Check</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                  {(order.lines || []).map((l) => {
                    const warning = linePriceWarning(l);
                    const draft = lineDraft[l.id] || {};
                    return (
                      <tr key={l.id} className={l.line_state === "unavailable" ? "opacity-60" : ""}>
                        <td className="px-4 py-3 align-top">
                          <div className="font-semibold text-gray-900 dark:text-white">
                            {l.product_name || `Product #${l.product_id}`}
                            {l.narcotic ? (
                              <span className="ml-2 inline-block whitespace-nowrap px-2 py-0.5 rounded-full text-[11px] font-bold bg-rose-500/10 text-rose-700 dark:text-rose-300 border border-rose-500/30">
                                Narcotic — prescription required
                              </span>
                            ) : l.controlled ? (
                              <span className="ml-2 inline-block whitespace-nowrap px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                                Controlled
                              </span>
                            ) : l.rx ? (
                              <span className="ml-2 inline-block whitespace-nowrap px-2 py-0.5 rounded-full text-[11px] font-bold bg-violet-500/10 text-violet-700 dark:text-violet-300 border border-violet-500/30">
                                Rx
                              </span>
                            ) : null}
                          </div>
                          <div className="text-xs text-gray-600 dark:text-slate-400">
                            {l.sell_kind === "pack" ? `Pack of ${l.pack_size}` : "Per unit"}
                            {l.needs_stock_confirmation ? " · needs stock confirmation" : ""}
                          </div>
                          {l.line_note && (
                            <div className="text-xs text-gray-600 dark:text-slate-400 mt-0.5">Note: {l.line_note}</div>
                          )}
                          {warning && (
                            <div className="mt-1 inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-xs font-semibold bg-amber-500/10 text-amber-800 dark:text-amber-300 border border-amber-500/30">
                              <ExclamationTriangleIcon className="w-3.5 h-3.5" />
                              {warning === "seen"
                                ? `Customer saw ${formatCurrency(l.price_seen)} — current price ${formatCurrency(l.price)}. Agree on the confirm call.`
                                : `Price moved since order: now ${formatCurrency(l.current_price)} (ordered at ${formatCurrency(l.price)}).`}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right align-top text-gray-800 dark:text-slate-200">
                          {l.qty}
                          {l.line_state === "reduced" && l.confirmed_qty !== null && (
                            <div className="text-xs font-semibold text-amber-700 dark:text-amber-300">
                              → {l.confirmed_qty} confirmed
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right align-top text-gray-800 dark:text-slate-200 whitespace-nowrap">
                          {formatCurrency(l.price)}
                          {l.price_seen !== null && l.price_seen !== undefined && (
                            <div className="text-xs text-gray-500 dark:text-slate-400">
                              saw {formatCurrency(l.price_seen)}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right align-top font-semibold text-gray-900 dark:text-white whitespace-nowrap">
                          {formatCurrency(l.confirmed_line_total ?? l.line_total)}
                        </td>
                        <td className="px-4 py-3 align-top">
                          <span className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold border ${
                            l.line_state === "confirmed" || l.line_state === "substitute"
                              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-500/30"
                              : l.line_state === "unavailable"
                                ? "bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-500/30"
                                : l.line_state === "reduced"
                                  ? "bg-amber-500/10 text-amber-800 dark:text-amber-300 border-amber-500/30"
                                  : "bg-slate-500/10 text-slate-700 dark:text-slate-300 border-slate-500/30"
                          }`}>
                            {LINE_STATE_LABELS[l.line_state] || l.line_state}
                          </span>
                          {canManage && linesEditable && (
                            <div className="mt-2 flex flex-wrap items-center gap-1.5">
                              <GlassBtn disabled={busy !== null} onClick={() => setLineState(l, "confirmed")}>
                                Confirm
                              </GlassBtn>
                              <span className="inline-flex items-center gap-1">
                                <input
                                  type="number" min="0" max={Math.max(0, l.qty - 1)} step="1"
                                  aria-label={`Reduced quantity for ${l.product_name || "line"}`}
                                  placeholder="Qty"
                                  value={draft.qty ?? ""}
                                  onChange={(e) => setLineDraft((s) => ({
                                    ...s, [l.id]: { ...s[l.id], qty: e.target.value },
                                  }))}
                                  className="w-16 h-8 border rounded-lg px-2 text-sm bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100"
                                />
                                <GlassBtn disabled={busy !== null} onClick={() => setLineState(l, "reduced")}>
                                  Reduce
                                </GlassBtn>
                              </span>
                              <GlassBtn
                                disabled={busy !== null}
                                onClick={() => setLineState(l, "unavailable")}
                                className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                              >
                                Unavailable
                              </GlassBtn>
                              <span className="inline-flex items-center gap-1 w-full">
                                <input
                                  type="text"
                                  aria-label={`Substitute agreed for ${l.product_name || "line"}`}
                                  placeholder="Substitute agreed with customer…"
                                  value={draft.note ?? ""}
                                  onChange={(e) => setLineDraft((s) => ({
                                    ...s, [l.id]: { ...s[l.id], note: e.target.value },
                                  }))}
                                  className="flex-1 min-w-[160px] h-8 border rounded-lg px-2 text-sm bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100"
                                />
                                <GlassBtn disabled={busy !== null} onClick={() => setLineState(l, "substitute")}>
                                  Substitute
                                </GlassBtn>
                              </span>
                              {l.line_state !== "pending" && (
                                <GlassBtn disabled={busy !== null} onClick={() => setLineState(l, "pending")}>
                                  Reset
                                </GlassBtn>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {!(order.lines || []).length && (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-sm text-gray-600 dark:text-slate-400">
                        No priced lines — prescription-only order.
                      </td>
                    </tr>
                  )}
                </tbody>
                <tfoot className="text-sm">
                  <tr className="border-t border-gray-200 dark:border-slate-700">
                    <td colSpan={3} className="px-4 py-2 text-right font-semibold text-gray-600 dark:text-slate-400">
                      Items subtotal (confirmed lines)
                    </td>
                    <td className="px-4 py-2 text-right font-semibold text-gray-900 dark:text-white">
                      {formatCurrency(order.confirmed_subtotal ?? order.subtotal)}
                    </td>
                    <td />
                  </tr>
                  <tr>
                    <td colSpan={3} className="px-4 py-2 text-right font-semibold text-gray-600 dark:text-slate-400">
                      Delivery fee
                    </td>
                    <td className="px-4 py-2 text-right font-semibold text-gray-900 dark:text-white">
                      {formatCurrency(order.delivery_fee)}
                    </td>
                    <td />
                  </tr>
                  <tr className="border-t border-gray-200 dark:border-slate-700">
                    <td colSpan={3} className="px-4 py-3 text-right text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-slate-400">
                      Confirmed total to collect
                    </td>
                    <td className="px-4 py-3 text-right text-base font-extrabold text-gray-900 dark:text-white">
                      {formatCurrency(order.confirmed_total)}
                    </td>
                    <td />
                  </tr>
                </tfoot>
              </table>
            </div>

            {/* Confirm call + refuse COD */}
            {canManage && !["delivered", "rejected", "cancelled"].includes(order.status) && (
              <div className="flex flex-col lg:flex-row gap-3">
                <div className="flex-1 flex flex-wrap items-center gap-2">
                  <GlassInput
                    value={callNote}
                    onChange={(e) => setCallNote(e.target.value)}
                    placeholder="Confirm-call note (optional)…"
                    className="flex-1 min-w-[200px] text-sm"
                    aria-label="Confirmation call note"
                  />
                  <GlassBtn
                    disabled={busy !== null}
                    onClick={() => run("confirm-call",
                      () => axios.post(`/api/customer-app/orders/${order.id}/confirm-call`,
                        { note: callNote.trim() || null }),
                      () => `Confirmation call logged for ${order.reference}.`)
                      .then((d) => { if (d) setCallNote(""); })}
                  >
                    <PhoneIcon className="w-4 h-4" />
                    {busy === "confirm-call" ? "Logging…" : "Log confirm call"}
                  </GlassBtn>
                </div>
                {order.payment_method === "cod" && !order.refused_cod && (
                  <GlassBtn
                    disabled={busy !== null}
                    onClick={() => setRefuseOpen((v) => !v)}
                    className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                  >
                    Refuse COD
                  </GlassBtn>
                )}
              </div>
            )}
            {refuseOpen && (
              <div className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50/60 dark:bg-rose-950/25 p-4 space-y-3">
                <p className="text-sm font-semibold text-gray-800 dark:text-slate-200">
                  Record that the customer refused this cash-on-delivery order.
                </p>
                <GlassInput
                  value={refuseReason}
                  onChange={(e) => setRefuseReason(e.target.value)}
                  placeholder="Reason (optional) — e.g. refused at door, phone switched off"
                  className="w-full text-sm"
                  aria-label="COD refusal reason"
                />
                <label className="flex items-center gap-2 text-sm font-semibold text-gray-800 dark:text-slate-200 cursor-pointer">
                  <input
                    type="checkbox" checked={refuseBlocklist}
                    onChange={(e) => setRefuseBlocklist(e.target.checked)}
                  />
                  Also block this phone number from ordering again
                </label>
                <div className="flex items-center gap-2">
                  <GlassBtn
                    disabled={busy !== null}
                    className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                    onClick={() => run("refuse-cod",
                      () => axios.post(`/api/customer-app/orders/${order.id}/refuse-cod`,
                        { reason: refuseReason.trim() || null, blocklist: refuseBlocklist }),
                      () => `COD refusal recorded for ${order.reference}${refuseBlocklist ? " and phone blocked" : ""}.`)
                      .then((d) => { if (d) setRefuseOpen(false); })}
                  >
                    {busy === "refuse-cod" ? "Recording…" : "Record COD refusal"}
                  </GlassBtn>
                  <GlassBtn type="button" disabled={busy !== null} onClick={() => setRefuseOpen(false)}>
                    Cancel
                  </GlassBtn>
                </div>
              </div>
            )}

            {/* Status actions */}
            <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-gray-200/80 dark:border-slate-700/80">
              {canManage ? (
                <>
                  {actions.map((target) => (
                    <GlassBtn
                      key={target}
                      variant={target === "accepted" ? "primary" : "ghost"}
                      disabled={busy !== null}
                      onClick={() => transition(target)}
                      className={target === "rejected" || target === "cancelled"
                        ? "text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10" : ""}
                    >
                      {busy === target ? "Working…" : ACTION_LABELS[target]}
                    </GlassBtn>
                  ))}
                  {canConvert && (
                    <GlassBtn variant="primary" disabled={busy !== null} onClick={convert}>
                      <ReceiptsIcon className="w-4 h-4" />
                      {busy === "convert" ? "Creating invoice…" : "Convert to Retail Invoice"}
                    </GlassBtn>
                  )}
                  {prescriptionHold && (
                    <span className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                      Held — an accepted prescription is required to accept, pack or invoice this order.
                    </span>
                  )}
                  {order.status === "invoiced" && order.fulfilment === "pickup" && (
                    <span className="text-sm text-gray-600 dark:text-slate-400">
                      Ready for pickup — mark Delivered when the customer collects.
                    </span>
                  )}
                </>
              ) : (
                <span className="text-sm text-gray-600 dark:text-slate-400">
                  You can view orders but need the customer-app order-manage permission to act on them.
                </span>
              )}
            </div>

            {rejectOpen && (
              <form onSubmit={submitReject} className="rounded-xl border border-rose-200 dark:border-rose-800/60 bg-rose-50/60 dark:bg-rose-950/25 p-4 space-y-3">
                <label className="block text-sm font-semibold text-gray-800 dark:text-slate-200">
                  Rejection reason (required — tell the customer plainly)
                </label>
                <GlassInput
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  placeholder="e.g. Medicine out of stock — please order again tomorrow"
                  className="w-full text-sm"
                  autoFocus
                />
                <div className="flex items-center gap-2">
                  <GlassBtn
                    type="submit" disabled={busy !== null}
                    className="text-rose-600 dark:text-rose-400 border-rose-500/30 hover:bg-rose-500/10"
                  >
                    {busy === "rejected" ? "Rejecting…" : "Reject Order"}
                  </GlassBtn>
                  <GlassBtn type="button" disabled={busy !== null} onClick={() => setRejectOpen(false)}>
                    Cancel
                  </GlassBtn>
                </div>
              </form>
            )}
            <p className="text-xs text-gray-500 dark:text-slate-500">
              {channelMeta("customer_app").label} order — retail prices. Booker (wholesale)
              orders are handled on the Bookers desk and can never be converted here.
            </p>
          </>
        )}
      </div>
    </div>
  );
}
