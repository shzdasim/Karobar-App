// Quick Home / Personal Use issue modal — used from POS top bar,
// product row action and the Home Use page. Stock leaves at cost to
// the category's accounting treatment; never a sale.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { HomeIcon, MagnifyingGlassIcon, TrashIcon, XMarkIcon } from "@heroicons/react/24/solid";
import { TREATMENT_HINTS, formatRs, lineCostEstimate, lineUnits, needsPin } from "@/utils/homeUse.js";

const inputClass =
  "h-10 w-full rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-3 text-sm font-semibold text-gray-900 dark:text-slate-100";
const labelClass = "text-xs font-bold text-gray-700 dark:text-slate-200";

export default function HomeUseQuickIssue({ open, onClose, initialProduct = null, onSaved }) {
  const [meta, setMeta] = useState(null);
  const [categoryId, setCategoryId] = useState("");
  const [personName, setPersonName] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [note, setNote] = useState("");
  const [pin, setPin] = useState("");
  const [lines, setLines] = useState([]);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState([]);
  const [saving, setSaving] = useState(false);
  const [pinRequired, setPinRequired] = useState(false);
  const searchTimer = useRef(null);

  const reset = useCallback(() => {
    setPersonName("");
    setEmployeeId("");
    setNote("");
    setPin("");
    setQuery("");
    setResults([]);
    setPinRequired(false);
    setLines(initialProduct
      ? [{ product: initialProduct, pack_qty: 1, unit_qty: 0 }]
      : []);
  }, [initialProduct]);

  useEffect(() => {
    if (!open) return;
    reset();
    axios.get("/api/home-issues/meta", { cache: false })
      .then((r) => {
        setMeta(r.data);
        const cats = r.data?.categories || [];
        const family = cats.find((c) => c.code === "family_home") || cats[0];
        if (family) setCategoryId(String(family.id));
      })
      .catch((err) => toast.error(err?.response?.data?.message || "Could not load home use categories"));
  }, [open, reset]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const category = useMemo(
    () => (meta?.categories || []).find((c) => String(c.id) === String(categoryId)) || null,
    [meta, categoryId]);
  const totalCost = useMemo(
    () => Math.round(lines.reduce((s, l) => s + lineCostEstimate(l), 0) * 100) / 100,
    [lines]);
  const showPin = pinRequired || needsPin(totalCost, meta?.pin_threshold, meta?.is_admin);

  const search = (term) => {
    setQuery(term);
    if (searchTimer.current) clearTimeout(searchTimer.current);
    if (!term.trim()) { setResults([]); return; }
    searchTimer.current = setTimeout(async () => {
      try {
        const r = await axios.get("/api/products/search", { params: { q: term.trim(), limit: 20 } });
        setResults(Array.isArray(r.data) ? r.data : []);
      } catch { setResults([]); }
    }, 220);
  };

  const addProduct = (product) => {
    setLines((prev) => {
      const existing = prev.find((l) => Number(l.product.id) === Number(product.id));
      if (existing) {
        return prev.map((l) => (Number(l.product.id) === Number(product.id)
          ? { ...l, pack_qty: (Number(l.pack_qty) || 0) + 1 } : l));
      }
      return [...prev, { product, pack_qty: 1, unit_qty: 0 }];
    });
    setQuery("");
    setResults([]);
  };

  const save = async () => {
    if (!personName.trim()) { toast.error("Person name is required — who is taking the items?"); return; }
    if (!lines.length) { toast.error("Add at least one item."); return; }
    if (category?.accounting_treatment === "salary_advance" && !employeeId) {
      toast.error("Select the employee for salary deduction.");
      return;
    }
    setSaving(true);
    try {
      const r = await axios.post("/api/home-issues", {
        category_id: categoryId ? Number(categoryId) : null,
        person_name: personName.trim(),
        employee_id: employeeId ? Number(employeeId) : null,
        note: note.trim() || null,
        manager_pin: pin || null,
        items: lines.map((l) => ({
          product_id: Number(l.product.id),
          pack_qty: Number(l.pack_qty) || 0,
          unit_qty: Number(l.unit_qty) || 0,
        })),
      }, { headers: { "Idempotency-Key": `home-use-${Date.now()}-${Math.random().toString(36).slice(2, 10)}` } });
      toast.success(`${r.data.posted_number} saved — ${formatRs(r.data.total_cost)} at cost to ${r.data.category_name}`);
      onSaved?.(r.data);
      onClose?.();
    } catch (err) {
      const data = err?.response?.data;
      if (data?.requires_pin) setPinRequired(true);
      toast.error(data?.message || "Could not save home use issue");
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-[80] flex items-start justify-center overflow-y-auto bg-black/50 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label="Home / Personal Use issue">
      <div className="w-full max-w-2xl rounded-2xl bg-white dark:bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-gray-200 dark:border-slate-700 p-4">
          <div className="flex items-center gap-2.5">
            <span className="p-2 rounded-xl bg-emerald-600 text-white"><HomeIcon className="w-5 h-5" /></span>
            <div>
              <h2 className="text-base font-black text-gray-900 dark:text-slate-100">Home / Personal Use</h2>
              <p className="text-xs text-gray-500 dark:text-slate-400">Stock out at cost — not a sale, no customer bill.</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-slate-800 text-gray-600 dark:text-slate-300">
            <XMarkIcon className="w-5 h-5" />
          </button>
        </div>

        <div className="space-y-4 p-4">
          <div>
            <span className={labelClass}>Category</span>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {(meta?.categories || []).map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setCategoryId(String(c.id))}
                  className={`px-3 py-1.5 rounded-full text-xs font-bold border ${
                    String(c.id) === String(categoryId)
                      ? "bg-emerald-600 border-emerald-600 text-white"
                      : "bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100"
                  }`}
                >
                  {c.name}
                </button>
              ))}
            </div>
            {category && (
              <p className="mt-1.5 text-[11px] text-gray-500 dark:text-slate-400">
                {TREATMENT_HINTS[category.accounting_treatment] || category.treatment_label}
              </p>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className={labelClass}>Person *</span>
              <input
                className={`${inputClass} mt-1`}
                value={personName}
                onChange={(e) => setPersonName(e.target.value)}
                placeholder="e.g. Malik / Ammi / Ahmed (staff)"
                list="home-use-persons"
              />
              <datalist id="home-use-persons">
                {(meta?.persons || []).map((p) => <option key={p} value={p} />)}
              </datalist>
            </label>
            {category?.accounting_treatment === "salary_advance" && (
              <label className="block">
                <span className={labelClass}>Employee (salary deduct) *</span>
                <select
                  className={`${inputClass} mt-1`}
                  value={employeeId}
                  onChange={(e) => {
                    setEmployeeId(e.target.value);
                    const emp = (meta?.employees || []).find((x) => String(x.id) === e.target.value);
                    if (emp && !personName.trim()) setPersonName(emp.name);
                  }}
                >
                  <option value="">Select employee…</option>
                  {(meta?.employees || []).map((e) => (
                    <option key={e.id} value={e.id}>{e.name}</option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <div className="relative">
            <span className={labelClass}>Add item (scan or search)</span>
            <div className="relative mt-1">
              <MagnifyingGlassIcon className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
              <input
                className={`${inputClass} pl-9`}
                value={query}
                onChange={(e) => search(e.target.value)}
                placeholder="Product name or barcode…"
              />
            </div>
            {results.length > 0 && (
              <div className="absolute z-10 mt-1 w-full max-h-64 overflow-y-auto rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-xl">
                {results.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => addProduct(p)}
                    className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-emerald-50 dark:hover:bg-slate-800"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-bold text-gray-900 dark:text-slate-100">{p.name}</span>
                      <span className="block text-[11px] text-gray-500 dark:text-slate-400">
                        Stock {p.quantity ?? 0} units · pack of {p.pack_size || 1}
                      </span>
                    </span>
                    <span className="text-xs font-bold text-gray-600 dark:text-slate-300">{formatRs(p.unit_sale_price)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {lines.length > 0 && (
            <div className="overflow-x-auto rounded-xl border border-gray-200 dark:border-slate-700">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-gray-50 dark:bg-slate-800 text-left text-[11px] uppercase tracking-wide text-gray-500 dark:text-slate-400">
                    <th className="px-3 py-2">Item</th>
                    <th className="px-2 py-2 w-24">Packs</th>
                    <th className="px-2 py-2 w-24">Units</th>
                    <th className="px-2 py-2 text-right">Cost</th>
                    <th className="px-2 py-2 w-10" />
                  </tr>
                </thead>
                <tbody>
                  {lines.map((line, idx) => (
                    <tr key={`${line.product.id}-${idx}`} className="border-t border-gray-100 dark:border-slate-800">
                      <td className="px-3 py-2">
                        <span className="block font-bold text-gray-900 dark:text-slate-100">{line.product.name}</span>
                        <span className="block text-[11px] text-gray-500 dark:text-slate-400">
                          {lineUnits(line, line.product.pack_size)} units · stock {line.product.quantity ?? "—"}
                        </span>
                      </td>
                      <td className="px-2 py-2">
                        <input type="number" min="0" step="1" value={line.pack_qty}
                          onChange={(e) => setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, pack_qty: e.target.value } : l)))}
                          className="h-9 w-full rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 text-sm font-semibold text-gray-900 dark:text-slate-100" />
                      </td>
                      <td className="px-2 py-2">
                        <input type="number" min="0" step="1" value={line.unit_qty}
                          onChange={(e) => setLines((prev) => prev.map((l, i) => (i === idx ? { ...l, unit_qty: e.target.value } : l)))}
                          className="h-9 w-full rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 px-2 text-sm font-semibold text-gray-900 dark:text-slate-100" />
                      </td>
                      <td className="px-2 py-2 text-right font-bold text-gray-900 dark:text-slate-100">
                        {formatRs(lineCostEstimate(line))}
                      </td>
                      <td className="px-2 py-2">
                        <button type="button" aria-label="Remove item"
                          onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1.5 rounded-lg text-red-600 hover:bg-red-50 dark:hover:bg-red-950">
                          <TrashIcon className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <label className="block">
            <span className={labelClass}>Note</span>
            <input
              className={`${inputClass} mt-1`}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Optional — required for controlled/prescription items"
            />
          </label>

          {showPin && (
            <label className="block max-w-xs">
              <span className={labelClass}>Manager PIN (above {formatRs(meta?.pin_threshold ?? 2000)})</span>
              <input
                type="password"
                inputMode="numeric"
                maxLength={4}
                className={`${inputClass} mt-1 tracking-[0.5em]`}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
                placeholder="••••"
              />
            </label>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-200 dark:border-slate-700 pt-3">
            <p className="text-sm text-gray-600 dark:text-slate-300">
              Total at cost: <span className="font-black text-gray-900 dark:text-slate-100">{formatRs(totalCost)}</span>
            </p>
            <div className="flex gap-2">
              <button type="button" onClick={onClose}
                className="px-4 py-2 rounded-xl border border-gray-300 dark:border-slate-600 text-sm font-bold text-gray-800 dark:text-slate-100 bg-white dark:bg-slate-800">
                Cancel
              </button>
              <button type="button" onClick={save} disabled={saving}
                className="px-5 py-2 rounded-xl bg-emerald-600 text-sm font-black text-white disabled:opacity-50">
                {saving ? "Saving…" : "Save Home Issue"}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
