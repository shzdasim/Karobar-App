// resources/js/pages/ServerDashboard.jsx
// Server Dashboard — diagnostics, sessions, terminal registry + seats +
// server mode (multi-terminal Phase 1A), export/import.
// Backend: server/src/routes/serverDashboard.js (diagnostics, sessions,
// export/import) + server/src/routes/terminals.js (GET/POST /api/terminals,
// authorize/block/unblock/revoke, rotate-credential, POST /api/server-mode).
// Phase 1B: pairing code + approval, server TLS identity fingerprint,
// discovery/TLS diagnostics (routes/pairing.js). Pending terminals
// hold NO credential —
// authorization generates it and shows it exactly once (correction 3);
// the server row's own credential is issued/rotated here too.
import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { useNavigate } from "react-router-dom";
import { IconServer2 as ServerStackIcon, IconArrowLeft as ArrowLeftIcon, IconDeviceDesktop as ComputerDesktopIcon, IconRefresh as ArrowPathIcon, IconCircleCheck as CheckCircleIcon, IconCircleX as XCircleIcon, IconAlertTriangle as ExclamationTriangleIcon, IconDatabase as CircleStackIcon, IconCpu as CpuChipIcon, IconShieldCheck as ShieldCheckIcon, IconCloudDownload as CloudArrowDownIcon, IconCloudUpload as CloudArrowUpIcon, IconClock as ClockIcon, IconTrash as TrashIcon } from "@tabler/icons-react";
import { GlassCard, GlassSectionHeader, GlassBtn } from "@/components/Glass";
import { usePermissions } from "@/api/usePermissions";
import SqliteImportPage from "@/pages/SqliteImportPage.jsx";

const STATUS_STYLE = {
  ok: { icon: CheckCircleIcon, color: "text-emerald-500", bg: "bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800" },
  warn: { icon: ExclamationTriangleIcon, color: "text-amber-500", bg: "bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800" },
  error: { icon: XCircleIcon, color: "text-rose-500", bg: "bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800" },
};

function formatDateTime(v) {
  if (!v) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString();
}

