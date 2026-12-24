// Backup encryption settings card (Phase 1, opt-in, default OFF).
// Setup is two steps on purpose: choose password -> recovery key shown
// once -> re-enter recovery key -> server creates + verifies a real
// encrypted backup -> only then encryption turns ON. Abandoning setup
// leaves backups plain; nothing can lock the shop out of its live data.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconLock as LockClosedIcon, IconLockOpen as LockOpenIcon, IconShieldCheck as ShieldCheckIcon, IconAlertTriangle as ExclamationTriangleIcon, IconKey as KeyIcon } from "@tabler/icons-react";

const inputCls =
  "w-full text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-100 px-3.5 py-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500";
const labelCls = "block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5";

export default function BackupEncryptionCard({ onChanged } = {}) {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [recoveryKey, setRecoveryKey] = useState("");
  const [confirmKey, setConfirmKey] = useState("");
  const [savedAck, setSavedAck] = useState(false);
  const [showManage, setShowManage] = useState(false);
  const [secret, setSecret] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [accountPassword, setAccountPassword] = useState("");

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/backups/encryption", { cache: false });
      setStatus(data.encryption);
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const fail = (e, fallback) =>
    toast.error(e.response?.data?.message || e.response?.data?.error || fallback);

  const setup = async () => {
    if (password.length < 10) return toast.error("Backup password must be at least 10 characters.");
    if (password !== password2) return toast.error("Passwords do not match.");
    setBusy(true);
    try {
      const { data } = await axios.post("/api/backups/encryption/setup", {
        password, password_confirmation: password2,
      });
      setRecoveryKey(data.recovery_key);
      setStatus(data.status);
      setPassword(""); setPassword2("");
      toast.success("Recovery key generated — save it now, it is shown only once.");
    } catch (e) { fail(e, "Setup failed"); } finally { setBusy(false); }
  };

  const confirm = async () => {
    if (!savedAck) return toast.error("Tick the box confirming you saved the recovery key.");
    setBusy(true);
    try {
      const { data } = await axios.post("/api/backups/encryption/confirm", {
        recovery_key: confirmKey,
      });
      setStatus(data.status);
      setRecoveryKey(""); setConfirmKey(""); setSavedAck(false);
      toast.success(data.message);
      onChanged?.();
    } catch (e) { fail(e, "Confirmation failed — encryption stays OFF."); }
    finally { setBusy(false); }
  };

  const disable = async () => {
    setBusy(true);
    try {
      const { data } = await axios.post("/api/backups/encryption/disable", {
        password: accountPassword,
      });
      setStatus(data.encryption); setAccountPassword("");
      toast.success(data.message);
      onChanged?.();
    } catch (e) { fail(e, "Could not turn encryption off."); } finally { setBusy(false); }
  };

  const changePassword = async () => {
    setBusy(true);
    try {
      const { data } = await axios.post("/api/backups/encryption/change-password", {
        secret, new_password: newPassword,
      });
      setStatus(data.encryption); setSecret(""); setNewPassword("");
      toast.success(data.message);
    } catch (e) { fail(e, "Password change failed."); } finally { setBusy(false); }
  };

  const rotateRecovery = async () => {
    setBusy(true);
    try {
      const { data } = await axios.post("/api/backups/encryption/rotate-recovery", { secret });
      setStatus(data.status); setRecoveryKey(data.recovery_key); setSecret("");
      toast.success("New recovery key — save it now, shown only once.");
    } catch (e) { fail(e, "Recovery key rotation failed."); } finally { setBusy(false); }
  };

  if (loading) return null;
  if (!status) return null; // no backup permission — hide quietly

  const enabled = status.enabled;
  const pending = status.pending || Boolean(recoveryKey);

  return (
    <section
      aria-label="Backup encryption"
      className="products-panel bg-white/70 dark:bg-slate-900/70 backdrop-blur-md rounded-2xl border border-slate-200/80 dark:border-slate-800/80 p-4 sm:p-6 shadow-sm space-y-5"
    >
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div>
          <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
            {enabled
              ? <LockClosedIcon className="w-5 h-5 text-emerald-500" />
              : <LockOpenIcon className="w-5 h-5 text-amber-500" />}
            Backup Encryption
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-1 max-w-2xl">
            Encrypts backup files (AES-256-GCM) so a copied USB / offsite / cloud backup
            cannot be opened without your backup password or recovery key.
            It does not encrypt the live database on this PC.
          </p>
        </div>
        <span className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold border ${
          enabled
            ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800"
            : "bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-800"
        }`}>
          {enabled ? <ShieldCheckIcon className="w-4 h-4" /> : <ExclamationTriangleIcon className="w-4 h-4" />}
          {enabled ? "Encryption ON" : pending ? "Setup pending — backups still plain" : "Encryption OFF — backups are plain"}
        </span>
      </div>

      {enabled && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
          <div className="p-3.5 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/50 dark:border-slate-700/50">
            <span className="font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider block">Algorithm</span>
            <span className="font-semibold text-slate-700 dark:text-slate-200 block mt-1">AES-256-GCM</span>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/50 dark:border-slate-700/50">
            <span className="font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider block">Last encrypted backup</span>
            <span className="font-semibold text-slate-700 dark:text-slate-200 block mt-1">
              {status.last_encrypted_backup_at
                ? new Date(status.last_encrypted_backup_at).toLocaleString()
                : "—"}
            </span>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/50 dark:border-slate-700/50">
            <span className="font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider block">Machine key</span>
            <span className={`font-semibold block mt-1 ${status.machine_key_available ? "text-emerald-600 dark:text-emerald-400" : "text-rose-500"}`}>
              {status.machine_key_available ? "Available (scheduled backups encrypt)" : "MISSING — backups will fail loudly"}
            </span>
          </div>
        </div>
      )}

      {!enabled && !recoveryKey && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className={labelCls} htmlFor="enc-password">Backup encryption password (min 10 characters)</label>
              <input id="enc-password" type="password" autoComplete="new-password"
                className={inputCls} value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Different from your login password" />
            </div>
            <div>
              <label className={labelCls} htmlFor="enc-password2">Confirm backup password</label>
              <input id="enc-password2" type="password" autoComplete="new-password"
                className={inputCls} value={password2}
                onChange={(e) => setPassword2(e.target.value)} placeholder="Repeat it" />
            </div>
          </div>
          <p className="text-xs text-slate-500 dark:text-slate-400 flex gap-2">
            <ExclamationTriangleIcon className="w-4 h-4 shrink-0 text-amber-500" />
            <span>
              If you lose both this password and the recovery key, encrypted backups
              cannot be opened by anyone — including us. Your live shop data and old
              plain backups are never affected.
            </span>
          </p>
          <button type="button" disabled={busy} onClick={setup}
            className="products-action theme-btn-primary">
            <KeyIcon className="w-4 h-4" />
            <span>{busy ? "Working…" : "Set password & generate recovery key"}</span>
          </button>
        </div>
      )}

      {recoveryKey && (
        <div className="space-y-4 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-950/30 p-4">
          <p className="text-sm font-bold text-slate-800 dark:text-slate-100">
            Recovery key — shown only once. Write it on paper and keep it away from this PC.
          </p>
          <code className="block text-base sm:text-lg font-bold tracking-wider text-slate-900 dark:text-white bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 rounded-xl px-4 py-3 break-all select-all">
            {recoveryKey}
          </code>
          {!enabled && (
            <>
              <label className="flex items-start gap-2 text-sm text-slate-700 dark:text-slate-200 cursor-pointer">
                <input type="checkbox" checked={savedAck}
                  onChange={(e) => setSavedAck(e.target.checked)}
                  className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500" />
                <span>I have saved the recovery key somewhere safe.</span>
              </label>
              <div>
                <label className={labelCls} htmlFor="enc-confirm-key">
                  Re-enter the recovery key to turn encryption ON
                </label>
                <input id="enc-confirm-key" className={inputCls} value={confirmKey}
                  onChange={(e) => setConfirmKey(e.target.value)}
                  placeholder="XXXX-XXXX-XXXX-…" autoComplete="off" />
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                  We will create a real encrypted backup and verify it opens with this
                  key before encryption turns on.
                </p>
              </div>
              <button type="button" disabled={busy || !confirmKey} onClick={confirm}
                className="products-action theme-btn-primary">
                <ShieldCheckIcon className="w-4 h-4" />
                <span>{busy ? "Verifying…" : "Confirm & turn encryption ON"}</span>
              </button>
            </>
          )}
          {enabled && (
            <button type="button" onClick={() => setRecoveryKey("")}
              className="products-action theme-btn-tertiary">
              <span>I saved it — hide</span>
            </button>
          )}
        </div>
      )}

      {enabled && (
        <div className="space-y-4">
          <button type="button" onClick={() => setShowManage((v) => !v)}
            className="products-action theme-btn-tertiary">
            <span>{showManage ? "Hide password / recovery management" : "Change password, recovery key, or turn OFF"}</span>
          </button>
          {showManage && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="space-y-3">
                <div>
                  <label className={labelCls} htmlFor="enc-secret">Current backup password or recovery key</label>
                  <input id="enc-secret" type="password" className={inputCls} value={secret}
                    onChange={(e) => setSecret(e.target.value)} autoComplete="off" />
                </div>
                <div>
                  <label className={labelCls} htmlFor="enc-new-password">New backup password (min 10)</label>
                  <input id="enc-new-password" type="password" className={inputCls} value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" />
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" disabled={busy || !secret || !newPassword}
                    onClick={changePassword} className="products-action theme-btn-primary">
                    <span>Change password</span>
                  </button>
                  <button type="button" disabled={busy || !secret}
                    onClick={rotateRecovery} className="products-action theme-btn-tertiary">
                    <span>New recovery key</span>
                  </button>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Older encrypted backups still open with the old password / old recovery key.
                </p>
              </div>
              <div className="space-y-3">
                <div>
                  <label className={labelCls} htmlFor="enc-account-password">
                    Account password (to turn encryption OFF)
                  </label>
                  <input id="enc-account-password" type="password" className={inputCls}
                    value={accountPassword} onChange={(e) => setAccountPassword(e.target.value)}
                    autoComplete="current-password" />
                </div>
                <button type="button" disabled={busy || !accountPassword}
                  onClick={disable} className="products-action theme-btn-danger">
                  <span>Turn encryption OFF for new backups</span>
                </button>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Existing encrypted backups stay encrypted and restorable.
                </p>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
