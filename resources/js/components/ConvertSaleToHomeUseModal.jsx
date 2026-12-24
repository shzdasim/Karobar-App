// "Make Personal / Home Use" — turn a sale bill that was really goods
// taken home / for staff into a Home Use (HU-) issue at cost. Shared by
// the Sale Invoice list (More menu) and the Sale Invoice Show page.
// The server preview is the truth for every money figure shown here;
// stock does not move (it already left the shelf on the sale).
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconRefresh as ArrowPathIcon, IconHome as HomeIcon, IconX as XMarkIcon } from "@tabler/icons-react";
import {
  TREATMENT_HINTS, formatRs, needsPin, normalizeConvertPreview,
} from "@/utils/homeUse.js";

const inputClass =
  "h-10 w-full rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 text-sm font-semibold text-gray-900 dark:text-slate-100";
const labelClass = "text-xs font-bold text-gray-700 dark:text-slate-200";
const GENERIC_NAMES = ["walk-in customer", "walk in customer", "n/a", "home"];

function loadErrorMessage(err, what) {
  if (err?.code === "ECONNABORTED") {
    return `This is taking too long. The shop computer may be busy — please tap Retry.`;
  }
  return err?.response?.data?.message || `Could not load ${what}. Please tap Retry.`;
}

export default function ConvertSaleToHomeUseModal({ open, invoice, onClose, onConverted }) {
  const [meta, setMeta] = useState(null);
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [personName, setPersonName] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [note, setNote] = useState("");
  const [pin, setPin] = useState("");
  const [pinRequired, setPinRequired] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const pinRef = useRef(null);
  const invoiceId = invoice?.id;

  const load = useCallback(async () => {
    if (!invoiceId) return;
    setLoading(true);
    setLoadError("");
    try {
      const [metaRes, previewRes] = await Promise.all([
        axios.get("/api/home-issues/meta", { cache: false, timeout: 20000 }),
        axios.get(`/api/sale-invoices/${invoiceId}/home-use-preview`,
          { cache: false, timeout: 20000 }),
      ]);
      setMeta(metaRes.data);
      const cats = metaRes.data?.categories || [];
      const family = cats.find((c) => c.code === "family_home") || cats[0];
      if (family) setCategoryId((prev) => prev || String(family.id));
      const normalized = normalizeConvertPreview(previewRes.data);
      setPreview(normalized);
      const customer = normalized.customerName
        || invoice?.customer?.name || invoice?.customer_name || "";
      if (customer && !GENERIC_NAMES.includes(String(customer).trim().toLowerCase())) {
        setPersonName((prev) => prev || customer);
      }
    } catch (err) {
      setLoadError(loadErrorMessage(err, "this bill's Home Use details"));
    } finally {
      setLoading(false);
    }
  }, [invoiceId, invoice]);

  useEffect(() => {
    if (!open) return;
    setMeta(null);
    setPreview(null);
    setCategoryId("");
    setPersonName("");
    setEmployeeId("");
    setNote("");
    setPin("");
    setPinRequired(false);
    setSaveError("");
    load();
  }, [open, load]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape" && !saving) onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose, saving]);

  const category = useMemo(
    () => (meta?.categories || []).find((c) => String(c.id) === String(categoryId)) || null,
    [meta, categoryId]);
  const isSalary = category?.accounting_treatment === "salary_advance";
  const showPin = pinRequired || Boolean(preview?.requiresPin)
    || needsPin(preview?.costTotal, meta?.pin_threshold, meta?.is_admin);

  const save = async () => {
    if (!categoryId) { setSaveError("Please choose a category."); return; }
    if (!personName.trim()) {
      setSaveError("Please write the person's name — who took these items?");
      return;
    }
    if (isSalary && !employeeId) {
      setSaveError("Please choose the employee whose salary this will be cut from.");
      return;
    }
    if (preview?.controlled && !note.trim()) {
      setSaveError("This bill has a controlled / prescription item, so a note is required.");
      return;
    }
    if (showPin && !/^\d{4}$/.test(pin)) {
      setSaveError("Please enter the 4-digit manager PIN.");
      pinRef.current?.focus();
      return;
    }
    setSaving(true);
    setSaveError("");
    try {
      const r = await axios.post(`/api/sale-invoices/${invoiceId}/convert-home-use`, {
        category_id: Number(categoryId),
        person_name: personName.trim(),
        employee_id: isSalary && employeeId ? Number(employeeId) : null,
        note: note.trim() || null,
        manager_pin: pin || null,
      });
      const huNumber = r.data?.home_issue?.posted_number || r.data?.home_use_number
        || r.data?.posted_number || "";
      toast.success(r.data?.message
        || `Done — this bill is now Personal / Home Use${huNumber ? ` (${huNumber})` : ""}. It is no longer a sale.`);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("cash-drawer-changed"));
      }
      onConverted?.(r.data);
      onClose?.();
    } catch (err) {
      const data = err?.response?.data;
      if (data?.requires_pin) {
        setPinRequired(true);
        setSaveError(data.message || "A manager PIN is needed for this amount. Please enter it and try again.");
        setTimeout(() => pinRef.current?.focus(), 50);
      } else {
        setSaveError(data?.message || "Could not make this bill Personal / Home Use. Nothing was changed — please try again.");
      }
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;
  const billNumber = preview?.invoiceNumber || invoice?.posted_number || `#${invoiceId || ""}`;

  return (
    <div className="fixed inset-0 z-[80] flex items-start justify-center overflow-y-auto bg-black/50 p-3 sm:p-6"
      role="dialog" aria-modal="true" aria-label="Make Personal / Home Use">
      <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-gray-200 dark:border-slate-700 p-4">
          <div className="flex items-center gap-2.5">
            <span className="p-2 rounded-xl bg-emerald-600 text-white"><HomeIcon className="w-5 h-5" /></span>
            <div>
              <h2 className="text-base font-black text-gray-900 dark:text-slate-100">
                Make Personal / Home Use
              </h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">
                Bill {billNumber} will stop being a sale. The items will be
                recorded at cost as taken for personal / home use.
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} disabled={saving} aria-label="Close"
            className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 text-gray-600 dark:text-slate-300 disabled:opacity-50">
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        <div className="space-y-4 p-4">
          {loading && (
            <p className="py-8 text-center text-sm font-semibold text-gray-500 dark:text-slate-400"
              role="status">
              Loading this bill's details…
            </p>
          )}

          {!loading && loadError && (
            <div className="rounded-xl border border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40 p-4 text-center">
              <p className="text-sm font-bold text-red-700 dark:text-red-300">{loadError}</p>
              <button type="button" onClick={load}
                className="mt-3 inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 text-sm font-black text-white">
                <ArrowPathIcon className="w-4 h-4" /> Retry
              </button>
            </div>
          )}

          {!loading && !loadError && preview && (
            <>
              <div className="rounded-xl border border-emerald-200 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/40 p-3">
                <p className="text-xs font-black uppercase tracking-wide text-emerald-800 dark:text-emerald-300">
                  Please check before you confirm
                </p>
                {preview.items.length > 0 ? (
                  <ul className="mt-2 space-y-1 text-sm text-gray-800 dark:text-slate-100">
                    {preview.items.map((item, i) => (
                      <li key={i} className="flex items-baseline justify-between gap-3">
                        <span className="min-w-0 truncate">
                          {item.name}
                          {item.quantity ? <span className="text-gray-500 dark:text-slate-400"> × {item.quantity}</span> : null}
                          {item.controlled && (
                            <span className="ml-1.5 px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 text-[10px] font-black">
                              controlled
                            </span>
                          )}
                        </span>
                        <span className="font-bold">{formatRs(item.cost)} <span className="font-normal text-gray-500 dark:text-slate-400">at cost</span></span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-2 text-sm text-gray-600 dark:text-slate-300">
                    No items were returned for this bill.
                  </p>
                )}
                <dl className="mt-3 space-y-1.5 border-t border-emerald-200 dark:border-emerald-900 pt-3 text-sm">
                  <div className="flex justify-between gap-3">
                    <dt className="text-gray-700 dark:text-slate-200">Items at cost (goes to Home Use)</dt>
                    <dd className="font-black text-gray-900 dark:text-slate-100">{formatRs(preview.costTotal)}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-gray-700 dark:text-slate-200">Bill total removed from sales</dt>
                    <dd className="font-black text-gray-900 dark:text-slate-100">{formatRs(preview.billTotal)}</dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-gray-700 dark:text-slate-200">Money to give back</dt>
                    <dd className="font-black text-gray-900 dark:text-slate-100">
                      {preview.moneyToReturn > 0 ? formatRs(preview.moneyToReturn) : "None"}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-gray-700 dark:text-slate-200">Udhar (outstanding) removed</dt>
                    <dd className="font-black text-gray-900 dark:text-slate-100">
                      {preview.outstandingRemoved > 0 ? formatRs(preview.outstandingRemoved) : "None"}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-3">
                    <dt className="text-gray-700 dark:text-slate-200">Stock</dt>
                    <dd className="font-black text-gray-900 dark:text-slate-100">No change — items stay out of stock</dd>
                  </div>
                </dl>
              </div>

              <div>
                <span className={labelClass}>Category *</span>
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {(meta?.categories || []).map((c) => (
                    <button key={c.id} type="button" onClick={() => setCategoryId(String(c.id))}
                      className={`px-3 py-1.5 rounded-full text-xs font-bold border ${
                        String(c.id) === String(categoryId)
                          ? "bg-emerald-600 border-emerald-600 text-white"
                          : "bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100"
                      }`}>
                      {c.name}
                    </button>
                  ))}
                  {!(meta?.categories || []).length && (
                    <p className="text-sm text-gray-500 dark:text-slate-400">
                      No categories found. Add one on the Home / Personal Use page first.
                    </p>
                  )}
                </div>
                {category && (
                  <p className="mt-1.5 text-[11px] text-gray-500 dark:text-slate-400">
                    {TREATMENT_HINTS[category.accounting_treatment] || category.treatment_label}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="block">
                  <span className={labelClass}>Person who took the items *</span>
                  <input className={`${inputClass} mt-1`} value={personName}
                    onChange={(e) => setPersonName(e.target.value)}
                    placeholder="e.g. Malik / Ammi / Ahmed (staff)"
                    list="convert-home-use-persons" />
                  <datalist id="convert-home-use-persons">
                    {(meta?.persons || []).map((p) => <option key={p} value={p} />)}
                  </datalist>
                </label>
                {isSalary && (
                  <label className="block">
                    <span className={labelClass}>Employee (cut from salary) *</span>
                    <select className={`${inputClass} mt-1`} value={employeeId}
                      onChange={(e) => {
                        setEmployeeId(e.target.value);
                        const emp = (meta?.employees || [])
                          .find((x) => String(x.id) === e.target.value);
                        if (emp && !personName.trim()) setPersonName(emp.name);
                      }}>
                      <option value="">Select employee…</option>
                      {(meta?.employees || []).map((e) => (
                        <option key={e.id} value={e.id}>{e.name}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>

              <label className="block">
                <span className={labelClass}>
                  Note{preview.controlled ? " * (required — controlled item in this bill)" : ""}
                </span>
                <input className={`${inputClass} mt-1`} value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder={preview.controlled
                    ? "Why was this taken? (required)"
                    : "Optional — why was this taken?"} />
              </label>

              {showPin && (
                <label className="block max-w-xs">
                  <span className={labelClass}>
                    Manager PIN{meta?.pin_threshold != null
                      ? ` (needed above ${formatRs(meta.pin_threshold)})` : ""}
                  </span>
                  <input ref={pinRef} type="password" inputMode="numeric" maxLength={4}
                    className={`${inputClass} mt-1 tracking-[0.5em]`} value={pin}
                    onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                    placeholder="••••" />
                </label>
              )}

              {saveError && (
                <p className="rounded-xl border border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40 px-3 py-2 text-sm font-bold text-red-700 dark:text-red-300"
                  role="alert">
                  {saveError}
                </p>
              )}
            </>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 border-t border-gray-200 dark:border-slate-700 pt-3">
            <button type="button" onClick={onClose} disabled={saving}
              className="px-4 py-2 rounded-xl border border-gray-300 dark:border-slate-600 text-sm font-bold text-gray-800 dark:text-slate-100 bg-white dark:bg-slate-800 disabled:opacity-50">
              Cancel
            </button>
            {!loadError && (
              <button type="button" onClick={save} disabled={saving || loading || !preview}
                className="px-5 py-2 rounded-xl bg-emerald-600 text-sm font-black text-white disabled:opacity-50">
                {saving ? "Saving…" : "Yes, Make Personal / Home Use"}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
