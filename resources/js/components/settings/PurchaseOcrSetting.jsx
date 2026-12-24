import React from "react";
import { IconFileSearch as DocumentMagnifyingGlassIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";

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
      <p className="text-xs text-gray-500">
        {on
          ? "When ON: a Scan Invoice button appears on the New Purchase Invoice page."
          : "When OFF (default): the purchase invoice page remains unchanged, with no Scan Invoice button."}
      </p>
    </div>
  );
}
