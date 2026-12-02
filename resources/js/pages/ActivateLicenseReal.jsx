import { useEffect, useState } from "react";
import { useNavigate, Link } from "react-router-dom";
import axios from "axios";
import { useAuth } from "@/context/AuthContext.jsx";
import { useLicense } from "@/context/LicenseContext.jsx";
import { getLastVisitedPath } from "@/utils/lastVisitedPage.js";

// License activation page — REAL status version (Phase C feature 12).
// NEW FILE: replaces resources/js/pages/ActivateLicense.jsx once the
// coordinator swaps the route import in resources/js/routes/index.jsx.
// Do not edit the old file; this one is the replacement.
//
// Differences vs the old stub page:
//   * Shows the TRUE status from GET /api/license/status: valid / pending
//     verification / invalid / expired / none — a pending key is NEVER
//     shown as licensed and never redirects away.
//   * Shows the MASKED key only (the API never returns the full key),
//     the tier + module list from the stored payload, seats, expiry and
//     how the key was verified (offline signature / license server / pending).
//   * Adds a deactivate form with password confirmation (mirrors .NET
//     LicenseController.Deactivate).
//   * NO machine ID: this Node build does not bind licenses to hardware
//     (see server/src/routes/license.js header).

const STATUS_META = {
  valid: { label: "Licensed", cls: "text-green-700 dark:text-emerald-400" },
  pending: { label: "Pending verification", cls: "text-amber-700 dark:text-amber-400" },
  invalid: { label: "Not Licensed", cls: "text-red-700 dark:text-rose-400" },
  expired: { label: "Expired", cls: "text-red-700 dark:text-rose-400" },
  none: { label: "No License", cls: "text-red-700 dark:text-rose-400" },
};

