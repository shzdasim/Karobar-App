import React, { useEffect, useState } from "react";
import axios from "axios";
import { IconFileSearch as DocumentMagnifyingGlassIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";


function SmartOcrHelp({ form, setForm, disableInputs }) {
  const on = Boolean(form.smart_ocr_enabled);
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => axios.get("/api/purchase-ocr/smart-status", { cache: false })
    .then(({ data }) => setSt(data)).catch(() => setSt(null));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!st?.downloading) return undefined;
    const id = setInterval(load, 2000);
    return () => clearInterval(id);
  }, [st?.downloading]);
  const gb = st ? (st.download_bytes / 1e9).toFixed(2) : "1.43";
  const pct = st?.downloading && st.download_bytes
    ? Math.min(100, Math.round((st.download_received / st.download_bytes) * 100)) : 0;
  const act = async (fn) => { setBusy(true); try { await fn(); await load(); } catch (_) { await load(); } setBusy(false); };
  return (
    <div data-smart-ocr-setting className="rounded-xl border border-gray-200 dark:border-slate-700 p-3 space-y-2">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h4 className="text-xs font-bold">Smart OCR help (optional AI)</h4>
          <p className="text-xs text-gray-600 dark:text-slate-300">
            Only for difficult invoices whose rows do not add up to the printed
            total. Runs on this computer, then stops completely — no RAM stays
            used. Needs 8 GB RAM minimum (16 GB recommended).
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs font-bold">{on ? "On" : "Off"}</span>
          <ClinicalToggle checked={on} disabled={disableInputs}
            label="Enable Smart OCR help"
            onChange={(v) => setForm((s) => ({ ...s, smart_ocr_enabled: v }))} />
        </div>
      </div>
      {st && !st.ram_ok && <p className="text-xs text-amber-700 dark:text-amber-300">{st.ram_reason}</p>}
      {st && !st.sidecar_present && (
        <p className="text-xs text-amber-700 dark:text-amber-300">
          Smart OCR reader comes with the full app update. Downloading the model now is still fine.
        </p>)}
      {st?.download_error && <p className="text-xs text-red-600">{st.download_error}</p>}
      <div className="flex items-center gap-2 flex-wrap">
        {st?.model_present ? (
          <>
            <span className="text-xs font-semibold text-teal-700 dark:text-teal-300">Model downloaded — ready</span>
            <button type="button" disabled={busy || disableInputs}
              className="text-xs font-semibold rounded-lg border border-gray-300 dark:border-slate-600 px-2.5 py-1"
              onClick={() => act(() => axios.delete("/api/purchase-ocr/smart-model"))}>
              Remove model
            </button>
          </>
        ) : st?.downloading ? (
          <span className="text-xs font-semibold">Downloading… {pct}% of {gb} GB</span>
        ) : (
          <button type="button" disabled={busy || disableInputs}
            className="text-xs font-semibold rounded-lg bg-teal-700 text-white px-2.5 py-1"
            onClick={() => act(() => axios.post("/api/purchase-ocr/smart-download"))}>
            Download model ({gb} GB, one time)
          </button>
        )}
        <span className="text-xs text-gray-500">Free, offline after download. Remove any time to reclaim space.</span>
      </div>
    </div>
  );
}

export default function PurchaseOcrSetting({ form, setForm, disableInputs }) {
  const on = Boolean(form.purchase_ocr_enabled);
  return (
    <div data-purchase-ocr-setting className="rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex gap-2.5">
          <span className="p-2 rounded-xl bg-teal-700 text-white">
            <DocumentMagnifyingGlassIcon className="w-5 h-5" />
          </span>
          <div>
            <h3 className="text-sm font-bold">Purchase Invoice Scanning</h3>
            <p className="text-xs text-gray-600 dark:text-slate-300">
              On the New Purchase Invoice page, select <b>Scan Invoice</b> to add a
              supplier invoice photo or PDF, or scan a QR code with your phone. Review
              every row before the details are added to the form.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs font-bold">{on ? "On" : "Off"}</span>
          <ClinicalToggle
            checked={on}
            disabled={disableInputs}
            label="Enable purchase invoice scanning"
            onChange={(v) => setForm((s) => ({ ...s, purchase_ocr_enabled: v }))}
          />
        </div>
      </div>
      <ul className="text-xs text-gray-600 dark:text-slate-300 list-disc pl-5 space-y-1">
        <li><b>Nothing is saved automatically:</b> scanning fills the form only after your review. You still press Save yourself.</li>
        <li><b>Sale price is never changed:</b> if the invoice MRP suggests a sale-price change, the row is only flagged “Sale price check” for you to decide.</li>
        <li><b>Works offline:</b> invoices are read on this computer. No paid service or internet connection is required, and invoice photos are not sent anywhere.</li>
        <li>Invoice items are matched to your existing products only. New products are never created automatically.</li>
      </ul>
      <SmartOcrHelp form={form} setForm={setForm} disableInputs={disableInputs} />
      <p className="text-xs text-gray-500">
        {on
          ? "When ON: a Scan Invoice button appears on the New Purchase Invoice page."
          : "When OFF (default): the purchase invoice page remains unchanged, with no Scan Invoice button."}
      </p>
    </div>
  );
}
