// resources/js/pages/Bookers/index.jsx
// Order Booker desk page (Stage 1): create booker users, set their PINs,
// generate pairing QRs, and see/revoke paired phones.
// The phone never talks to this server directly — pairing happens over the
// Firebase mailbox (plan §2.1): the desk generates a code + QR here, the
// booker scans it, and the PC watcher answers the claim in Firebase.
import React, { useCallback, useEffect, useMemo, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  PlusIcon,
  QrCodeIcon,
  KeyIcon,
  DevicePhoneMobileIcon,
  ArrowPathIcon,
  XCircleIcon,
  CheckCircleIcon,
} from "@heroicons/react/24/outline";
import { useTheme } from "@/context/ThemeContext";
import { GlassCard, GlassInput, GlassBtn } from "@/components/Glass.jsx";
import { usePermissions } from "@/api/usePermissions.js";

export default function BookersIndex() {
  const { isDark, theme } = useTheme();
  const primaryColor = theme?.primary_color || "#3b82f6";
  const { loading: permsLoading, has } = usePermissions();
  const canManage = !permsLoading && has("booker.manage");
  const canPair = !permsLoading && has("booker.pairing.manage");
  const canView = !permsLoading && has("booker.view");

  const [bookers, setBookers] = useState([]);
  const [bookersLoading, setBookersLoading] = useState(false);
  const [status, setStatus] = useState(null);
  const [statusLoading, setStatusLoading] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [creating, setCreating] = useState(false);
  const [pinBooker, setPinBooker] = useState(null);
  const [pinInput, setPinInput] = useState("");
  const [pinSaving, setPinSaving] = useState(false);
  const [qr, setQr] = useState(null);
  const [qrGenerating, setQrGenerating] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState(null);

  const fetchBookers = useCallback(async () => {
    setBookersLoading(true);
    try {
      const res = await axios.get("/api/booker/bookers", { params: { per_page: 100 } });
      const list = Array.isArray(res.data?.data)
        ? res.data.data
        : Array.isArray(res.data)
        ? res.data
        : [];
      setBookers(list);
    } catch {
      toast.error("Failed to load bookers");
    } finally {
      setBookersLoading(false);
    }
  }, []);

  const fetchStatus = useCallback(async () => {
    setStatusLoading(true);
    try {
      const res = await axios.get("/api/booker/pairing/status");
      setStatus(res.data || null);
    } catch {
      // Pairing status needs booker.pairing.view; the bookers list above
      // is the primary view and already loaded.
    } finally {
      setStatusLoading(false);
    }
  }, []);

  useEffect(() => {
    document.title = "Bookers - Karobar App";
  }, []);

  useEffect(() => {
    if (!permsLoading && canView) {
      fetchBookers();
      fetchStatus();
    }
  }, [permsLoading, canView, fetchBookers, fetchStatus]);

  // QR expiry countdown (10 minutes from generation).
  useEffect(() => {
    if (!qr?.expires_at) {
      setSecondsLeft(null);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.floor((new Date(qr.expires_at).getTime() - Date.now()) / 1000));
      setSecondsLeft(left);
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [qr]);

  const handleCreate = async () => {
    if (!name.trim() || !email.trim()) {
      toast.error("A booker name and email are required.");
      return;
    }
    setCreating(true);
    try {
      await axios.post("/api/booker/bookers", { name: name.trim(), email: email.trim() });
      toast.success(`Booker ${name.trim()} created. Set their PIN next.`);
      setName("");
      setEmail("");
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to create booker");
    } finally {
      setCreating(false);
    }
  };

  const handleSuggestPin = async () => {
    try {
      const res = await axios.get("/api/operator-pins/generate");
      if (res.data?.pin_code) setPinInput(String(res.data.pin_code));
    } catch {
      toast.error("Could not suggest a PIN");
    }
  };

  const handleSavePin = async () => {
    if (!pinBooker) return;
    if (!/^\d{4}$/.test(pinInput.trim())) {
      toast.error("PIN must be exactly 4 digits.");
      return;
    }
    setPinSaving(true);
    try {
      await axios.put("/api/operator-pins/assign", {
        type: "user",
        id: pinBooker.id,
        pin_code: pinInput.trim(),
        module: "booker",
      });
      toast.success(`PIN set for ${pinBooker.name}.`);
      setPinBooker(null);
      setPinInput("");
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to set PIN");
    } finally {
      setPinSaving(false);
    }
  };

  const handleClearPin = async () => {
    if (!pinBooker) return;
    setPinSaving(true);
    try {
      await axios.put("/api/operator-pins/assign", {
        type: "user",
        id: pinBooker.id,
        pin_code: null,
        module: "booker",
      });
      toast.success(`PIN cleared for ${pinBooker.name}.`);
      setPinBooker(null);
      setPinInput("");
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to clear PIN");
    } finally {
      setPinSaving(false);
    }
  };

  const handleGenerateQr = async (booker) => {
    setQrGenerating(true);
    try {
      const res = await axios.post("/api/booker/pairing/generate", { booker_user_id: booker.id });
      setQr({ ...res.data, booker });
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to generate pairing code");
    } finally {
      setQrGenerating(false);
    }
  };

  const handleRevoke = async (pairing) => {
    if (!window.confirm(`Revoke the paired phone for ${pairing.booker_name}? The phone will be signed out at once.`)) return;
    try {
      await axios.post("/api/booker/pairing/revoke", { pairing_id: pairing.id });
      toast.success("Phone revoked.");
      fetchStatus();
      fetchBookers();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to revoke pairing");
    }
  };

  const watcher = status?.watcher || null;
  const pairings = useMemo(() => status?.pairings || [], [status]);
  const recentAudit = useMemo(() => status?.recent_audit || [], [status]);
  const mmss = secondsLeft === null ? "" : `${Math.floor(secondsLeft / 60)}:${String(secondsLeft % 60).padStart(2, "0")}`;

  if (permsLoading) {
    return (
      <div className="p-6 text-sm text-slate-500">Loading…</div>
    );
  }
  if (!canView) {
    return (
      <div className="p-6 text-sm text-slate-500">You don&apos;t have permission to view bookers.</div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <DevicePhoneMobileIcon className="w-5 h-5 text-blue-500" />
        <h1 className="text-lg font-bold">Bookers</h1>
        <span className="text-xs text-slate-400">Order bookers pair their phones by QR — orders come in through Firebase, never straight to this server.</span>
      </div>

      {watcher && !watcher.enabled && (
        <GlassCard className="border-amber-300 dark:border-amber-700">
          <div className="p-3 text-xs text-amber-700 dark:text-amber-300">
            <strong>Firebase mailbox is not connected.</strong>{" "}
            {watcher.error || "The service-account key is not configured on this PC."} Pairing
            QRs can still be generated, but no phone can claim one until the mailbox is
            connected (set BOOKER_FIREBASE_KEY_PATH on the shop PC and restart the server).
          </div>
        </GlassCard>
      )}
      {watcher?.enabled && !watcher?.started && (
        <GlassCard className="border-amber-300 dark:border-amber-700">
          <div className="p-3 text-xs text-amber-700 dark:text-amber-300">
            <strong>Firebase is connected but the pairing watcher is not running.</strong> Restart the server to start it.
          </div>
        </GlassCard>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <GlassCard>
          <div className="p-4 space-y-3">
            <div className="flex items-center gap-2">
              <PlusIcon className="w-4 h-4 text-blue-500" />
              <span className="font-semibold text-sm">Add a booker</span>
            </div>
            <GlassInput
              label="Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Ahmed Raza"
              disabled={!canManage}
            />
            <GlassInput
              label="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="e.g. ahmed@example.com"
              disabled={!canManage}
            />
            <GlassBtn onClick={handleCreate} disabled={!canManage || creating}>
              {creating ? "Creating…" : "Create booker"}
            </GlassBtn>
            <p className="text-xs text-slate-400">
              A booker never logs in with a password — they sign in with a 4-digit PIN on a
              paired phone. Set the PIN below, then generate their pairing QR.
            </p>
          </div>
        </GlassCard>

        <GlassCard>
          <div className="p-4 space-y-3">
            <div className="flex items-center gap-2">
              <QrCodeIcon className="w-4 h-4 text-blue-500" />
              <span className="font-semibold text-sm">Pairing QR</span>
            </div>
            {!qr && (
              <p className="text-xs text-slate-400">
                Pick a booker in the list below and tap “Generate QR”. The QR is single-use
                and lives 10 minutes; the booker scans it in the app, or types the 6-digit
                code by hand.
              </p>
            )}
            {qr && (
              <div className="space-y-2">
                <div className="flex items-start gap-4">
                  <img
                    src={qr.qr_data_url}
                    alt="Pairing QR code"
                    className="w-40 h-40 rounded-lg bg-white p-1 border border-slate-200"
                  />
                  <div className="space-y-1 text-sm">
                    <div className="font-semibold">{qr.booker?.name}</div>
                    <div className="text-xs text-slate-500">{qr.business_name}</div>
                    <div className="text-xs text-slate-500">
                      Manual code: <span className="font-mono text-base font-bold tracking-[0.3em] text-slate-800 dark:text-slate-100">{qr.manual_code}</span>
                    </div>
                    <div className={`text-xs font-semibold ${secondsLeft === 0 ? "text-red-500" : "text-emerald-600"}`}>
                      {secondsLeft === 0 ? "Expired — generate a fresh QR" : `Expires in ${mmss}`}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setQr(null)}
                  className="text-xs text-slate-400 hover:text-slate-600 underline"
                >
                  Dismiss
                </button>
              </div>
            )}
          </div>
        </GlassCard>
      </div>

      {pinBooker && (
        <GlassCard>
          <div className="p-4 space-y-3">
            <div className="flex items-center gap-2">
              <KeyIcon className="w-4 h-4 text-blue-500" />
              <span className="font-semibold text-sm">Set PIN for {pinBooker.name}</span>
            </div>
            <div className="flex items-end gap-2">
              <div className="w-40">
                <GlassInput
                  label="4-digit PIN"
                  value={pinInput}
                  onChange={(e) => setPinInput(e.target.value.replace(/\D/g, "").slice(0, 4))}
                  placeholder="••••"
                  inputMode="numeric"
                />
              </div>
              <GlassBtn onClick={handleSuggestPin} disabled={pinSaving}>Suggest</GlassBtn>
              <GlassBtn onClick={handleSavePin} disabled={pinSaving}>
                {pinSaving ? "Saving…" : "Save PIN"}
              </GlassBtn>
              <GlassBtn onClick={handleClearPin} disabled={pinSaving}>Clear PIN</GlassBtn>
              <button
                type="button"
                onClick={() => { setPinBooker(null); setPinInput(""); }}
                className="text-xs text-slate-400 hover:text-slate-600 underline"
              >
                Cancel
              </button>
            </div>
            <p className="text-xs text-slate-400">The PIN is the booker&apos;s sign-in on the phone. Trivial codes (1111, 1234…) are refused.</p>
          </div>
        </GlassCard>
      )}

      <GlassCard>
        <div className="p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-sm">Bookers {bookersLoading ? "(loading…)" : `(${bookers.length})`}</span>
            <button
              type="button"
              onClick={() => { fetchBookers(); fetchStatus(); }}
              className="text-xs text-slate-400 hover:text-slate-600 flex items-center gap-1"
            >
              <ArrowPathIcon className="w-3.5 h-3.5" /> Refresh
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200/70 dark:border-slate-700 text-left text-xs uppercase text-slate-500">
                  <th className="px-3 py-2">Booker</th>
                  <th className="px-3 py-2">Email</th>
                  <th className="px-3 py-2 text-center">PIN</th>
                  <th className="px-3 py-2">Paired phone</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {bookers.map((b) => (
                  <tr key={b.id} className="border-b border-slate-100 dark:border-slate-800">
                    <td className="px-3 py-2 font-medium">{b.name}</td>
                    <td className="px-3 py-2 text-slate-500">{b.email}</td>
                    <td className="px-3 py-2 text-center">
                      {b.has_pin ? (
                        <span className="inline-flex items-center gap-1 text-emerald-600 text-xs"><CheckCircleIcon className="w-4 h-4" /> Set</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-slate-400 text-xs"><XCircleIcon className="w-4 h-4" /> Not set</span>
                      )}
                    </td>
                    <td className="px-3 py-2 text-xs text-slate-500">
                      {b.active_pairing
                        ? `${b.active_pairing.device_id} — paired ${new Date(b.active_pairing.paired_at).toLocaleString()}`
                        : "Not paired"}
                    </td>
                    <td className="px-3 py-2 text-right space-x-2">
                      <button
                        type="button"
                        disabled={!canManage}
                        onClick={() => { setPinBooker(b); setPinInput(""); }}
                        className="text-xs text-blue-600 hover:underline disabled:opacity-40"
                      >
                        {b.has_pin ? "Change PIN" : "Set PIN"}
                      </button>
                      <button
                        type="button"
                        disabled={!canPair || qrGenerating}
                        onClick={() => handleGenerateQr(b)}
                        className="text-xs text-blue-600 hover:underline disabled:opacity-40"
                      >
                        Generate QR
                      </button>
                    </td>
                  </tr>
                ))}
                {!bookers.length && !bookersLoading && (
                  <tr>
                    <td colSpan={5} className="px-3 py-4 text-center text-xs text-slate-400">
                      No bookers yet — add one above.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </GlassCard>

      <GlassCard>
        <div className="p-4 space-y-3">
          <span className="font-semibold text-sm">Paired phones {statusLoading ? "(loading…)" : `(${pairings.length})`}</span>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-slate-200/70 dark:border-slate-700 text-left text-xs uppercase text-slate-500">
                  <th className="px-3 py-2">Device</th>
                  <th className="px-3 py-2">Booker</th>
                  <th className="px-3 py-2">Paired</th>
                  <th className="px-3 py-2">Last seen</th>
                  <th className="px-3 py-2">Status</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {pairings.map((p) => (
                  <tr key={p.id} className="border-b border-slate-100 dark:border-slate-800">
                    <td className="px-3 py-2 font-mono text-xs">{p.device_id}</td>
                    <td className="px-3 py-2">{p.booker_name}</td>
                    <td className="px-3 py-2 text-xs text-slate-500">{new Date(p.paired_at).toLocaleString()}</td>
                    <td className="px-3 py-2 text-xs text-slate-500">{p.last_seen_at ? new Date(p.last_seen_at).toLocaleString() : "—"}</td>
                    <td className="px-3 py-2 text-xs">{p.revoked_at ? `Revoked ${new Date(p.revoked_at).toLocaleString()}` : "Active"}</td>
                    <td className="px-3 py-2 text-right">
                      {!p.revoked_at && (
                        <button
                          type="button"
                          disabled={!canPair}
                          onClick={() => handleRevoke(p)}
                          className="text-xs text-red-600 hover:underline disabled:opacity-40"
                        >
                          Revoke
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {!pairings.length && !statusLoading && (
                  <tr>
                    <td colSpan={6} className="px-3 py-4 text-center text-xs text-slate-400">
                      No phones paired yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </GlassCard>

      {recentAudit.length > 0 && (
        <GlassCard>
          <div className="p-4 space-y-2">
            <span className="font-semibold text-sm">Recent pairing activity</span>
            <ul className="text-xs text-slate-500 space-y-1">
              {recentAudit.slice(0, 10).map((a) => (
                <li key={a.id}>
                  {new Date(a.created_at).toLocaleString()} — {a.event}
                  {a.device_id ? ` — ${a.device_id}` : ""}
                </li>
              ))}
            </ul>
          </div>
        </GlassCard>
      )}
    </div>
  );
}