export default function ActivateLicenseReal() {
  const nav = useNavigate();
  const { refresh } = useLicense();
  const { logout } = useAuth();

  const [key, setKey] = useState("");
  const [password, setPassword] = useState("");
  const [status, setStatus] = useState(null);
  const [busy, setBusy] = useState(false);
  const [deactivating, setDeactivating] = useState(false);
  const [msg, setMsg] = useState(null);
  const [err, setErr] = useState(null);

  const loadStatus = async () => {
    try {
      const { data } = await axios.get("/api/license/status");
      setStatus(data);
      // Only a VERIFIED license unlocks navigation (pending never does).
      if (data?.valid) {
        await refresh();
        nav(getLastVisitedPath(), { replace: true });
      }
    } catch (e) {
      setStatus({ valid: false, status: "none", reason: "Unable to fetch status" });
    }
  };

  useEffect(() => { loadStatus(); }, []);

  const onActivate = async (e) => {
    e.preventDefault();
    setBusy(true);
    setMsg(null);
    setErr(null);
    try {
      const { data } = await axios.post("/api/license/activate", { license_key: key.trim() });
      await loadStatus();
      if (data?.status === "valid" && data?.ok) {
        setMsg("License activated successfully.");
        await refresh();
        nav(getLastVisitedPath(), { replace: true });
      } else if (data?.status === "pending") {
        setMsg(data?.reason || "Key recorded as pending verification — it is not active yet.");
      } else {
        setErr(data?.reason || "Activation failed");
      }
    } catch (error) {
      const data = error?.response?.data;
      if (data?.status === "pending") {
        setMsg(data?.reason || "Key recorded as pending verification — it is not active yet.");
        await loadStatus();
      } else {
        setErr(data?.reason || error?.message || "Activation failed");
      }
    } finally {
      setBusy(false);
    }
  };

  const onDeactivate = async (e) => {
    e.preventDefault();
    if (!window.confirm("Deactivate and remove the current license?")) return;
    setDeactivating(true);
    setMsg(null);
    setErr(null);
    try {
      await axios.post("/api/license/deactivate", { password });
      setPassword("");
      setMsg("License deactivated.");
      await refresh();
      await loadStatus();
    } catch (error) {
      setErr(error?.response?.data?.errors?.password?.[0] || error?.response?.data?.reason || error?.message || "Deactivation failed");
    } finally {
      setDeactivating(false);
    }
  };

  const expiresText = (() => {
    const ts = status?.expires_at_unix ?? status?.payload?.exp;
    if (ts) {
      const d = new Date(Number(ts) * 1000);
      if (!isNaN(d)) return d.toLocaleString();
    }
    if (status?.expires_at) {
      const d = new Date(status.expires_at);
      if (!isNaN(d)) return d.toLocaleString();
    }
    return null;
  })();

  const meta = STATUS_META[status?.status] || STATUS_META.none;
  const moduleEntries = (status?.modules || []).map((m) => ({
    key: m,
    label: status?.modules_catalog?.[m]?.label || m,
    description: status?.modules_catalog?.[m]?.description || "",
  }));

  return (
    <div className="max-w-2xl mx-auto p-4 sm:p-6 text-gray-900 dark:text-slate-100">
      <h1 className="text-2xl font-semibold mb-2">Activate License</h1>
      <p className="text-sm text-gray-600 dark:text-slate-400 mb-6">
        Paste the license key below. Signed KRBL. keys are verified on this
        machine; other keys are checked against the license server when one is
        configured, otherwise they are recorded as pending verification.
      </p>

      <div className="mb-6 border border-gray-200 dark:border-slate-700 rounded-xl p-4 bg-gray-50 dark:bg-slate-800/70">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-medium">
            Status: <span className={meta.cls}>{meta.label}</span>
          </div>
          {status?.reason && <div className="text-xs text-gray-500 dark:text-slate-400">Reason: {status.reason}</div>}
        </div>

        <div className="mt-3 text-sm space-y-1">
          {status?.license_key_masked && (
            <div className="break-all font-mono">
              <span className="font-sans font-medium">License key:</span> {status.license_key_masked}
            </div>
          )}
          {status?.tier_label && (
            <div><span className="font-medium">Tier:</span> {status.tier_label}{status?.seats ? ` (${status.seats} seat${status.seats === 1 ? "" : "s"})` : ""}</div>
          )}
          {status?.verified_via && (
            <div><span className="font-medium">Verified via:</span> {status.verified_via === "offline-signature" ? "Offline signature" : status.verified_via === "license-server" ? "License server" : "Not verified yet"}</div>
          )}
          {expiresText && <div><span className="font-medium">Expires:</span> {expiresText}</div>}
          {status?.activated_at && <div><span className="font-medium">Activated:</span> {new Date(status.activated_at).toLocaleString()}</div>}
          <div className="text-xs text-gray-500 dark:text-slate-400">This build does not bind licenses to a machine ID.</div>
        </div>

        {moduleEntries.length > 0 && (
          <div className="mt-3">
            <div className="font-medium text-sm mb-1">Included modules</div>
            <ul className="list-disc list-inside text-sm text-gray-700 dark:text-slate-300">
              {moduleEntries.map((m) => (
                <li key={m.key} title={m.description}>{m.label}</li>
              ))}
            </ul>
          </div>
        )}

        {status?.payload && status?.valid && (
          <details className="mt-3">
            <summary className="cursor-pointer text-sm text-gray-700 dark:text-slate-300">Show license payload</summary>
            <pre className="p-3 text-xs bg-white dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-lg mt-2 overflow-x-auto">
{JSON.stringify(status.payload, null, 2)}
            </pre>
          </details>
        )}
      </div>

      <form onSubmit={onActivate}>
        <label className="block text-sm font-medium mb-1">License key</label>
        <textarea
          className="w-full border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100 rounded-xl p-3 h-40 font-mono text-xs"
          placeholder="Paste your Karobar license key (KRBL....) here"
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="submit" className="theme-btn theme-btn-primary px-4 py-2" disabled={busy || key.trim().length === 0}>
            {busy ? "Activating…" : "Activate"}
          </button>
          <button type="button" className="theme-btn theme-btn-tertiary px-4 py-2" onClick={loadStatus} disabled={busy}>
            Refresh Status
          </button>
          {status?.valid ? (
            <Link to="/" className="ml-auto text-sm underline text-blue-600 dark:text-blue-400">Back to Home</Link>
          ) : (
            <button
              type="button"
              onClick={async () => { await logout?.(); nav("/login", { replace: true }); }}
              className="ml-auto text-sm underline text-gray-600 dark:text-slate-400"
            >
              Sign out
            </button>
          )}
        </div>
      </form>

      {status?.has_license && (
        <form onSubmit={onDeactivate} className="mt-6 border-t border-gray-200 dark:border-slate-700 pt-4">
          <label className="block text-sm font-medium mb-1">Deactivate license</label>
          <p className="text-xs text-gray-500 dark:text-slate-400 mb-2">Enter your password to remove the current license from this machine.</p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="password"
              className="flex-1 min-w-52 border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 rounded-xl px-3 py-2 text-sm"
              placeholder="Your account password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
            <button type="submit" className="theme-btn theme-btn-tertiary px-4 py-2" disabled={deactivating || password.length === 0}>
              {deactivating ? "Deactivating…" : "Deactivate"}
            </button>
          </div>
        </form>
      )}

      {msg && <div className="mt-4 p-2 rounded-lg bg-green-50 dark:bg-emerald-950/50 text-green-700 dark:text-emerald-300 text-sm">{msg}</div>}
      {err && <div className="mt-4 p-2 rounded-lg bg-red-50 dark:bg-rose-950/50 text-red-700 dark:text-rose-300 text-sm">Error: {err}</div>}
    </div>
  );
}