export default function ServerDashboard() {
  const navigate = useNavigate();
  const { loading: permsLoading, canFor } = usePermissions();
  const can = useMemo(
    () =>
      typeof canFor === "function"
        ? canFor("server")
        : { view: false, manage: false },
    [canFor]
  );

  const [diagnostics, setDiagnostics] = useState(null);
  const [sessions, setSessions] = useState([]);
  const [terminal, setTerminal] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importPassword, setImportPassword] = useState("");
  const [importFile, setImportFile] = useState(null);
  const [showSqliteStudio, setShowSqliteStudio] = useState(false);
  const [sqliteModalFile, setSqliteModalFile] = useState(null);
  const [newTerminalName, setNewTerminalName] = useState("");
  const [issuedCredential, setIssuedCredential] = useState(null);
  const [registryBusy, setRegistryBusy] = useState(false);
  const [identity, setIdentity] = useState(null);
  const [pairingRequests, setPairingRequests] = useState([]);
  const [pairingCode, setPairingCode] = useState(null);
  const [backupEncryption, setBackupEncryption] = useState(null);
  const fileInputRef = useRef(null);

  const isMigrationFile = (file) =>
    Boolean(file && /\.(sqlite|sqlite3|db|sql\.gz|gz|csv)$/i.test(file.name || ""));

  const loadAll = useCallback(async () => {
    try {
      const [diagRes, sessRes, termRes] = await Promise.all([
        axios.get("/api/server/diagnostics"),
        axios.get("/api/server/sessions"),
        axios.get("/api/terminals"),
      ]);
      setDiagnostics(diagRes.data);
      setSessions(Array.isArray(sessRes.data.sessions) ? sessRes.data.sessions : []);
      setTerminal(termRes.data);
      // Phase 1B diagnostics — best-effort, never break the dashboard.
      try {
        const [idRes, reqRes] = await Promise.all([
          axios.get("/api/server-identity", { cache: false }),
          axios.get("/api/pairing/requests", { cache: false }),
        ]);
        setIdentity(idRes.data);
        setPairingRequests(Array.isArray(reqRes.data.requests) ? reqRes.data.requests : []);
      } catch { /* identity section simply stays hidden */ }
      try {
        const encRes = await axios.get("/api/backups/encryption", { cache: false });
        setBackupEncryption(encRes.data.encryption);
      } catch { /* no backup permission — status tile stays hidden */ }
    } catch (e) {
      toast.error(e?.response?.data?.message || "Failed to load server dashboard.");
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    (async () => {
      setLoading(true);
      await loadAll();
      if (mounted) setLoading(false);
    })();
    return () => { mounted = false; };
  }, [loadAll]);

  const refresh = async () => {
    setRefreshing(true);
    await loadAll();
    setRefreshing(false);
    toast.success("Diagnostics refreshed.");
  };

  const revokeSession = async (id, label) => {
    if (!window.confirm(`Revoke the session "${label}"? That device will be logged out immediately.`)) return;
    try {
      await axios.post(`/api/server/sessions/${id}/revoke`);
      toast.success("Session revoked.");
      await loadAll();
    } catch (e) {
      toast.error(e?.response?.data?.message || "Failed to revoke session.");
    }
  };

  const logoutEverywhere = async (userId, label) => {
    if (!window.confirm(`Log out "${label}" everywhere? Every device/counter signed in as this user will be logged out immediately.`)) return;
    try {
      await axios.post(`/api/server/users/${userId}/logout-everywhere`);
      toast.success("All sessions for this user revoked.");
      await loadAll();
    } catch (e) {
      toast.error(e?.response?.data?.message || "Failed to log out everywhere.");
    }
  };

  const exportDatabase = async () => {
    setExporting(true);
    try {
      const res = await axios.get("/api/server/export-database", { responseType: "blob" });
      const disposition = res.headers?.["content-disposition"] || "";
      const match = disposition.match(/filename="?([^";]+)"?/);
      const filename = match ? match[1] : `karobar-database-${new Date().toISOString().slice(0, 10)}.sql`;
      const url = window.URL.createObjectURL(new Blob([res.data], { type: "application/octet-stream" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
      toast.success("Database export downloaded.");
    } catch (e) {
      const msg = e?.response?.data?.message || "Database export failed.";
      toast.error(typeof msg === "string" ? msg : "Database export failed.");
    } finally {
      setExporting(false);
    }
  };

  const importDatabase = async () => {
    if (!importFile) { toast.error("Please choose a database file first."); return; }
    if (isMigrationFile(importFile)) {
      setSqliteModalFile(importFile);
      setShowSqliteStudio(true);
      return;
    }
    if (!importPassword || importPassword.length < 6) {
      toast.error("Enter your account password (at least 6 characters) to confirm the import.");
      return;
    }
    if (!window.confirm("Importing replaces the current database with the uploaded file. Your login session is preserved. Continue?")) return;
    setImporting(true);
    try {
      // Read the file in the browser and send it as base64 JSON — the same
      // contract as POST /api/backups/upload (avoids the 10 MB multipart cap).
      const contentBase64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
        reader.onerror = () => reject(new Error("Could not read file."));
        reader.readAsDataURL(importFile);
      });
      const res = await axios.post("/api/server/import-database", {
        filename: importFile.name,
        content_base64: contentBase64,
        password: importPassword,
      });
      toast.success(res.data?.message || "Database imported successfully. Please refresh the page.");
      setImportPassword("");
      setImportFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      await loadAll();
    } catch (e) {
      const data = e?.response?.data;
      const msg = data?.message || "Database import failed.";
      toast.error(typeof msg === "string" ? msg : "Database import failed.");
    } finally {
      setImporting(false);
    }
  };

  const checks = diagnostics?.checks || [];
  const currentTerminal = terminal?.current_terminal || terminal?.terminals?.[0] || null;
  const registry = Array.isArray(terminal?.terminals) ? terminal.terminals : [];
  const seats = terminal?.seats || { used: 0, allowed: null, unlimited: false };
  const serverMode = Boolean(terminal?.server_mode);

  const registryAction = async (fn, successMsg) => {
    setRegistryBusy(true);
    try {
      const res = await fn();
      if (res?.data?.credential) setIssuedCredential(res.data.credential);
      toast.success(res?.data?.message || successMsg);
      await loadAll();
    } catch (e) {
      toast.error(e?.response?.data?.message || "Terminal action failed.");
    } finally {
      setRegistryBusy(false);
    }
  };

  const toggleServerMode = () => {
    const enabling = !serverMode;
    if (enabling && !window.confirm(
      "Turn on server mode? This PC becomes the shop server and other counters connect to it. "
      + "It must stay on during shop hours. Requires a Platinum license."
    )) return;
    if (!enabling && !window.confirm(
      "Turn off server mode? Counters will stop connecting; this PC becomes standalone. "
      + "Terminal pairings are kept for when you turn it back on."
    )) return;
    registryAction(
      () => axios.post("/api/server-mode", { enabled: enabling }),
      enabling ? "Server mode is on." : "Server mode is off."
    );
  };

  const createTerminal = () => {
    const name = newTerminalName.trim();
    if (!name) { toast.error("Enter a counter name first (e.g. Counter 2)."); return; }
    registryAction(async () => {
      const res = await axios.post("/api/terminals", { name });
      setNewTerminalName("");
      return res;
    }, "Terminal created as pending.");
  };

  const terminalTransition = (t, action) => {
    const prompts = {
      authorize: `Authorize "${t.name}"? It will take a seat, be able to sell, and its credential will be shown once — store it on the counter.`,
      block: `Block "${t.name}"? It keeps its seat but cannot move money until unblocked.`,
      unblock: `Unblock "${t.name}"? It can sell again with its existing credential.`,
      revoke: `Revoke "${t.name}"? Its credential is permanently invalidated, its seat is released, and it must pair again to return.`,
    };
    if (!window.confirm(prompts[action])) return;
    registryAction(() => axios.post(`/api/terminals/${t.id}/${action}`), "Done.");
  };

  const openPairing = async () => {
    setRegistryBusy(true);
    try {
      const res = await axios.post("/api/pairing/code");
      setPairingCode(res.data);
      toast.success(res.data?.message || "Pairing is open.");
      await loadAll();
    } catch (e) {
      toast.error(e?.response?.data?.message || "Could not open pairing.");
    } finally {
      setRegistryBusy(false);
    }
  };

  const pairingDecision = (r, decision) => {
    const prompt = decision === "approve"
      ? `Approve "${r.name}"? It will take a seat and be able to sell. Its credential is delivered to the counter over the secure connection.`
      : `Reject "${r.name}"? It will not be able to connect.`;
    if (!window.confirm(prompt)) return;
    registryAction(
      () => axios.post(`/api/pairing/requests/${r.id}/${decision}`),
      decision === "approve" ? "Counter approved." : "Pairing rejected."
    );
  };

  const rotateIdentity = () => {
    if (!window.confirm(
      "Rotate the server identity certificate? Counters will refuse the new certificate "
      + "until you confirm the new fingerprint on each counter or re-pair it."
    )) return;
    registryAction(() => axios.post("/api/server-identity/rotate"), "Server identity rotated.");
  };

  const rotateCredential = (t) => {
    const prompt = t.has_credential
      ? `Rotate the credential for "${t.name}"? The old credential stops working immediately and the new one is shown once.`
      : `Issue a credential for "${t.name}"? It will be shown once — store it ${t.is_server ? "in the shop server shell" : "on the counter"}.`;
    if (!window.confirm(prompt)) return;
    registryAction(() => axios.post(`/api/terminals/${t.id}/rotate-credential`), "Credential issued.");
  };

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 rounded-2xl bg-blue-600 text-white shadow-sm">
            <ServerStackIcon className="w-6 h-6" />
          </div>
          <div>
            <h1 className="text-lg sm:text-xl font-extrabold text-gray-900 dark:text-white">
              Server Dashboard
            </h1>
            <p className="text-xs text-gray-500 dark:text-slate-400">
              Monitor this web server, connected sessions, and 1-Click Database Import / Export.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={refresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50 disabled:opacity-50"
          >
            <ArrowPathIcon className={`w-4 h-4 ${refreshing ? "animate-spin" : ""}`} />
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
          <button
            type="button"
            onClick={() => navigate("/live-billing")}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-emerald-600 text-white hover:bg-emerald-700 transition"
          >
            <ComputerDesktopIcon className="w-4 h-4" />
            Live Billing
          </button>
          <button
            type="button"
            onClick={() => navigate("/sale-invoices/pos")}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-bold bg-blue-600 text-white hover:bg-blue-700 transition"
          >
            <ComputerDesktopIcon className="w-4 h-4" />
            Open POS Terminal
          </button>
          <button
            type="button"
            onClick={() => navigate("/dashboard")}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 hover:bg-gray-50"
          >
            <ArrowLeftIcon className="w-4 h-4" />
            Main Dashboard
          </button>
        </div>
      </div>

      {loading || permsLoading ? (
        <GlassCard className="p-6 text-center text-sm text-gray-500 dark:text-slate-400">
          Loading server diagnostics…
        </GlassCard>
      ) : (
        <>
          {/* This server PC */}
          {currentTerminal && (
            <GlassCard className="p-4 sm:p-5">
              <GlassSectionHeader title={serverMode ? "This PC — Shop Server" : "This PC — Standalone"} />
              <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
                <div><div className="text-gray-500 dark:text-slate-400">Server</div><div className="font-semibold text-gray-900 dark:text-white truncate" title={currentTerminal.hostname}>{currentTerminal.hostname}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Platform</div><div className="font-semibold text-gray-900 dark:text-white">{currentTerminal.os_platform}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Runtime</div><div className="font-semibold text-gray-900 dark:text-white">{currentTerminal.app_version}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Status</div><div className="font-semibold text-emerald-600">Online now</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Today&apos;s Invoices</div><div className="font-semibold text-gray-900 dark:text-white">{currentTerminal.today_invoices_count}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Today&apos;s Sales</div><div className="font-semibold text-gray-900 dark:text-white">{Number(currentTerminal.today_sales_total || 0).toLocaleString()}</div></div>
              </div>
              {currentTerminal.current_user && (
                <p className="mt-3 text-xs text-gray-500 dark:text-slate-400">
                  Signed in as <span className="font-semibold text-gray-900 dark:text-white">{currentTerminal.current_user.name}</span>
                  {currentTerminal.current_user.email ? ` (${currentTerminal.current_user.email})` : ""}
                  {currentTerminal.open_drawer ? ` • Cash drawer #${currentTerminal.open_drawer.id} open since ${formatDateTime(currentTerminal.open_drawer.opened_at)}` : " • No cash drawer open"}
                </p>
              )}
            </GlassCard>
          )}

          {/* Terminal registry + seats + server mode (Phase 1A) */}
          <GlassCard className="p-4 sm:p-5">
            <GlassSectionHeader
              title="Terminals & Server Mode"
              right={
                <span className="text-xs text-gray-500 dark:text-slate-400">
                  Seats used: <span className="font-semibold text-gray-900 dark:text-white">{seats.used}</span>
                  {" / "}
                  {seats.unlimited ? "Unlimited (legacy Platinum)" : (seats.allowed ?? "—")}
                </span>
              }
            />
            <div className="mt-3 flex flex-wrap items-center gap-3 text-xs">
              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold border ${serverMode
                ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 border-emerald-200 dark:border-emerald-800"
                : "bg-gray-50 dark:bg-slate-800 text-gray-500 dark:text-slate-400 border-gray-200 dark:border-slate-700"}`}>
                Server mode {serverMode ? "ON — counters connect to this PC" : "OFF — standalone"}
              </span>
              {can.manage && (
                <GlassBtn variant={serverMode ? "ghost" : "primary"} onClick={toggleServerMode} disabled={registryBusy}>
                  {serverMode ? "Turn server mode off" : "Turn server mode on"}
                </GlassBtn>
              )}
              <span className="text-gray-500 dark:text-slate-400">
                Platinum includes 3 terminals (server + 2 counters). Pending terminals use no seat;
                blocked terminals keep theirs until revoked.
              </span>
            </div>
            {issuedCredential && (
              <div className="mt-3 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-3 text-xs">
                <div className="font-semibold text-amber-700 dark:text-amber-300">
                  Terminal credential — shown once. Store it on the counter (or in the server shell) now; it cannot be shown again.
                </div>
                <div className="mt-1 font-mono break-all text-gray-900 dark:text-white">{issuedCredential}</div>
                <button type="button" className="mt-2 font-semibold text-blue-600" onClick={() => setIssuedCredential(null)}>
                  I have stored it — hide
                </button>
              </div>
            )}
            {registry.length === 0 ? (
              <p className="mt-3 text-sm text-gray-500 dark:text-slate-400">
                No terminals registered yet. Turn server mode on, then add counters.
              </p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                      <th className="py-2 pr-3 font-semibold">Terminal</th>
                      <th className="py-2 pr-3 font-semibold">Status</th>
                      <th className="py-2 pr-3 font-semibold">Seat</th>
                      <th className="py-2 pr-3 font-semibold">Last Seen</th>
                      <th className="py-2 font-semibold text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {registry.map((t) => (
                      <tr key={t.id} className="border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-200">
                        <td className="py-2 pr-3">
                          <div className="font-semibold text-gray-900 dark:text-white">
                            {t.name}{t.is_server ? " (this PC)" : ""}
                          </div>
                          <div className="text-gray-500 dark:text-slate-400">
                            {t.hostname || ""}{t.last_ip ? ` • ${t.last_ip}` : ""}{t.shell_version ? ` • ${t.shell_version}` : ""}
                          </div>
                        </td>
                        <td className="py-2 pr-3">
                          <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-semibold border ${
                            t.status === "authorized"
                              ? "bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 border-emerald-200 dark:border-emerald-800"
                              : t.status === "pending"
                                ? "bg-amber-50 dark:bg-amber-950/40 text-amber-600 border-amber-200 dark:border-amber-800"
                                : t.status === "blocked"
                                  ? "bg-rose-50 dark:bg-rose-950/40 text-rose-600 border-rose-200 dark:border-rose-800"
                                  : "bg-gray-50 dark:bg-slate-800 text-gray-500 dark:text-slate-400 border-gray-200 dark:border-slate-700"}`}>
                            {t.status}{t.is_online && t.status === "authorized" ? " • online" : ""}
                          </span>
                          {t.status === "pending" && (
                            <div className="mt-1 text-gray-500 dark:text-slate-400">No credential yet</div>
                          )}
                        </td>
                        <td className="py-2 pr-3">{["authorized", "blocked"].includes(t.status) ? "1 seat" : "—"}</td>
                        <td className="py-2 pr-3">{t.is_server ? "Online now" : formatDateTime(t.last_seen_at)}</td>
                        <td className="py-2 text-right">
                          {can.manage && !t.is_server && t.status === "pending" && (
                            <>
                              <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => terminalTransition(t, "authorize")} className="text-emerald-600">Authorize</GlassBtn>
                              <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => terminalTransition(t, "revoke")} className="text-rose-600">Revoke</GlassBtn>
                            </>
                          )}
                          {can.manage && !t.is_server && t.status === "authorized" && (
                            <>
                              <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => rotateCredential(t)} className="text-blue-600">Rotate credential</GlassBtn>
                              <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => terminalTransition(t, "block")} className="text-amber-600">Block</GlassBtn>
                              <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => terminalTransition(t, "revoke")} className="text-rose-600">Revoke</GlassBtn>
                            </>
                          )}
                          {can.manage && !t.is_server && t.status === "blocked" && (
                            <>
                              <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => terminalTransition(t, "unblock")} className="text-emerald-600">Unblock</GlassBtn>
                              <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => terminalTransition(t, "revoke")} className="text-rose-600">Revoke</GlassBtn>
                            </>
                          )}
                          {t.is_server && (
                            <>
                              <span className="text-gray-400">Server — protected</span>
                              {can.manage && (
                                <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => rotateCredential(t)} className="text-blue-600">
                                  {t.has_credential ? "Rotate server credential" : "Issue server credential"}
                                </GlassBtn>
                              )}
                            </>
                          )}
                          {!can.manage && !t.is_server && <span className="text-gray-400">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {can.manage && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={newTerminalName}
                  onChange={(e) => setNewTerminalName(e.target.value)}
                  placeholder="New counter name (e.g. Counter 2)"
                  className="px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-gray-900 dark:text-white"
                />
                <GlassBtn variant="primary" onClick={createTerminal} disabled={registryBusy}>
                  Add pending terminal
                </GlassBtn>
                <span className="text-xs text-gray-500 dark:text-slate-400">
                  Pending terminals have no credential and cannot sell. Prefer pairing by code below — the credential then goes straight to the counter and is never shown here.
                </span>
              </div>
            )}

            {/* Pairing + server identity (Phase 1B) */}
            <div className="mt-4 border-t border-gray-100 dark:border-slate-800 pt-3 space-y-3">
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <span className="font-semibold text-gray-900 dark:text-white">Pair a counter</span>
                {can.manage && (
                  <GlassBtn variant="primary" onClick={openPairing} disabled={registryBusy || !serverMode}>
                    Open pairing (5-minute code)
                  </GlassBtn>
                )}
                {!serverMode && (
                  <span className="text-gray-500 dark:text-slate-400">Turn server mode on first.</span>
                )}
                {identity && (
                  <span className="text-gray-500 dark:text-slate-400">
                    Secure connection (TLS):{" "}
                    <span className="font-semibold text-gray-900 dark:text-white">
                      {identity.tls?.listening ? `listening on port ${identity.tls.port}` : "not listening"}
                    </span>
                    {" • "}Discovery:{" "}
                    <span className="font-semibold text-gray-900 dark:text-white">
                      {identity.discovery?.advertising ? "advertising on this network" : "off"}
                    </span>
                    {identity.tls?.error ? ` • TLS error: ${identity.tls.error}` : ""}
                    {identity.discovery?.error ? ` • Discovery: ${identity.discovery.error}` : ""}
                  </span>
                )}
              </div>
              {pairingCode?.code && (
                <div className="rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 p-3 text-xs">
                  <div className="font-semibold text-emerald-700 dark:text-emerald-300">
                    Enter this code on the counter — valid 5 minutes, single use:
                  </div>
                  <div className="mt-1 text-3xl font-extrabold tracking-[0.3em] text-gray-900 dark:text-white">
                    {pairingCode.code}
                  </div>
                  <button type="button" className="mt-2 font-semibold text-blue-600" onClick={() => setPairingCode(null)}>
                    Hide code
                  </button>
                </div>
              )}
              {pairingRequests.filter((r) => r.status === "pending").length > 0 && (
                <div className="space-y-2">
                  {pairingRequests.filter((r) => r.status === "pending").map((r) => (
                    <div key={r.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-3 text-xs">
                      <span className="font-semibold text-gray-900 dark:text-white">
                        “{r.name}” wants to join
                      </span>
                      <span className="text-gray-500 dark:text-slate-400">
                        {r.hostname || ""}{r.ip ? ` • ${r.ip}` : ""}{r.shell_version ? ` • ${r.shell_version}` : ""}
                      </span>
                      {r.previously_revoked && (
                        <span className="font-semibold text-rose-600">
                          This device was revoked before — approve only if you recognise it.
                        </span>
                      )}
                      {can.manage && (
                        <>
                          <GlassBtn variant="primary" disabled={registryBusy} onClick={() => pairingDecision(r, "approve")}>Approve</GlassBtn>
                          <GlassBtn variant="ghost" disabled={registryBusy} onClick={() => pairingDecision(r, "reject")} className="text-rose-600">Reject</GlassBtn>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {identity?.identity?.fingerprint && (
                <div className="text-xs text-gray-500 dark:text-slate-400">
                  <div>
                    Server identity fingerprint (compare with the counter screen when pairing):{" "}
                    <span className="font-mono font-semibold break-all text-gray-900 dark:text-white">
                      {identity.identity.fingerprint}
                    </span>
                  </div>
                  {identity.identity.previous_fingerprint && (
                    <div className="mt-1">
                      Previous fingerprint (rotated {formatDateTime(identity.identity.rotated_at)}):{" "}
                      <span className="font-mono break-all">{identity.identity.previous_fingerprint}</span>
                    </div>
                  )}
                  {can.manage && (
                    <button type="button" className="mt-1 font-semibold text-blue-600" onClick={rotateIdentity} disabled={registryBusy}>
                      Rotate server identity…
                    </button>
                  )}
                </div>
              )}
            </div>
          </GlassCard>

          {/* Diagnostics cards */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {checks.map((check) => {
              const style = STATUS_STYLE[check.status] || STATUS_STYLE.ok;
              const Icon = style.icon;
              return (
                <GlassCard key={check.id} className="p-4 sm:p-5">
                  <div className="flex items-start gap-3">
                    <span className={`p-2 rounded-xl border ${style.bg}`}>
                      <Icon className={`w-5 h-5 ${style.color}`} />
                    </span>
                    <div className="min-w-0">
                      <h3 className="text-sm font-bold text-gray-900 dark:text-white">{check.title}</h3>
                      <p className="mt-1 text-xs text-gray-600 dark:text-slate-300 break-words">{check.summary}</p>
                      {check.hint && <p className="mt-1 text-xs text-gray-500 dark:text-slate-400">{check.hint}</p>}
                    </div>
                  </div>
                </GlassCard>
              );
            })}
          </div>

          {diagnostics && (
            <GlassCard className="p-4 sm:p-5">
              <GlassSectionHeader title="Server Details" />
              <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 text-xs">
                <div><div className="text-gray-500 dark:text-slate-400">Node.js</div><div className="font-semibold text-gray-900 dark:text-white">{diagnostics.node_version}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Hostname</div><div className="font-semibold text-gray-900 dark:text-white">{diagnostics.hostname}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Uptime</div><div className="font-semibold text-gray-900 dark:text-white">{Math.floor((diagnostics.uptime_seconds || 0) / 3600)}h {Math.floor(((diagnostics.uptime_seconds || 0) % 3600) / 60)}m</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Memory (RSS)</div><div className="font-semibold text-gray-900 dark:text-white">{diagnostics.memory?.rss_formatted}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Database</div><div className="font-semibold text-gray-900 dark:text-white">{diagnostics.database?.driver === 'sqlite' ? 'SQLite' : 'MySQL'} {diagnostics.database?.version} • {diagnostics.database?.tables} tables</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Database Size</div><div className="font-semibold text-gray-900 dark:text-white">{diagnostics.database?.size_formatted}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Disk Free</div><div className="font-semibold text-gray-900 dark:text-white">{diagnostics.disk?.free_formatted || "—"}</div></div>
                <div><div className="text-gray-500 dark:text-slate-400">Last Backup</div><div className="font-semibold text-gray-900 dark:text-white">{diagnostics.last_backup ? formatDateTime(diagnostics.last_backup.created_at) : "None yet"}</div></div>
                {backupEncryption && (
                  <div>
                    <div className="text-gray-500 dark:text-slate-400">Backup Encryption</div>
                    <div className={`font-semibold ${backupEncryption.enabled ? "text-emerald-600 dark:text-emerald-400" : "text-amber-600 dark:text-amber-400"}`}>
                      {backupEncryption.enabled ? "ON (AES-256-GCM)" : backupEncryption.pending ? "Setup pending — backups plain" : "OFF — backups plain"}
                    </div>
                    <button type="button" onClick={() => navigate("/backups")}
                      className="mt-0.5 text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline">
                      Manage in Backups →
                    </button>
                  </div>
                )}
              </div>
              <p className="mt-3 text-xs text-gray-500 dark:text-slate-400">
                Checked at {formatDateTime(diagnostics.checked_at)} • Data directory: {diagnostics.disk?.path}
              </p>
            </GlassCard>
          )}

          {/* Multi-terminal diagnostics (Phase 1D) — read-only */}
          {diagnostics?.multi_terminal && (
            <GlassCard className="p-4 sm:p-5">
              <GlassSectionHeader
                title="Multi-Terminal Diagnostics"
                right={<span className="text-xs text-gray-500 dark:text-slate-400">Read-only — manage terminals above</span>}
              />
              {(() => {
                const mt = diagnostics.multi_terminal;
                const wi = mt.writer_inventory;
                const yesNo = (v) => (v ? "Yes" : "No");
                return (
                  <>
                    <div className="mt-3 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 text-xs">
                      <div><div className="text-gray-500 dark:text-slate-400">Server Mode</div><div className="font-semibold text-gray-900 dark:text-white">{mt.server_mode ? "ON" : "OFF (standalone)"}</div></div>
                      <div><div className="text-gray-500 dark:text-slate-400">Seats Used</div><div className="font-semibold text-gray-900 dark:text-white">{mt.seats?.used ?? 0} / {mt.seats?.unlimited ? "Unlimited (legacy Platinum)" : (mt.seats?.allowed ?? "—")}</div></div>
                      <div><div className="text-gray-500 dark:text-slate-400">Pairing Code Open</div><div className="font-semibold text-gray-900 dark:text-white">{yesNo(mt.pairing?.code_open)}</div></div>
                      <div><div className="text-gray-500 dark:text-slate-400">Pending Pairing Requests</div><div className="font-semibold text-gray-900 dark:text-white">{mt.pairing?.pending_requests ?? 0}</div></div>
                      <div><div className="text-gray-500 dark:text-slate-400">Secure Connection (TLS)</div><div className="font-semibold text-gray-900 dark:text-white">{mt.tls?.listening ? `Listening on port ${mt.tls.port}` : "Not listening"}{mt.tls?.error ? ` — ${mt.tls.error}` : ""}</div></div>
                      <div><div className="text-gray-500 dark:text-slate-400">Discovery</div><div className="font-semibold text-gray-900 dark:text-white">{mt.discovery?.advertising ? `Advertising${mt.discovery.service ? ` (${mt.discovery.service})` : ""}` : "Off"}{mt.discovery?.error ? ` — ${mt.discovery.error}` : ""}</div></div>
                      <div><div className="text-gray-500 dark:text-slate-400">Idempotency Records</div><div className="font-semibold text-gray-900 dark:text-white">{mt.idempotency?.total ?? 0} total • {mt.idempotency?.tombstones ?? 0} tombstones • {mt.idempotency?.bodies_retained ?? 0} bodies retained</div></div>
                      <div><div className="text-gray-500 dark:text-slate-400">Writer Inventory</div><div className="font-semibold text-gray-900 dark:text-white">{wi ? `${wi.covered ?? 0} covered • ${wi.excluded ?? 0} excluded • ${wi.unclassified ?? 0} unclassified of ${wi.total ?? 0} mutating routes` : "Not available"}</div></div>
                    </div>
                    {wi?.by_category && Object.keys(wi.by_category).length > 0 && (
                      <p className="mt-2 text-xs text-gray-500 dark:text-slate-400">
                        Excluded writers by category: {Object.entries(wi.by_category).map(([k, v]) => `${k} ${v}`).join(" • ")}
                        {typeof wi.operations === "number" ? ` • ${wi.operations} covered operations` : ""}
                      </p>
                    )}
                    <p className="mt-2 text-xs text-gray-500 dark:text-slate-400">
                      Server fingerprint:{" "}
                      <span className="font-mono font-semibold break-all text-gray-900 dark:text-white">
                        {mt.server_fingerprint || "—"}
                      </span>
                    </p>
                    {(mt.terminals || []).length === 0 ? (
                      <p className="mt-3 text-sm text-gray-500 dark:text-slate-400">No terminals registered.</p>
                    ) : (
                      <div className="mt-3 overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                              <th className="py-2 pr-3 font-semibold">Terminal</th>
                              <th className="py-2 pr-3 font-semibold">Status</th>
                              <th className="py-2 pr-3 font-semibold">Online</th>
                              <th className="py-2 font-semibold">Last Seen</th>
                            </tr>
                          </thead>
                          <tbody>
                            {mt.terminals.map((t) => (
                              <tr key={t.id} className="border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-200">
                                <td className="py-2 pr-3 font-semibold text-gray-900 dark:text-white">
                                  {t.name}{t.is_server ? " (this PC)" : ""} <span className="font-normal text-gray-500 dark:text-slate-400">#{t.id}</span>
                                </td>
                                <td className="py-2 pr-3">{t.status}</td>
                                <td className="py-2 pr-3">{t.online ? "Online" : "Offline"}</td>
                                <td className="py-2">{t.is_server ? "Online now" : formatDateTime(t.last_seen_at)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                );
              })()}
            </GlassCard>
          )}

          {/* Connected sessions */}
          <GlassCard className="p-4 sm:p-5">
            <GlassSectionHeader
              title={`Connected Sessions (${sessions.length})`}
              right={<span className="text-xs text-gray-500 dark:text-slate-400">Active Sanctum tokens — full token values are never shown</span>}
            />
            {sessions.length === 0 ? (
              <p className="mt-3 text-sm text-gray-500 dark:text-slate-400">No active sessions found.</p>
            ) : (
              <div className="mt-3 overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                      <th className="py-2 pr-3 font-semibold">User</th>
                      <th className="py-2 pr-3 font-semibold">Device</th>
                      <th className="py-2 pr-3 font-semibold">Token Preview</th>
                      <th className="py-2 pr-3 font-semibold">Last Used</th>
                      <th className="py-2 pr-3 font-semibold">Expires</th>
                      <th className="py-2 pr-3 font-semibold">Status</th>
                      <th className="py-2 font-semibold text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((s) => (
                      <tr key={s.id} className="border-b border-gray-100 dark:border-slate-800 text-gray-700 dark:text-slate-200">
                        <td className="py-2 pr-3">
                          <div className="font-semibold text-gray-900 dark:text-white">{s.user?.name || "—"}</div>
                          <div className="text-gray-500 dark:text-slate-400">{s.user?.email || ""}</div>
                        </td>
                        <td className="py-2 pr-3">
                          <div>{s.device_label || s.name}</div>
                          <div className="text-gray-500 dark:text-slate-400">
                            {s.last_ip || ""}{s.terminal_id ? ` • Terminal #${s.terminal_id}` : ""}
                          </div>
                        </td>
                        <td className="py-2 pr-3 font-mono">{s.token_preview || "—"}</td>
                        <td className="py-2 pr-3">{formatDateTime(s.last_used_at)}</td>
                        <td className="py-2 pr-3">{formatDateTime(s.expires_at)}</td>
                        <td className="py-2 pr-3">
                          {s.is_current ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-50 dark:bg-blue-950/40 text-blue-600 border border-blue-200 dark:border-blue-800 font-semibold">This session</span>
                          ) : s.is_expired ? (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-rose-50 dark:bg-rose-950/40 text-rose-600 border border-rose-200 dark:border-rose-800 font-semibold">Expired</span>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 border border-emerald-200 dark:border-emerald-800 font-semibold">Active</span>
                          )}
                        </td>
                        <td className="py-2 text-right">
                          {can.manage && !s.is_current && (
                            <GlassBtn variant="ghost" onClick={() => revokeSession(s.id, `${s.user?.name || "User"} — ${s.device_label || s.name}`)} className="inline-flex items-center gap-1 text-rose-600">
                              <TrashIcon className="w-3.5 h-3.5" /> Revoke
                            </GlassBtn>
                          )}
                          {can.manage && s.user?.id && (
                            <GlassBtn variant="ghost" onClick={() => logoutEverywhere(s.user.id, s.user?.name || "User")} className="inline-flex items-center gap-1 text-rose-600">
                              Log out everywhere
                            </GlassBtn>
                          )}
                          {!can.manage && <span className="text-gray-400">—</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </GlassCard>

          {/* Database export / import */}
          <GlassCard className="p-4 sm:p-5">
            <GlassSectionHeader title="Database Export / Import" />
            <div className="mt-3 grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-xl border border-gray-200 dark:border-slate-700 p-4">
                <div className="flex items-center gap-2">
                  <CloudArrowDownIcon className="w-5 h-5 text-blue-600" />
                  <h3 className="text-sm font-bold text-gray-900 dark:text-white">Export Database</h3>
                </div>
                <p className="mt-1 text-xs text-gray-500 dark:text-slate-400">
                  Creates a full dump (.sql) of the <span className="font-mono">karobar</span> database
                  via the Backups module and downloads it.
                </p>
                <div className="mt-3">
                  <GlassBtn variant="primary" onClick={exportDatabase} disabled={!can.manage || exporting}>
                    {exporting ? "Exporting…" : "Download Database Export (.sql)"}
                  </GlassBtn>
                </div>
              </div>

              <div className="rounded-xl border border-gray-200 dark:border-slate-700 p-4">
                <div className="flex items-center gap-2">
                  <CloudArrowUpIcon className="w-5 h-5 text-amber-600" />
                  <h3 className="text-sm font-bold text-gray-900 dark:text-white">Import Database / SQLite</h3>
                </div>
                <p className="mt-1 text-xs text-gray-500 dark:text-slate-400">
                  Restore a <span className="font-mono">.sql</span> dump (preserves your current login session,
                  password-confirmed) or import a <span className="font-mono">.sqlite</span>,{" "}
                  <span className="font-mono">.db</span>, <span className="font-mono">.sqlite3</span>,{" "}
                  <span className="font-mono">.sql.gz</span>, or <span className="font-mono">.csv</span> file
                  in the table-selector modal.
                </p>
                <div className="mt-3 space-y-2">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".sql,.txt,.sqlite,.db,.sqlite3,.sql.gz,.gz,.csv"
                    onChange={(e) => {
                      const f = e.target.files?.[0] || null;
                      setImportFile(f);
                      if (isMigrationFile(f)) {
                        setSqliteModalFile(f);
                        setShowSqliteStudio(true);
                      }
                    }}
                    className="block w-full text-xs text-gray-600 dark:text-slate-300 file:mr-2 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-blue-50 file:text-blue-700 dark:file:bg-blue-950 dark:file:text-blue-300"
                  />
                  {!isMigrationFile(importFile) && (
                    <input
                      type="password"
                      value={importPassword}
                      onChange={(e) => setImportPassword(e.target.value)}
                      placeholder="Your account password (to confirm .sql restore)"
                      autoComplete="current-password"
                      className="w-full px-3 py-2 rounded-xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs text-gray-900 dark:text-white"
                    />
                  )}
                  <div className="flex flex-wrap gap-2">
                    <GlassBtn
                      variant="primary"
                      onClick={importDatabase}
                      disabled={(!isMigrationFile(importFile) && !can.manage) || importing || !importFile}
                    >
                      {importing
                        ? "Importing…"
                        : isMigrationFile(importFile)
                          ? "Open Importer & Table Selector"
                          : "Import Selected File"}
                    </GlassBtn>
                    <GlassBtn
                      onClick={() => {
                        setSqliteModalFile(isMigrationFile(importFile) ? importFile : null);
                        setShowSqliteStudio(true);
                      }}
                    >
                      <CircleStackIcon className="w-4 h-4 text-emerald-600" />
                      SQLite / Table Importer
                    </GlassBtn>
                  </div>
                  <p className="flex items-start gap-1 text-xs text-gray-500 dark:text-slate-400">
                    <ShieldCheckIcon className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>
                      .sql restores run through the Backups module; .sqlite / .db imports open in a clean modal with table &amp; column selection.
                    </span>
                  </p>
                </div>
              </div>
            </div>
            {!can.manage && (
              <p className="mt-3 text-xs text-amber-600 flex items-center gap-1">
                <ClockIcon className="w-3.5 h-3.5" />
                You can view this dashboard, but export, import and session revoke need the server.manage permission.
              </p>
            )}
          </GlassCard>

          {showSqliteStudio && (
            <div
              className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-3 sm:p-6"
              onClick={(e) => {
                if (e.target === e.currentTarget) setShowSqliteStudio(false);
              }}
            >
              <div className="w-full max-w-6xl max-h-[92vh] overflow-y-auto rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900 shadow-2xl p-4 sm:p-6">
                <SqliteImportPage
                  embedded
                  initialFile={sqliteModalFile}
                  onClose={() => {
                    setShowSqliteStudio(false);
                    loadAll();
                  }}
                />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
