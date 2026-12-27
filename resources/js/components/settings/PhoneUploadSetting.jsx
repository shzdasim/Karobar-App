import React from "react";
import { Link } from "react-router-dom";
import { IconDeviceMobile as DeviceMobileIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "@/components/settings/PharmacyClinicalSetting.jsx";

// Settings → Phone Upload (Malik-approved design 2026-12-27):
// allow on/off + document approval policy. Purchase invoices
// always need approval, then OCR review — that never changes here.
export default function PhoneUploadSetting({ form, setForm, disableInputs }) {
  const on = Boolean(form.phone_upload_enabled);
  const direct = form.phone_upload_document_approval === "direct";
  return (
    <div data-phone-upload-setting className="rounded-[5px] border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex gap-2.5">
          <span className="p-2 rounded-[5px] bg-[#0e7490] text-white h-fit">
            <DeviceMobileIcon className="w-5 h-5" aria-hidden="true" />
          </span>
          <div>
            <h4 className="text-sm font-bold">Phone Upload</h4>
            <p className="text-xs text-gray-600 dark:text-slate-300">
              Connect a phone once with a QR code. While this computer is on,
              the phone can send purchase invoices, drug licences, NTN
              certificates and other documents to the Upload Inbox.
              Only Admin or Manager can connect a phone.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="text-xs font-bold">{on ? "On" : "Off"}</span>
          <ClinicalToggle
            checked={on}
            disabled={disableInputs}
            label="Allow Phone Upload"
            onChange={(v) => setForm((s) => ({ ...s, phone_upload_enabled: v }))}
          />
        </div>
      </div>

      <fieldset disabled={!on || disableInputs} className="space-y-2">
        <legend className="text-xs font-bold">
          Licence, NTN and other documents from phone
        </legend>
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <input
            type="radio"
            name="phone_upload_document_approval"
            checked={!direct}
            onChange={() => setForm((s) => ({
              ...s, phone_upload_document_approval: "approval",
            }))}
            className="mt-1"
          />
          <span>
            <b>Ask first (recommended)</b> — documents wait in Upload Inbox
            until someone approves them.
          </span>
        </label>
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <input
            type="radio"
            name="phone_upload_document_approval"
            checked={direct}
            onChange={() => setForm((s) => ({
              ...s, phone_upload_document_approval: "direct",
            }))}
            className="mt-1"
          />
          <span>
            <b>Save directly</b> — documents save at once and show in Upload
            Inbox as saved. Use only when the counter phone is fully trusted.
          </span>
        </label>
        <p className="text-xs text-gray-500">
          Purchase invoices always wait for approval, then open OCR review.
          Nothing from a phone is ever saved as a purchase invoice by itself.
        </p>
      </fieldset>

      <p className="text-xs text-gray-600 dark:text-slate-300">
        Connect phones and approve uploads from{" "}
        <Link to="/phone-upload" className="underline font-semibold">Phone Upload</Link>
        {" "}in the sidebar (Tools). A phone stays connected until this
        computer restarts, or Admin/Manager disconnects it.
      </p>
    </div>
  );
}
