// Global expiry warning days — moved from the Batches & Expiry page
// modal into Settings -> Products & Pharmacy (Malik, 2026-12-27).
// Same API (PUT /api/batch-expiry/global-warning, 1–3650 days) and
// same meaning: products without their own override warn this many
// days before expiry. Per-product overrides stay on the product /
// Batches & Expiry screens (record data, not a global setting).
import { useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";

export default function ExpiryWarningSetting({ disableInputs = false }) {
  const [days, setDays] = useState(90);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    axios.get("/api/settings")
      .then(({ data }) => {
        const v = Number(data?.expiry_warning_days);
        if (Number.isFinite(v) && v > 0) setDays(v);
      })
      .catch(() => {})
      .finally(() => setLoaded(true));
  }, []);

  const save = async () => {
    const val = parseInt(days, 10);
    if (Number.isNaN(val) || val < 1 || val > 3650) {
      toast.error("Please enter a valid number of days between 1 and 3650.");
      return;
    }
    setSaving(true);
    try {
      await axios.put("/api/batch-expiry/global-warning", { expiry_warning_days: val });
      toast.success("Global expiry warning window updated!");
      window.dispatchEvent(new CustomEvent("notifications-changed"));
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to update global warning window.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-block" data-expiry-warning-setting>
      <div className="settings-block-heading">
        <div className="flex items-center gap-3 min-w-0">
          <div className="min-w-0">
            <h2 className="settings-block-title">Expiry Warning Days</h2>
            <p className="settings-block-note">
              Warn this many days before a batch expires. Products with their
              own warning days keep theirs.
            </p>
          </div>
        </div>
      </div>
      <div className="settings-body flex flex-wrap items-end gap-3">
        <label className="settings-field">
          <span className="settings-label" htmlFor="expiry-warning-days">
            Global expiry warning days
          </span>
          <input
            id="expiry-warning-days"
            name="expiry_warning_days"
            type="number"
            min={1}
            max={3650}
            value={days}
            disabled={disableInputs || !loaded}
            onChange={(e) => setDays(e.target.value)}
          />
        </label>
        <button
          type="button"
          onClick={save}
          disabled={disableInputs || saving || !loaded}
          className="products-action products-action-primary theme-btn-primary"
        >
          {saving ? "Saving…" : "Save Expiry Warning"}
        </button>
      </div>
    </div>
  );
}
