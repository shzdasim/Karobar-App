// Customer App order FULL PAGE (Malik 2026-12-18 redesign — the old
// small popup is gone). Clicking an order opens this proper page:
// customer, products with quantity IN UNITS, unit price, subtotals —
// sale-invoice clarity — plus the stage timeline. Primary flow:
// Move to Sale Invoice (opens the retail invoice form prefilled,
// nothing saved yet) -> saving that invoice marks the order
// Invoice Generated / Packed and notifies the phone -> Mark
// Dispatched -> Mark Delivered, each stage syncing to mobile.
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ReceiptsIcon, ViewIcon } from "@/components/ActionIcons.jsx";
import { IconArrowLeft as ArrowLeftIcon, IconArrowRight as ArrowRightIcon, IconTruck as TruckIcon, IconAlertTriangle as ExclamationTriangleIcon, IconCircleCheck as CheckCircleIcon, IconPhone as PhoneIcon } from "@tabler/icons-react";
import { GlassBtn, GlassInput } from "@/components/Glass.jsx";
import { useCurrency } from "@/context/CurrencyContext.jsx";
import {
  apiErrorMessages, flagLabel, allowedOrderActions, ACTION_LABELS,
  ACTION_ENDPOINTS, fulfilmentLabel, paymentLabel, linePriceWarning,
  channelMeta, isPrescriptionHold, orderTimeline, lineUnits,
  PRE_INVOICE_STATUSES, statusLabel, orderTotals,
} from "@/utils/customerApp.js";
import { StatusBadge, ChannelBadge } from "./badges.jsx";
import { GlassCard } from "@/components/Glass.jsx";
import { usePermissions } from "@/api/usePermissions.js";
import { usePageTitle } from "@/utils/usePageTitle.js";
import { startVisibilityPoll } from "@/utils/visibilityPoll.js";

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

