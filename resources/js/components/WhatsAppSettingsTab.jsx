// WhatsApp Settings tab (2026-12-12, Malik: "bring whatsapp connection
// setting to our sidebar whatsapp with two tabs one inbox other
// settings").
//
// This is a thin standalone host for the EXISTING connection settings
// component (components/settings/WhatsAppSetting.jsx — link/QR/pair
// code, agent start/stop/restart, Phone sync panel, old-messages
// sync). No logic is duplicated: the same component still renders in
// Settings → Document Sharing → WhatsApp Integration, and both places
// edit the same whatsapp_* settings fields.
//
// The host only supplies what DocumentSharingSetting used to supply:
// the settings form (GET /api/settings) and a Save button. Saving
// posts ONLY the whatsapp_* subset — POST /api/settings updates just
// the fields it receives (empty secret = unchanged), so nothing else
// in Settings can be clobbered from here.
//
// Permissions mirror the old location: setting.view to see the form,
// setting.update to edit/save it. The sync actions inside enforce
// whatsapp.manage server-side, exactly as before.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  ArrowDownOnSquareIcon,
  Cog6ToothIcon,
} from "@heroicons/react/24/outline";
import { usePermissions } from "@/api/usePermissions";
import WhatsAppSetting from "@/components/settings/WhatsAppSetting.jsx";

// The whatsapp_* fields WhatsAppSetting edits (same set Setting.jsx
// posts for this panel).
const WHATSAPP_FIELDS = [
  "whatsapp_enabled",
  "whatsapp_provider",
  "whatsapp_access_token",
  "whatsapp_phone_number_id",
  "whatsapp_business_account_id",
  "whatsapp_api_version",
  "whatsapp_api_url",
  "whatsapp_default_country_code",
  "whatsapp_template_name",
  "whatsapp_template_language",
  "whatsapp_auto_fallback",
  "whatsapp_media_retention_days",
];

export default function WhatsAppSettingsTab() {
  const { loading: permsLoading, has } = usePermissions();
  const canViewSettings = has("setting.view");
  const canUpdateSettings = has("setting.update");

  const [form, setForm] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [saving, setSaving] = useState(false);

  const loadSettings = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const { data } = await axios.get("/api/settings", { cache: false });
      setForm(data || {});
    } catch (err) {
      setLoadError(
        err?.response?.data?.message ||
          "Could not load WhatsApp settings. Check your connection and try again."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (permsLoading || !canViewSettings) return;
    loadSettings();
  }, [permsLoading, canViewSettings, loadSettings]);

  const handleSave = async () => {
    if (!form || saving) return;
    setSaving(true);
    try {
      const payload = {};
      for (const field of WHATSAPP_FIELDS) {
        if (form[field] === undefined) continue;
        if (field === "whatsapp_enabled" || field === "whatsapp_auto_fallback") {
          payload[field] =
            field === "whatsapp_auto_fallback"
              ? form[field] !== false && form[field] !== 0 && form[field] !== "0"
                ? "1"
                : "0"
              : form[field]
                ? "1"
                : "0";
        } else if (field === "whatsapp_media_retention_days") {
          payload[field] = String(form[field] ?? 90);
        } else {
          payload[field] = form[field] ?? "";
        }
      }
      const { data } = await axios.post("/api/settings", payload);
      // Server returns the full settings row (secrets masked) — adopt
      // it so the form shows exactly what was stored.
      if (data && typeof data === "object") setForm(data);
      toast.success("WhatsApp settings saved.");
    } catch (err) {
      toast.error(
        err?.response?.data?.message || "Could not save WhatsApp settings."
      );
    } finally {
      setSaving(false);
    }
  };

  if (!permsLoading && !canViewSettings) {
    return (
      <div className="max-w-xl mx-auto bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl p-6 text-center">
        <Cog6ToothIcon className="w-10 h-10 mx-auto text-gray-400" />
        <h2 className="mt-3 text-lg font-bold text-gray-900 dark:text-slate-100">
          WhatsApp settings
        </h2>
        <p className="mt-2 text-sm text-gray-600 dark:text-slate-300">
          You do not have permission to view settings (setting.view). Ask an
          admin to grant it — the inbox tab still works without it.
        </p>
      </div>
    );
  }

  if (loading || !form) {
    return (
      <div className="p-6 text-center text-sm text-gray-500 dark:text-slate-400">
        {loadError ? (
          <>
            <p>{loadError}</p>
            <button
              type="button"
              onClick={loadSettings}
              className="mt-3 h-9 px-3 text-xs font-semibold rounded-lg border border-gray-300 dark:border-slate-600 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 dark:hover:bg-slate-700"
            >
              Try again
            </button>
          </>
        ) : (
          "Loading WhatsApp settings…"
        )}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <WhatsAppSetting
        form={form}
        setForm={setForm}
        canUpdate={canUpdateSettings}
        disableInputs={!canUpdateSettings}
      />
      {canUpdateSettings && (
        <div className="flex items-center justify-end gap-3">
          <span className="text-xs text-gray-500 dark:text-slate-400">
            Saves the WhatsApp provider, country code, retention and
            fallback settings above. The same settings also live in
            Settings → Document Sharing.
          </span>
          <button
            type="button"
            onClick={handleSave}
            disabled={saving}
            className="px-4 py-2 rounded-xl text-xs font-semibold bg-[#008069] text-white hover:bg-[#006e5c] disabled:opacity-60 flex items-center gap-1.5 shadow-sm"
          >
            <ArrowDownOnSquareIcon className="w-4 h-4" />
            <span>{saving ? "Saving…" : "Save WhatsApp Settings"}</span>
          </button>
        </div>
      )}
    </div>
  );
}
