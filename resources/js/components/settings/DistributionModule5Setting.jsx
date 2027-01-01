import React from "react";
import { Link } from "react-router-dom";
import {
  IconBrandWhatsapp as WhatsAppIcon,
  IconLanguage as LanguageIcon,
  IconKey as KeyIcon,
} from "@tabler/icons-react";

// Settings → Distribution (Module 5): WhatsApp request contact for
// the paid add-on (blank by default — no hardcoded number or price;
// price is confirmed on WhatsApp) and Help & Training language.
export default function DistributionModule5Setting({ form, setForm, disableInputs }) {
  const set = (key, value) => setForm((s) => ({ ...s, [key]: value }));
  const inputCls = "g-input w-full py-2 text-sm";
  const labelCls = "block text-sm font-medium mb-1";
  const hintCls = "text-xs text-gray-500 dark:text-slate-400 mt-1";
  return (
    <div className="settings-block">
      <div className="settings-block-heading">
        <div className="flex items-center gap-3 min-w-0">
          <div className="settings-block-icon"><KeyIcon /></div>
          <div className="min-w-0">
            <h2 className="settings-block-title">Distribution Add-on, Trial &amp; Help</h2>
            <p className="settings-block-note">
              Add-on status, trial and licence key live in{" "}
              <Link className="underline font-medium" to="/settings?tab=license">
                Settings → License
              </Link>. Trial is 30 days with your own data and no sample data —
              nothing is pre-loaded, ever.
            </p>
          </div>
        </div>
      </div>
      <div className="settings-body grid gap-4 md:grid-cols-2">
        <div>
          <label className={labelCls} htmlFor="distribution-request-whatsapp-number">
            <WhatsAppIcon className="inline w-4 h-4" /> WhatsApp number for add-on requests
          </label>
          <input id="distribution-request-whatsapp-number" className={inputCls}
            disabled={disableInputs}
            value={form.distribution_request_whatsapp_number || ""}
            onChange={(e) => set("distribution_request_whatsapp_number", e.target.value)}
            placeholder="Blank = hide the WhatsApp request button" />
          <p className={hintCls}>
            The Request button on the License tab opens WhatsApp to this number.
            No price is shown in the app — price is confirmed on WhatsApp.
          </p>
        </div>
        <div>
          <label className={labelCls} htmlFor="distribution-help-language">
            <LanguageIcon className="inline w-4 h-4" /> Help &amp; Training language
          </label>
          <select id="distribution-help-language" className={inputCls}
            disabled={disableInputs}
            value={form.distribution_help_language || "english"}
            onChange={(e) => set("distribution_help_language", e.target.value)}>
            <option value="english">English</option>
            <option value="urdu">اردو (Urdu)</option>
          </select>
          <p className={hintCls}>Staff can still switch English/اردو on the Help page itself.</p>
        </div>
        <div className="md:col-span-2">
          <label className={labelCls} htmlFor="distribution-request-whatsapp-message">
            WhatsApp request message
          </label>
          <textarea id="distribution-request-whatsapp-message" className={inputCls}
            rows={2} disabled={disableInputs}
            value={form.distribution_request_whatsapp_message || ""}
            onChange={(e) => set("distribution_request_whatsapp_message", e.target.value)}
            placeholder="Blank = standard message with shop name and licence reference (no price)" />
        </div>
      </div>
    </div>
  );
}