export default function CustomerOrderDetail() {
  const { id } = useParams();
  const orderId = Number(id);
  const navigate = useNavigate();
  const { loading: permsLoading, has } = usePermissions();
  const canManage = !permsLoading && has("customer_app.orders.manage");
  const canView = !permsLoading
    && (has("customer_app.orders.view") || canManage);
  const { formatCurrency } = useCurrency();
  usePageTitle("Online Order - Karobar App");
  const [order, setOrder] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(null);
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [callNote, setCallNote] = useState("");
  const [refuseOpen, setRefuseOpen] = useState(false);
  const [refuseReason, setRefuseReason] = useState("");
  const [refuseBlocklist, setRefuseBlocklist] = useState(false);
  const [rxView, setRxView] = useState(null); // {ref, message, available}
  const [rxDoctorDraft, setRxDoctorDraft] = useState("");
  const [rxPatientDraft, setRxPatientDraft] = useState("");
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
  // Keep the page live while open (another terminal may dispatch).
  useEffect(() => startVisibilityPoll(
    () => { if (!busy) load(); }, 15000), [load, busy]);

  const run = async (key, fn, successMessage) => {
    if (busy) return;
    setBusy(key);
    try {
      const { data } = await fn();
      if (data && data.id) setOrder(data);
      if (successMessage) toast.success(successMessage(data));
      return data;
    } catch (err) {
      apiErrorMessages(err, "Action failed").forEach((m) => toast.error(m));
      return null;
    } finally {
      setBusy(null);
    }
  };

  if (!orderId) return null;
  if (!permsLoading && !canView) {
    return (
      <GlassCard className="p-8 text-center">
        <h2 className="text-base font-bold text-gray-900 dark:text-white">Access Restricted</h2>
        <p className="text-sm text-gray-600 dark:text-slate-400 mt-1">
          You don&apos;t have permission to view online orders.
        </p>
      </GlassCard>
    );
  }

  const linesEditable = order
    && ["received", "under_review", "accepted"].includes(order.status);
  const prescriptionHold = order ? isPrescriptionHold(order) : false;
  const actions = order
    ? allowedOrderActions(order.status, order.fulfilment, prescriptionHold) : [];
  const canMove = order && PRE_INVOICE_STATUSES.includes(order.status)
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
      // Blob responseType hides the JSON error body — parse it so the
      // toast shows the real reason (e.g. manifest missing/re-upload).
      let shown = false;
      try {
        const text = await err?.response?.data?.text?.();
        const body = text ? JSON.parse(text) : null;
        if (body?.message) { toast.error(body.message); shown = true; }
      } catch { /* fall through */ }
      if (!shown) {
        apiErrorMessages(err, "Could not load prescription file")
          .forEach((m) => toast.error(m));
      }
      await load().catch(() => {});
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
    const doctor = rxDoctorDraft.trim();
    const patient = rxPatientDraft.trim();
    if (!doctor || !patient) {
      toast.error("Enter both the doctor name and patient name.");
      return;
    }
    run("record-rx",
      () => axios.post(`/api/customer-app/orders/${order.id}/prescription-refs`,
        { prescription_doctor_name: doctor, prescription_patient_name: patient }),
      () => `Prescription details recorded for ${order.reference} — view and accept it to lift the hold.`)
      .then((d) => { if (d) { setRxDoctorDraft(""); setRxPatientDraft(""); } });
  };

  // Move to Sale Invoice: fetch the prefill, stash it for the form,
  // open the retail invoice form. Nothing is saved and the order
  // stage does not change until staff save that invoice.
  const moveToInvoice = async () => {
    if (busy) return;
    setBusy("move");
    try {
      const { data } = await axios.post(
        `/api/customer-app/orders/${order.id}/invoice-prefill`, {});
      try {
        sessionStorage.setItem(
          `customer-order-prefill-${order.id}`, JSON.stringify(data));
      } catch { /* form re-fetches by query param */ }
      navigate(`/sale-invoices/create/retail?customer_order_id=${order.id}`);
    } catch (err) {
      apiErrorMessages(err, "Could not move this order to a sale invoice")
        .forEach((m) => toast.error(m));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="w-full max-w-none space-y-5">
      <div>
        <Link
          to="/online-orders"
          className="inline-flex items-center gap-1.5 text-sm font-bold text-emerald-800 dark:text-emerald-300 hover:underline"
        >
          <ArrowLeftIcon className="w-4 h-4" /> Back to Online Orders
        </Link>
      </div>
      <GlassCard className="p-5 sm:p-6 space-y-5">
        {loading || !order ? (
          <p className="text-base text-gray-600 dark:text-slate-400">Loading order…</p>
        ) : (
          <>
            {/* Header */}
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-2xl font-extrabold tracking-tight text-gray-900 dark:text-white">Order {order.reference}</h1>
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
                <p className="text-base text-gray-700 dark:text-slate-300 mt-2">
                  <span className="font-extrabold text-lg text-gray-900 dark:text-white">{order.customer?.name || "—"}</span>
                  {order.customer?.phone ? ` · ${order.customer.phone}` : ""}
                  {" · "}{fulfilmentLabel(order)} · {paymentLabel(order)}
                  {" · Received "}{formatDateTime(order.received_at || order.created_at)}
                </p>
                {(order.customer?.address || order.customer?.area
                  || order.customer?.address_label) && (
                  <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">
                    {order.customer.address_label && (
                      <span className="font-bold text-gray-800 dark:text-slate-200">
                        {order.customer.address_label}:{" "}
                      </span>
                    )}
                    {[order.customer.address, order.customer.area].filter(Boolean).join(" — ")}
                    {order.customer.maps_url && (
                      <>
                        {" "}
                        <a
                          href={order.customer.maps_url}
                          target="_blank" rel="noreferrer"
                          className="font-bold underline text-emerald-800 dark:text-emerald-300"
                        >
                          Open map pin in Google Maps
                        </a>
                        <span className="text-xs">
                          {" "}({Number(order.customer.address_lat).toFixed(5)},
                          {" "}{Number(order.customer.address_lng).toFixed(5)})
                        </span>
                      </>
                    )}
                  </p>
                )}
                {order.note && (
                  <p className="text-sm text-gray-600 dark:text-slate-400 mt-0.5">Customer note: {order.note}</p>
                )}
                {order.status === "rejected" && order.rejected_reason && (
                  <p className="text-sm text-rose-700 dark:text-rose-300 mt-0.5">Rejected: {order.rejected_reason}</p>
                )}
                {order.confirm_call_at && (
                  <p className="text-sm text-emerald-700 dark:text-emerald-300 mt-0.5">
                    <CheckCircleIcon className="inline w-4 h-4 align-text-bottom" />{" "}
                    Confirmation call logged {formatDateTime(order.confirm_call_at)}
                    {order.confirm_call_note ? ` — ${order.confirm_call_note}` : ""}
                  </p>
                )}
                {order.customer_received_at && (
                  <p className="text-sm font-bold text-emerald-800 dark:text-emerald-300 mt-0.5">
                    <CheckCircleIcon className="inline w-4 h-4 align-text-bottom" />{" "}
                    Customer confirmed received {formatDateTime(order.customer_received_at)}
                  </p>
                )}
                {order.sale_invoice && (
                  <p className="text-sm mt-1">
                    <Link
                      to={`/sale-invoices/${order.sale_invoice.id}`}
                      className="text-blue-700 dark:text-blue-300 hover:underline font-bold"
                    >
                      Invoice {order.sale_invoice.posted_number || `#${order.sale_invoice.id}`}
                    </Link>
                    <span className="text-gray-600 dark:text-slate-400">
                      {" "}— retail invoice created from this order
                      {orderTotals(order).invoiced
                        ? ` (${formatCurrency(orderTotals(order).invoiceTotal)})`
                        : order.sale_invoice.total !== null && order.sale_invoice.total !== undefined
                          ? ` (${formatCurrency(order.sale_invoice.total)})` : ""}.
                    </span>
                  </p>
                )}
              </div>
            </div>

            {/* Stage timeline — same stages the customer sees on mobile */}
            <div className="rounded-xl border border-gray-200 dark:border-slate-700 p-4" aria-label="Order stage">
              {["rejected", "cancelled"].includes(order.status) ? (
                <p className="text-base font-bold text-rose-700 dark:text-rose-300">
                  {statusLabel(order.status)}
                  {order.rejected_reason ? ` — ${order.rejected_reason}` : ""}
                </p>
              ) : (
                <ol className="flex flex-wrap items-start gap-y-3">
                  {orderTimeline(order).map((step, i, arr) => (
                    <li key={step.id} className="flex items-start">
                      <div className="flex flex-col items-center text-center w-36">
                        <span className={`flex items-center justify-center w-9 h-9 rounded-full border-2 text-sm font-extrabold ${
                          step.state === "done"
                            ? "bg-emerald-700 border-emerald-700 text-white"
                            : step.state === "current"
                              ? "border-emerald-700 text-emerald-800 dark:text-emerald-300 bg-emerald-500/10"
                              : "border-gray-400 dark:border-slate-500 text-gray-600 dark:text-slate-400"
                        }`}>
                          {step.state === "done"
                            ? <CheckCircleIcon className="w-5 h-5" /> : i + 1}
                        </span>
                        <span className={`mt-1.5 text-sm font-bold ${
                          step.state === "upcoming"
                            ? "text-gray-600 dark:text-slate-400"
                            : "text-gray-900 dark:text-white"}`}>
                          {step.label}
                        </span>
                        {step.at && (
                          <span className="text-xs text-gray-600 dark:text-slate-400">
                            {formatDateTime(step.at)}
                          </span>
                        )}
                      </div>
                      {i < arr.length - 1 && (
                        <span aria-hidden="true" className={`mt-4 h-0.5 w-8 sm:w-14 ${
                          step.state === "done" ? "bg-emerald-700" : "bg-gray-400 dark:bg-slate-500"}`} />
                      )}
                    </li>
                  ))}
                </ol>
              )}
              <p className="text-sm text-gray-600 dark:text-slate-400 mt-3">
                Every stage change is sent to the customer&apos;s phone automatically.
              </p>
            </div>

            {/* Primary next step */}
            {canManage && (canMove || order.status === "invoiced" || order.status === "dispatched") && (
              <div className="flex flex-wrap items-center gap-3 rounded-xl bg-emerald-700/5 dark:bg-emerald-500/10 border border-emerald-700/20 p-4">
                {canMove && (
                  <>
                    <button
                      type="button" disabled={busy !== null} onClick={moveToInvoice}
                      className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-emerald-800 hover:bg-emerald-900 disabled:opacity-60 text-white text-base font-extrabold"
                    >
                      <ReceiptsIcon className="w-5 h-5" />
                      {busy === "move" ? "Opening invoice…" : "Move to Sale Invoice"}
                      <ArrowRightIcon className="w-5 h-5" />
                    </button>
                    <span className="text-sm text-gray-700 dark:text-slate-300 max-w-xl">
                      Opens the sale invoice form with these products filled in.
                      Nothing is saved yet — add discount or change anything,
                      then save. Saving marks this order
                      {" "}<strong>Invoice Generated / Packed</strong> and notifies the customer.
                    </span>
                  </>
                )}
                {order.status === "invoiced" && order.fulfilment !== "pickup" && (
                  <>
                    <button
                      type="button" disabled={busy !== null}
                      onClick={() => transition("dispatched")}
                      className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-emerald-800 hover:bg-emerald-900 disabled:opacity-60 text-white text-base font-extrabold"
                    >
                      <TruckIcon className="w-5 h-5" />
                      {busy === "dispatched" ? "Working…" : "Mark Dispatched"}
                    </button>
                    <span className="text-sm text-gray-700 dark:text-slate-300">
                      Packed and invoiced. Mark dispatched when it leaves the pharmacy —
                      the customer&apos;s phone updates automatically.
                    </span>
                  </>
                )}
                {order.status === "invoiced" && order.fulfilment === "pickup" && (
                  <>
                    <button
                      type="button" disabled={busy !== null}
                      onClick={() => transition("delivered")}
                      className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-emerald-800 hover:bg-emerald-900 disabled:opacity-60 text-white text-base font-extrabold"
                    >
                      <CheckCircleIcon className="w-5 h-5" />
                      {busy === "delivered" ? "Working…" : "Mark Collected"}
                    </button>
                    <span className="text-sm text-gray-700 dark:text-slate-300">
                      Ready for pickup — mark collected when the customer takes it.
                    </span>
                  </>
                )}
                {order.status === "dispatched" && (
                  <>
                    <button
                      type="button" disabled={busy !== null}
                      onClick={() => transition("delivered")}
                      className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-emerald-800 hover:bg-emerald-900 disabled:opacity-60 text-white text-base font-extrabold"
                    >
                      <CheckCircleIcon className="w-5 h-5" />
                      {busy === "delivered" ? "Working…" : "Mark Delivered"}
                    </button>
                    <span className="text-sm text-gray-700 dark:text-slate-300">
                      Out for delivery — mark delivered when the customer receives it.
                    </span>
                  </>
                )}
              </div>
            )}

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
                    the hold (or Reject it with a reason). Typed doctor / patient
                    names alone cannot lift this hold.
                  </p>
                )}
                {canManage && !(order.prescription_files || []).length
                  && !(order.prescription_doctor_name && order.prescription_patient_name) && (
                  <div className="flex flex-wrap items-center gap-2">
                    <GlassInput
                      value={rxDoctorDraft}
                      onChange={(e) => setRxDoctorDraft(e.target.value)}
                      placeholder="Doctor name"
                      className="flex-1 min-w-[180px] text-sm"
                      aria-label="Doctor name"
                    />
                    <GlassInput
                      value={rxPatientDraft}
                      onChange={(e) => setRxPatientDraft(e.target.value)}
                      placeholder="Patient name"
                      className="flex-1 min-w-[180px] text-sm"
                      aria-label="Patient name"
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
              || (order.prescription_refs || []).length > 0
              || order.prescription_doctor_name
              || order.prescription_patient_name) && (
              <div className="rounded-xl border border-gray-200 dark:border-slate-700 p-3.5 space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="text-sm font-bold text-gray-900 dark:text-white">
                    Prescription
                    {(order.prescription_files || []).length > 0
                      ? ` files (${order.prescription_files.length})` : ""}
                  </h4>
                  {["pending_review", "reference_only"].includes(order.prescription_status) && (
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
                  {["reference_only", "details_only"].includes(order.prescription_evidence) && (
                    <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-slate-500/10 text-slate-700 dark:text-slate-300 border border-slate-500/30">
                      {order.prescription_evidence === "details_only"
                        ? "Doctor / patient details — no uploaded file"
                        : "Reference only — no uploaded file"}
                    </span>
                  )}
                </div>

                {(order.prescription_doctor_name || order.prescription_patient_name) && (
                  <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
                    <span><span className="font-bold">Doctor:</span>{" "}
                      {order.prescription_doctor_name || "—"}</span>
                    <span><span className="font-bold">Patient:</span>{" "}
                      {order.prescription_patient_name || "—"}</span>
                  </div>
                )}

                {(order.prescription_files || []).map((file) => (
                  <div key={file.index} className="space-y-2">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-semibold text-gray-800 dark:text-slate-200">
                        {file.file_name}
                      </span>
                      <span className="text-xs text-gray-600 dark:text-slate-400">
                        {file.is_pdf ? "PDF" : "Image"}
                        {file.size_bytes ? ` · ${Math.max(1, Math.round(file.size_bytes / 1024))} KB` : ""}
                        {file.uploaded_at ? ` · uploaded ${formatDateTime(file.uploaded_at)}` : ""}
                        {!file.available ? (file.download_error ? ` · ${file.download_error}` : " · downloading…") : ""}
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

                {canManage
                  && ((order.prescription_files || []).length > 0
                    || order.prescription_doctor_name
                    || (order.prescription_refs || []).length > 0)
                  && ["pending_review", "rejected", "reference_only"].includes(order.prescription_status)
                  && !["delivered", "rejected", "cancelled", "invoiced"].includes(order.status) && (
                  <div className="space-y-2 pt-1 border-t border-gray-200/80 dark:border-slate-700/80">
                    <div className="flex flex-wrap items-center gap-2">
                      {!(order.prescription_files || []).length && (
                        <GlassBtn
                          disabled={busy !== null}
                          onClick={() => viewPrescription(
                            (order.prescription_refs || [])[0] || "")}
                        >
                          <ViewIcon className="w-4 h-4" />
                          View prescription details
                        </GlassBtn>
                      )}
                      <GlassBtn
                        variant="primary"
                        disabled={busy !== null}
                        onClick={acceptPrescription}
                      >
                        <CheckCircleIcon className="w-4 h-4" />
                        {busy === "rx-accept" ? "Accepting…" : "Accept Prescription"}
                      </GlassBtn>
                      {(order.prescription_files || []).length > 0 && (
                      <GlassBtn
                        disabled={busy !== null}
                        onClick={() => setRxRejectOpen((v) => !v)}
                        className="text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/10"
                      >
                        Reject Prescription
                      </GlassBtn>
                      )}
                      <span className="text-xs text-gray-600 dark:text-slate-400">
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
                          className="text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/10"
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
                    Prescription details viewed — no uploaded file behind them.
                    This view has been audited. Check the original prescription
                    (doctor / patient names above), then Accept to lift the hold.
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
              <table className="w-full text-base">
                <thead>
                  <tr className="bg-gray-50/80 dark:bg-slate-800/70 border-b border-gray-200/80 dark:border-slate-700 text-left text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-slate-400">
                    <th className="px-4 py-3">Product</th>
                    <th className="px-4 py-3 text-right">Qty (Units)</th>
                    <th className="px-4 py-3 text-right">Unit Price</th>
                    <th className="px-4 py-3 text-right">Subtotal</th>
                    <th className="px-4 py-3">Desk Check</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-slate-800">
                  {(order.lines || []).map((l) => {
                    const warning = linePriceWarning(l);
                    const draft = lineDraft[l.id] || {};
                    const u = lineUnits(l);
                    return (
                      <tr key={l.id} className={l.line_state === "unavailable" ? "bg-gray-50 dark:bg-slate-800/40" : ""}>
                        <td className="px-4 py-3 align-top">
                          <div className="font-semibold text-gray-900 dark:text-white">
                            {l.product_name || `Product #${l.product_id}`}
                            {l.is_free ? (
                              <span className="ml-2 inline-block whitespace-nowrap px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30">
                                FREE{l.deal_title ? ` — ${l.deal_title}` : " — deal"}
                              </span>
                            ) : null}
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
                          <div className="text-sm text-gray-600 dark:text-slate-400">
                            {u.packNote ? `${u.packNote} units` : "Per unit"}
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
                        <td className="px-4 py-3 text-right align-top font-extrabold text-lg text-gray-900 dark:text-white">
                          {u.units}
                          <span className="text-sm font-semibold text-gray-600 dark:text-slate-400"> units</span>
                          {l.line_state === "reduced" && (
                            <div className="text-xs font-semibold text-amber-700 dark:text-amber-300">
                              reduced from {l.sell_kind === "pack" ? l.qty * Math.max(1, l.pack_size || 1) : l.qty}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right align-top text-gray-800 dark:text-slate-200 whitespace-nowrap">
                          {formatCurrency(u.unitPrice)}
                        </td>
                        <td className="px-4 py-3 text-right align-top font-extrabold text-gray-900 dark:text-white whitespace-nowrap">
                          {formatCurrency(u.subtotal)}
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
                                className="text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/10"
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
                      Items Subtotal
                    </td>
                    <td className="px-4 py-2 text-right font-semibold text-gray-900 dark:text-white">
                      {formatCurrency(order.confirmed_subtotal ?? order.subtotal)}
                    </td>
                    <td />
                  </tr>
                  {Number(order.deal_discount) > 0 && (
                    <tr>
                      <td colSpan={3} className="px-4 py-2 text-right font-semibold text-emerald-700 dark:text-emerald-300">
                        Deal discount
                        {(order.applied_deals || [])
                          .filter((d) => Number(d.discount_amount) > 0)
                          .map((d) => ` (${d.title})`).join("")}
                      </td>
                      <td className="px-4 py-2 text-right font-semibold text-emerald-700 dark:text-emerald-300">
                        −{formatCurrency(order.deal_discount)}
                      </td>
                      <td />
                    </tr>
                  )}
                  {Number(order.coupon_discount) > 0 && (
                    <tr>
                      <td colSpan={3} className="px-4 py-2 text-right font-semibold text-emerald-700 dark:text-emerald-300">
                        Coupon discount
                        {order.coupon_code ? ` (${order.coupon_code})` : ""}
                      </td>
                      <td className="px-4 py-2 text-right font-semibold text-emerald-700 dark:text-emerald-300">
                        −{formatCurrency(order.coupon_discount)}
                      </td>
                      <td />
                    </tr>
                  )}
                  {(Number(order.deal_discount) > 0
                    || Number(order.coupon_discount) > 0) && (
                    <tr>
                      <td colSpan={3} className="px-4 py-2 text-right font-semibold text-gray-600 dark:text-slate-400">
                        Payable after discounts
                      </td>
                      <td className="px-4 py-2 text-right font-semibold text-gray-900 dark:text-white">
                        {formatCurrency(order.payable_subtotal)}
                      </td>
                      <td />
                    </tr>
                  )}
                  <tr>
                    <td colSpan={3} className="px-4 py-2 text-right font-semibold text-gray-600 dark:text-slate-400">
                      Delivery fee
                    </td>
                    <td className="px-4 py-2 text-right font-semibold text-gray-900 dark:text-white">
                      {formatCurrency(order.delivery_fee)}
                    </td>
                    <td />
                  </tr>
                  {orderTotals(order).discountAmount > 0 && (
                    <tr>
                      <td colSpan={3} className="px-4 py-2 text-right font-semibold text-emerald-700 dark:text-emerald-300">
                        Invoice discount
                      </td>
                      <td className="px-4 py-2 text-right font-semibold text-emerald-700 dark:text-emerald-300">
                        −{formatCurrency(orderTotals(order).discountAmount)}
                      </td>
                      <td />
                    </tr>
                  )}
                  <tr className="border-t border-gray-200 dark:border-slate-700">
                    <td colSpan={3} className="px-4 py-3 text-right text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-slate-400">
                      {orderTotals(order).invoiced ? "Invoice Total" : "Total to Collect"}
                    </td>
                    <td className="px-4 py-3 text-right text-xl font-extrabold text-gray-900 dark:text-white">
                      {formatCurrency(orderTotals(order).displayTotal)}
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
                    className="text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/10"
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
                    className="text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/10"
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
                  {actions
                    .filter((target) => !["dispatched", "delivered"].includes(target))
                    .map((target) => (
                    <GlassBtn
                      key={target}
                      variant={target === "accepted" ? "primary" : "ghost"}
                      disabled={busy !== null}
                      onClick={() => transition(target)}
                      className={target === "rejected" || target === "cancelled"
                        ? "text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/10" : ""}
                    >
                      {busy === target ? "Working…" : ACTION_LABELS[target]}
                    </GlassBtn>
                  ))}
                  {prescriptionHold && (
                    <span className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                      Held — an accepted prescription is required to accept, pack or invoice this order.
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
                    className="text-rose-700 dark:text-rose-300 border-rose-500/30 hover:bg-rose-500/10"
                  >
                    {busy === "rejected" ? "Rejecting…" : "Reject Order"}
                  </GlassBtn>
                  <GlassBtn type="button" disabled={busy !== null} onClick={() => setRejectOpen(false)}>
                    Cancel
                  </GlassBtn>
                </div>
              </form>
            )}
            <p className="text-xs text-gray-600 dark:text-slate-400">
              {channelMeta("customer_app").label} order — retail prices. Booker (wholesale)
              orders are handled on the Bookers desk and can never be converted here.
            </p>
          </>
        )}
      </GlassCard>
    </div>
  );
}
