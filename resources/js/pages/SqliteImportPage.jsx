// SQLite Database Import & Migration Studio — Node port of the .NET
// SqliteImportPage.jsx + SqliteImportSetting.jsx wizard.
// Flow: unlock (Software Admin password) -> upload (.sqlite/.db/.sql/
// .sql.gz/.csv) -> per-table target mapping + preview -> commit (merge
// only; existing data is never truncated).
// NOTE FOR COORDINATOR: wire this page in resources/js/routes/index.jsx
// (registerLazy + <Route> inside the ProtectedRoute shell) and add the nav
// entry in ClassicSidebar.jsx. The backend permission is
// "sqlite-import.manage" (add it to server/src/seed.js PERMISSIONS).
import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useNavigate } from "react-router-dom";
import axios from "axios";
import toast from "react-hot-toast";
import { usePermissions } from "@/api/usePermissions.js";
import { useTheme } from "@/context/ThemeContext.jsx";
import { GlassCard, GlassInput, GlassBtn } from "@/components/Glass.jsx";
import { IconDatabase as CircleStackIcon, IconArrowLeft as ArrowLeftIcon, IconShieldCheck as ShieldCheckIcon, IconLock as LockClosedIcon, IconLockOpen as LockOpenIcon, IconKey as KeyIcon, IconAlertTriangle as ExclamationTriangleIcon, IconEye as EyeIcon, IconEyeOff as EyeSlashIcon, IconUpload as ArrowUpTrayIcon, IconCircleCheck as CheckCircleIcon, IconTable as TableCellsIcon, IconTrash as TrashIcon, IconChevronDown as ChevronDownIcon, IconChevronUp as ChevronUpIcon } from "@tabler/icons-react";

const SW_ADMIN_TOKEN_STORAGE_KEY = "karobar_sw_admin_sqlite_token";
const PREVIEW_LIMIT = 10;

export default function SqliteImportPage({ embedded = false, onClose = null, initialFile = null } = {}) {
  const navigate = useNavigate();
  const { isDark } = useTheme();
  const { loading: permsLoading, roles, has } = usePermissions();
  const fileInputRef = useRef(null);
  const autoUploadedRef = useRef(null);

  const [unlockToken, setUnlockToken] = useState(() => {
    try {
      return sessionStorage.getItem(SW_ADMIN_TOKEN_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  });
  const [masterPassword, setMasterPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState("");

  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [session, setSession] = useState(null);
  const [tableConfigs, setTableConfigs] = useState({});
  const [expandedTable, setExpandedTable] = useState(null);
  const [previewLoadingTable, setPreviewLoadingTable] = useState(null);
  const [tableSearch, setTableSearch] = useState("");
  const [conflictPolicy, setConflictPolicy] = useState("upsert");
  const [committing, setCommitting] = useState(false);
  const [commitProgress, setCommitProgress] = useState(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [importResult, setImportResult] = useState(null);

  const isApplicationAdmin = useMemo(
    () =>
      !permsLoading &&
      Boolean(
        roles?.has("Admin") ||
          roles?.has("Super Admin") ||
          roles?.has("admin") ||
          roles?.has("super-admin")
      ),
    [permsLoading, roles]
  );
  const canImport = isApplicationAdmin || has("sqlite-import.manage");

  useEffect(() => {
    if (unlockToken) {
      axios.defaults.headers.common["X-Software-Admin-Token"] = unlockToken;
    } else {
      delete axios.defaults.headers.common["X-Software-Admin-Token"];
    }
  }, [unlockToken]);

  const swHeaders = useCallback(
    (extra = {}) => ({
      ...(unlockToken ? { "X-Software-Admin-Token": unlockToken } : {}),
      ...extra,
    }),
    [unlockToken]
  );

  const handleLock = useCallback((reasonMessage = null) => {
    try {
      sessionStorage.removeItem(SW_ADMIN_TOKEN_STORAGE_KEY);
    } catch {
      /* ignore storage errors */
    }
    delete axios.defaults.headers.common["X-Software-Admin-Token"];
    setUnlockToken("");
    setMasterPassword("");
    setUnlockError(typeof reasonMessage === "string" ? reasonMessage : "");
    setSession(null);
    setTableConfigs({});
    if (typeof reasonMessage !== "string") toast.success("Software Admin session locked.");
  }, []);

  const handleLockedResponse = useCallback(
    (err) => {
      if (err?.response?.status === 403 && err?.response?.data?.software_admin_locked) {
        handleLock(err?.response?.data?.message || "Software Admin authorization required.");
        return true;
      }
      return false;
    },
    [handleLock]
  );

  const handleUnlockSubmit = async (e) => {
    e.preventDefault();
    if (!masterPassword) {
      setUnlockError("Please enter the Software Admin password.");
      return;
    }
    setUnlocking(true);
    setUnlockError("");
    try {
      const { data } = await axios.post("/api/settings/sqlite-import/unlock", {
        password: masterPassword,
      });
      const token = data?.unlock_token || "";
      if (!token) throw new Error("Failed to issue Software Admin unlock token.");
      try {
        sessionStorage.setItem(SW_ADMIN_TOKEN_STORAGE_KEY, token);
      } catch {
        /* ignore storage errors */
      }
      axios.defaults.headers.common["X-Software-Admin-Token"] = token;
      setUnlockToken(token);
      setMasterPassword("");
      toast.success(data.message || "Software Admin access unlocked.");
    } catch (err) {
      const msg =
        err?.response?.data?.message ||
        err?.response?.data?.errors?.password?.[0] ||
        "Invalid Software Admin password.";
      setUnlockError(msg);
      toast.error(msg);
    } finally {
      setUnlocking(false);
    }
  };

  const initializeSessionState = (data) => {
    setSession(data);
    setImportResult(null);
    setExpandedTable(null);
    const initial = {};
    (data.importable_tables || []).forEach((tbl) => {
      const colMap = {};
      const defaultsMap = {};
      (tbl.column_mappings || []).forEach((cm) => {
        colMap[cm.target_column] = cm.source_column || "";
        if (cm.static_value !== undefined && cm.static_value !== null) {
          defaultsMap[cm.target_column] = String(cm.static_value);
        }
      });
      initial[tbl.source_table] = {
        source_table: tbl.source_table,
        target_table: tbl.target_table || "",
        enabled: Boolean(tbl.target_table),
        row_count: tbl.row_count || 0,
        match_type: tbl.match_type || "unmapped",
        confidence: tbl.confidence || 0,
        stage: tbl.stage ?? 6,
        source_columns: tbl.source_columns || [],
        column_mappings: tbl.column_mappings || [],
        unmapped_source_columns: tbl.unmapped_source_columns || [],
        sample_rows: tbl.sample_rows || [],
        columns: colMap,
        defaults: defaultsMap,
      };
    });
    setTableConfigs(initial);
  };

  const handleFileUpload = async (file) => {
    if (!file) return;
    setUploading(true);
    setImportResult(null);
    try {
      const fd = new FormData();
      fd.append("database_file", file);
      const { data } = await axios.post("/api/settings/sqlite-import/upload", fd, {
        headers: swHeaders({ "Content-Type": "multipart/form-data" }),
      });
      initializeSessionState(data);
      toast.success(data.message || "Database analyzed successfully.");
    } catch (err) {
      if (handleLockedResponse(err)) return;
      toast.error(
        err?.response?.data?.message ||
          err?.response?.data?.errors?.database_file?.[0] ||
          "Failed to inspect the file."
      );
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  useEffect(() => {
    if (!unlockToken || !initialFile || autoUploadedRef.current === initialFile) return;
    autoUploadedRef.current = initialFile;
    handleFileUpload(initialFile);
  }, [unlockToken, initialFile]);

  const handleCancelSession = async () => {
    if (session?.session_token) {
      try {
        await axios.delete(`/api/settings/sqlite-import/${session.session_token}`, {
          headers: swHeaders(),
        });
      } catch {
        /* ignore cleanup errors */
      }
    }
    setSession(null);
    setTableConfigs({});
    setExpandedTable(null);
    setImportResult(null);
  };

  const handleTargetTableChange = async (sourceTable, newTargetTable) => {
    if (!session?.session_token) return;
    if (!newTargetTable) {
      setTableConfigs((prev) => ({
        ...prev,
        [sourceTable]: { ...prev[sourceTable], target_table: "", enabled: false, column_mappings: [], sample_rows: [] },
      }));
      return;
    }
    setPreviewLoadingTable(sourceTable);
    try {
      const { data } = await axios.post(
        "/api/settings/sqlite-import/preview-table",
        { session_token: session.session_token, source_table: sourceTable, target_table: newTargetTable },
        { headers: swHeaders() }
      );
      const colMap = {};
      const defaultsMap = {};
      (data.column_mappings || []).forEach((cm) => {
        colMap[cm.target_column] = cm.source_column || "";
        if (cm.static_value !== undefined && cm.static_value !== null) {
          defaultsMap[cm.target_column] = String(cm.static_value);
        }
      });
      setTableConfigs((prev) => ({
        ...prev,
        [sourceTable]: {
          ...prev[sourceTable],
          target_table: newTargetTable,
          enabled: true,
          match_type: sourceTable.toLowerCase() === newTargetTable.toLowerCase() ? "exact" : "manual",
          confidence: 100,
          column_mappings: data.column_mappings || [],
          unmapped_source_columns: data.unmapped_source_columns || [],
          sample_rows: data.sample_rows || [],
          columns: colMap,
          defaults: defaultsMap,
        },
      }));
      setExpandedTable(sourceTable);
      toast.success(`Mapped "${sourceTable}" → "${newTargetTable}"`);
    } catch (err) {
      if (handleLockedResponse(err)) return;
      toast.error(err?.response?.data?.message || "Failed to preview target table mapping.");
    } finally {
      setPreviewLoadingTable(null);
    }
  };

  const handleRefreshPreview = async (sourceTable) => {
    const tbl = tableConfigs[sourceTable];
    if (!tbl || !tbl.target_table || !session?.session_token) return;
    setPreviewLoadingTable(sourceTable);
    try {
      const cleanDefaults = {};
      Object.entries(tbl.defaults || {}).forEach(([k, v]) => {
        if (v !== "" && v !== undefined && v !== null) cleanDefaults[k] = v;
      });
      const { data } = await axios.post(
        "/api/settings/sqlite-import/preview-table",
        {
          session_token: session.session_token,
          source_table: sourceTable,
          target_table: tbl.target_table,
          custom_columns: tbl.columns,
          custom_defaults: cleanDefaults,
        },
        { headers: swHeaders() }
      );
      setTableConfigs((prev) => ({
        ...prev,
        [sourceTable]: {
          ...prev[sourceTable],
          column_mappings: data.column_mappings || [],
          unmapped_source_columns: data.unmapped_source_columns || [],
          sample_rows: data.sample_rows || [],
        },
      }));
      toast.success(`Preview refreshed for "${sourceTable}"`);
    } catch (err) {
      if (handleLockedResponse(err)) return;
      toast.error(err?.response?.data?.message || "Failed to refresh preview.");
    } finally {
      setPreviewLoadingTable(null);
    }
  };

  const enabledTablesList = useMemo(
    () => Object.values(tableConfigs).filter((t) => t.enabled && t.target_table),
    [tableConfigs]
  );
  const totalRowsToImport = useMemo(
    () => enabledTablesList.reduce((acc, t) => acc + (t.row_count || 0), 0),
    [enabledTablesList]
  );
  const filteredTables = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    const list = Object.values(tableConfigs);
    if (!q) return list;
    return list.filter(
      (t) =>
        t.source_table.toLowerCase().includes(q) ||
        (t.target_table || "").toLowerCase().includes(q)
    );
  }, [tableConfigs, tableSearch]);

  const handleExecuteImport = async () => {
    if (enabledTablesList.length === 0) {
      toast.error("Please enable at least one table to import.");
      return;
    }
    setCommitting(true);
    setCommitProgress({
      status: "running",
      total_tables: enabledTablesList.length,
      completed_tables: 0,
      current_table: enabledTablesList[0]?.target_table || "",
      total_rows: totalRowsToImport,
      processed_rows: 0,
      inserted: 0,
      updated: 0,
      skipped: 0,
    });
    const token = session.session_token;
    const pollId = setInterval(async () => {
      try {
        const { data: prog } = await axios.get(`/api/settings/sqlite-import/progress/${token}`, {
          headers: swHeaders(),
        });
        if (prog && prog.status === "running") setCommitProgress(prog);
      } catch {
        /* ignore transient poll errors */
      }
    }, 600);
    try {
      const payloadTables = {};
      Object.values(tableConfigs).forEach((tbl) => {
        const cleanDefaults = {};
        Object.entries(tbl.defaults || {}).forEach(([k, v]) => {
          if (v !== "" && v !== undefined && v !== null) cleanDefaults[k] = v;
        });
        payloadTables[tbl.source_table] = {
          enabled: Boolean(tbl.enabled && tbl.target_table),
          target_table: tbl.target_table,
          columns: tbl.columns || {},
          defaults: cleanDefaults,
        };
      });
      const { data } = await axios.post(
        "/api/settings/sqlite-import/commit",
        {
          session_token: token,
          options: { mode: "merge", conflict_policy: conflictPolicy, tables: payloadTables },
        },
        { headers: swHeaders() }
      );
      setConfirmOpen(false);
      setImportResult(data);
      setSession(null);
      setTableConfigs({});
      toast.success(data.message || "Database imported successfully!");
    } catch (err) {
      if (handleLockedResponse(err)) {
        setConfirmOpen(false);
        return;
      }
      toast.error(err?.response?.data?.message || "Database import failed.");
    } finally {
      clearInterval(pollId);
      setCommitting(false);
      setCommitProgress(null);
    }
  };

  if (permsLoading) {
    return (
      <div className="w-full max-w-2xl mx-auto py-14 px-4 text-center text-sm text-gray-500">
        Loading…
      </div>
    );
  }

  if (!canImport) {
    return (
      <div className="w-full max-w-2xl mx-auto py-14 px-4">
        <GlassCard className="p-8 text-center space-y-4">
          <div className="w-14 h-14 rounded-2xl mx-auto flex items-center justify-center bg-rose-500/15 text-rose-500 border border-rose-500/25">
            <ExclamationTriangleIcon className="w-7 h-7" />
          </div>
          <h2 className="text-lg font-extrabold tracking-tight">Access Restricted to Software Administrator</h2>
          <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 max-w-md mx-auto">
            This utility is not available to standard user accounts. Only an Application Administrator with Software
            Administrator credentials can access the SQLite Database Import Studio.
          </p>
          <div className="pt-2">
            {embedded && onClose ? (
              <GlassBtn variant="primary" onClick={onClose}>
                Close Studio
              </GlassBtn>
            ) : (
              <GlassBtn variant="primary" onClick={() => navigate("/dashboard")}>
                <ArrowLeftIcon className="w-4 h-4" /> Return to Dashboard
              </GlassBtn>
            )}
          </div>
        </GlassCard>
      </div>
    );
  }

  const isUnlocked = Boolean(unlockToken);

  return (
    <div className="w-full max-w-none space-y-5">
      {/* Header */}
      <GlassCard className="p-4 sm:p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3.5 min-w-0">
          <div className="w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 bg-blue-500/15 text-blue-500">
            <CircleStackIcon className="w-6 h-6" />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg sm:text-xl font-extrabold tracking-tight truncate">
                SQLite Database Import &amp; Migration Studio
              </h1>
              {isUnlocked ? (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border border-emerald-500/25">
                  <LockOpenIcon className="w-3.5 h-3.5" /> Software Admin Unlocked
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/25">
                  <LockClosedIcon className="w-3.5 h-3.5" /> Locked — Software Admin Only
                </span>
              )}
            </div>
            <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 mt-0.5">
              Import legacy SQLite databases, SQL dumps, or Abuzar Waseela CSV exports with interactive table &amp;
              column mapping. <code className="font-mono">users</code>, roles and licenses are strictly protected.
              Merge only — existing data is never truncated.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          {isUnlocked && (
            <GlassBtn onClick={() => handleLock()} className="border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-300">
              <LockClosedIcon className="w-4 h-4" /> Lock Software Admin
            </GlassBtn>
          )}
          {embedded ? (
            onClose && (
              <GlassBtn onClick={onClose}>
                Close Studio
              </GlassBtn>
            )
          ) : (
            <GlassBtn onClick={() => navigate("/settings")}>
              <ArrowLeftIcon className="w-4 h-4" /> Back to Settings
            </GlassBtn>
          )}
        </div>
      </GlassCard>

      {/* Unlock gate */}
      {!isUnlocked ? (
        <div className="w-full max-w-xl mx-auto py-8">
          <GlassCard className="p-6 sm:p-8 shadow-lg">
            <div className="flex flex-col items-center text-center">
              <div className="w-16 h-16 rounded-2xl flex items-center justify-center bg-amber-500/15 text-amber-500 border border-amber-500/30 mb-4">
                <LockClosedIcon className="w-8 h-8" />
              </div>
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-[11px] font-bold uppercase tracking-wider bg-amber-500/15 text-amber-600 dark:text-amber-400 border border-amber-500/25 mb-2.5">
                <ShieldCheckIcon className="w-3.5 h-3.5" /> Software Admin Security Gate
              </span>
              <h2 className="text-lg sm:text-xl font-extrabold tracking-tight">
                Software Administrator Authorization Required
              </h2>
              <p className="text-xs sm:text-sm text-gray-500 dark:text-slate-400 mt-2 max-w-md leading-relaxed">
                Enter your account password to unlock this database migration utility. The password is verified
                against your own account — nothing new is stored.
              </p>
            </div>
            <form onSubmit={handleUnlockSubmit} className="mt-6 space-y-4">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-gray-600 dark:text-slate-300 mb-1.5">
                  Software Admin Password
                </label>
                <div className="relative">
                  <div className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-3.5 text-gray-400">
                    <KeyIcon className="w-4 h-4" />
                  </div>
                  <GlassInput
                    type={showPassword ? "text" : "password"}
                    value={masterPassword}
                    onChange={(e) => {
                      setMasterPassword(e.target.value);
                      if (unlockError) setUnlockError("");
                    }}
                    placeholder="Enter Software Admin password..."
                    autoComplete="off"
                    autoFocus
                    className="w-full pl-10 pr-10 py-2.5 text-sm font-medium"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((p) => !p)}
                    tabIndex={-1}
                    className="absolute inset-y-0 right-0 flex items-center pr-3 text-gray-400 hover:text-gray-600 dark:hover:text-slate-200 cursor-pointer"
                    title={showPassword ? "Hide password" : "Show password"}
                  >
                    {showPassword ? <EyeSlashIcon className="w-4 h-4" /> : <EyeIcon className="w-4 h-4" />}
                  </button>
                </div>
                {unlockError && (
                  <p className="mt-2 text-xs font-semibold text-rose-500 flex items-center gap-1.5">
                    <ExclamationTriangleIcon className="w-4 h-4 shrink-0" />
                    <span>{unlockError}</span>
                  </p>
                )}
              </div>
              <div className="flex items-center justify-end gap-2.5 pt-2">
                <GlassBtn type="button" onClick={() => navigate("/dashboard")}>
                  Cancel
                </GlassBtn>
                <GlassBtn type="submit" variant="primary" disabled={unlocking}>
                  <LockOpenIcon className="w-4 h-4" />
                  {unlocking ? "Verifying..." : "Unlock SQLite Import Studio"}
                </GlassBtn>
              </div>
            </form>
          </GlassCard>
        </div>
      ) : (
        <>
          {/* Import result */}
          {importResult && (
            <GlassCard className="p-5 space-y-3">
              <div className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400 font-bold">
                <CheckCircleIcon className="w-5 h-5" /> Import complete
              </div>
              <div className="text-xs sm:text-sm text-gray-600 dark:text-slate-300">
                Inserted <b>{importResult.totals?.inserted ?? 0}</b> · Updated{" "}
                <b>{importResult.totals?.updated ?? 0}</b> · Skipped{" "}
                <b>{importResult.totals?.skipped ?? 0}</b>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                      <th className="py-1.5 pr-3">Source table</th>
                      <th className="py-1.5 pr-3">Target table</th>
                      <th className="py-1.5 pr-3 text-right">Inserted</th>
                      <th className="py-1.5 pr-3 text-right">Updated</th>
                      <th className="py-1.5 text-right">Skipped</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(importResult.tables || []).map((t) => (
                      <tr key={t.source_table} className="border-b border-gray-100 dark:border-slate-800">
                        <td className="py-1.5 pr-3 font-mono">{t.source_table}</td>
                        <td className="py-1.5 pr-3 font-mono">{t.target_table}</td>
                        <td className="py-1.5 pr-3 text-right">{t.inserted}</td>
                        <td className="py-1.5 pr-3 text-right">{t.updated}</td>
                        <td className="py-1.5 text-right">{t.skipped}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {(importResult.tables || []).some((t) => (t.errors || []).length) && (
                <div className="text-xs text-amber-600 dark:text-amber-400 space-y-1">
                  {(importResult.tables || []).flatMap((t) =>
                    (t.errors || []).map((e, i) => (
                      <p key={`${t.source_table}-${i}`}>
                        <b className="font-mono">{t.source_table}:</b> {e}
                      </p>
                    ))
                  )}
                </div>
              )}
            </GlassCard>
          )}

          {/* Upload */}
          {!session && (
            <GlassCard className="p-5 space-y-4">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragActive(false);
                  const f = e.dataTransfer?.files?.[0];
                  if (f) handleFileUpload(f);
                }}
                className={`rounded-2xl border-2 border-dashed p-8 text-center transition ${
                  dragActive
                    ? "border-blue-500 bg-blue-500/10"
                    : "border-gray-300 dark:border-slate-600"
                }`}
              >
                <ArrowUpTrayIcon className="w-8 h-8 mx-auto text-gray-400 mb-3" />
                <p className="text-sm font-semibold">Drop a SQLite database, SQL dump, or Waseela CSV here</p>
                <p className="text-xs text-gray-500 dark:text-slate-400 mt-1">
                  .sqlite · .sqlite3 · .db · .sql · .sql.gz · .csv — max 1 GB upload (.sql / .csv text capped at 256 MB; up to 1,000,000 rows committed per table)
                </p>
                <div className="pt-4">
                  <GlassBtn variant="primary" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
                    <ArrowUpTrayIcon className="w-4 h-4" />
                    {uploading ? "Analyzing…" : "Choose File"}
                  </GlassBtn>
                  <input
                    ref={fileInputRef}
                    type="file"
                    className="hidden"
                    accept=".sqlite,.sqlite3,.db,.db3,.sql,.gz,.csv"
                    onChange={(e) => handleFileUpload(e.target.files?.[0])}
                  />
                </div>
              </div>
              <p className="text-[11px] text-gray-500 dark:text-slate-400">
                The file is staged on the server only for this import session and deleted when you commit or cancel.
                Tables named users, roles, permissions, licenses and other auth tables are never imported.
              </p>
            </GlassCard>
          )}

          {/* Session / table mapping */}
          {session && (
            <div className="space-y-5">
              <GlassCard className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-sm font-bold truncate">
                    {session.file_name}{" "}
                    <span className="font-normal text-gray-500 dark:text-slate-400">
                      ({session.file_type}
                      {session.detected_profile ? ` · ${session.detected_profile}` : ""})
                    </span>
                  </p>
                  <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
                    {session.importable_tables?.length || 0} importable tables ·{" "}
                    {enabledTablesList.length} enabled · {totalRowsToImport.toLocaleString()} rows selected
                    {(session.skipped_tables || []).length > 0 &&
                      ` · ${session.skipped_tables.length} skipped`}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <GlassInput
                    placeholder="Search tables…"
                    value={tableSearch}
                    onChange={(e) => setTableSearch(e.target.value)}
                    className="w-44 text-xs py-2"
                  />
                  <GlassBtn onClick={handleCancelSession} className="text-rose-500">
                    <TrashIcon className="w-4 h-4" /> Cancel Session
                  </GlassBtn>
                </div>
              </GlassCard>

              {(session.skipped_tables || []).length > 0 && (
                <GlassCard className="p-4 text-xs text-amber-600 dark:text-amber-400 space-y-1">
                  <p className="font-bold">Skipped tables</p>
                  {session.skipped_tables.map((s) => (
                    <p key={s.table}>
                      <span className="font-mono">{s.table}</span> — {s.reason}
                    </p>
                  ))}
                </GlassCard>
              )}

              {filteredTables.map((tbl) => {
                const cfg = tableConfigs[tbl.source_table];
                if (!cfg) return null;
                const expanded = expandedTable === tbl.source_table;
                return (
                  <GlassCard key={tbl.source_table} className="p-4 space-y-3">
                    <div className="flex flex-wrap items-center gap-3">
                      <input
                        type="checkbox"
                        checked={Boolean(cfg.enabled && cfg.target_table)}
                        disabled={!cfg.target_table}
                        onChange={(e) =>
                          setTableConfigs((prev) => ({
                            ...prev,
                            [tbl.source_table]: { ...prev[tbl.source_table], enabled: e.target.checked },
                          }))
                        }
                        className="w-4 h-4 accent-blue-600 cursor-pointer"
                      />
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-bold font-mono truncate">{tbl.source_table}</p>
                        <p className="text-[11px] text-gray-500 dark:text-slate-400">
                          {(tbl.row_count || 0).toLocaleString()} rows · {tbl.match_type}
                          {tbl.confidence ? ` · ${tbl.confidence}% confidence` : ""} · Stage {tbl.stage ?? 6}
                        </p>
                      </div>
                      <select
                        value={cfg.target_table || ""}
                        onChange={(e) => handleTargetTableChange(tbl.source_table, e.target.value)}
                        className="g-input text-xs py-2 pr-8 max-w-[220px]"
                      >
                        <option value="">— Do Not Import —</option>
                        {(session.available_target_tables || []).map((t) => (
                          <option key={t.table} value={t.table}>
                            {t.table} (Stage {t.stage})
                          </option>
                        ))}
                      </select>
                      <GlassBtn
                        onClick={() => setExpandedTable(expanded ? null : tbl.source_table)}
                        disabled={!cfg.target_table}
                      >
                        {expanded ? <ChevronUpIcon className="w-4 h-4" /> : <ChevronDownIcon className="w-4 h-4" />}
                        {expanded ? "Hide Preview" : "Preview"}
                      </GlassBtn>
                    </div>

                    {expanded && cfg.target_table && (
                      <div className="space-y-3 pt-1">
                        <div className="flex items-center justify-between">
                          <p className="text-xs font-bold flex items-center gap-1.5">
                            <TableCellsIcon className="w-4 h-4" /> Column mapping →{" "}
                            <span className="font-mono">{cfg.target_table}</span>
                          </p>
                          <GlassBtn
                            onClick={() => handleRefreshPreview(tbl.source_table)}
                            disabled={previewLoadingTable === tbl.source_table}
                          >
                            {previewLoadingTable === tbl.source_table ? "Loading…" : "Refresh Preview"}
                          </GlassBtn>
                        </div>
                        <div className="overflow-x-auto">
                          <table className="w-full text-xs">
                            <thead>
                              <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                                <th className="py-1.5 pr-3">Target column</th>
                                <th className="py-1.5 pr-3">Source column</th>
                                <th className="py-1.5 pr-3">Default value</th>
                                <th className="py-1.5">Required</th>
                              </tr>
                            </thead>
                            <tbody>
                              {(cfg.column_mappings || []).map((cm) => (
                                <tr key={cm.target_column} className="border-b border-gray-100 dark:border-slate-800">
                                  <td className="py-1.5 pr-3 font-mono">{cm.target_column}</td>
                                  <td className="py-1.5 pr-3">
                                    <select
                                      value={cfg.columns?.[cm.target_column] || ""}
                                      onChange={(e) =>
                                        setTableConfigs((prev) => ({
                                          ...prev,
                                          [tbl.source_table]: {
                                            ...prev[tbl.source_table],
                                            columns: {
                                              ...prev[tbl.source_table].columns,
                                              [cm.target_column]: e.target.value,
                                            },
                                          },
                                        }))
                                      }
                                      className="g-input text-xs py-1 pr-6 max-w-[200px]"
                                    >
                                      <option value="">— skip —</option>
                                      {(cfg.source_columns || []).map((c) => (
                                        <option key={c} value={c}>
                                          {c}
                                        </option>
                                      ))}
                                    </select>
                                  </td>
                                  <td className="py-1.5 pr-3">
                                    <GlassInput
                                      value={cfg.defaults?.[cm.target_column] || ""}
                                      onChange={(e) =>
                                        setTableConfigs((prev) => ({
                                          ...prev,
                                          [tbl.source_table]: {
                                            ...prev[tbl.source_table],
                                            defaults: {
                                              ...prev[tbl.source_table].defaults,
                                              [cm.target_column]: e.target.value,
                                            },
                                          },
                                        }))
                                      }
                                      placeholder="—"
                                      className="text-xs py-1 w-32"
                                    />
                                  </td>
                                  <td className="py-1.5">{cm.required ? "Yes" : "—"}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        {(cfg.sample_rows || []).length > 0 && (
                          <div className="overflow-x-auto">
                            <p className="text-[11px] font-bold text-gray-500 dark:text-slate-400 mb-1">
                              Sample rows (first {PREVIEW_LIMIT})
                            </p>
                            <table className="w-full text-xs">
                              <thead>
                                <tr className="text-left text-gray-500 dark:text-slate-400 border-b border-gray-200 dark:border-slate-700">
                                  {Object.keys(cfg.sample_rows[0]).map((k) => (
                                    <th key={k} className="py-1.5 pr-3 font-mono">
                                      {k}
                                    </th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {cfg.sample_rows.slice(0, PREVIEW_LIMIT).map((r, i) => (
                                  <tr key={i} className="border-b border-gray-100 dark:border-slate-800">
                                    {Object.values(r).map((v, j) => (
                                      <td key={j} className="py-1.5 pr-3 max-w-[220px] truncate">
                                        {v === null || v === undefined ? <span className="text-gray-400">NULL</span> : String(v)}
                                      </td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    )}
                  </GlassCard>
                );
              })}

              {/* Commit bar */}
              <GlassCard className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <label className="text-xs font-bold">On duplicates:</label>
                  <select
                    value={conflictPolicy}
                    onChange={(e) => setConflictPolicy(e.target.value)}
                    className="g-input text-xs py-2 pr-8"
                  >
                    <option value="upsert">Update existing records (Upsert)</option>
                    <option value="skip">Keep existing, skip duplicates</option>
                  </select>
                  <span className="text-[11px] text-gray-500 dark:text-slate-400">
                    Merge mode only — nothing is ever truncated.
                  </span>
                </div>
                <GlassBtn
                  variant="primary"
                  disabled={committing || enabledTablesList.length === 0}
                  onClick={() => setConfirmOpen(true)}
                >
                  <CheckCircleIcon className="w-4 h-4" />
                  {committing
                    ? "Importing…"
                    : `Import ${enabledTablesList.length} table${enabledTablesList.length === 1 ? "" : "s"} (${totalRowsToImport.toLocaleString()} rows)`}
                </GlassBtn>
              </GlassCard>

              {/* Confirm dialog */}
              {confirmOpen && (
                <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
                  <GlassCard className="p-6 max-w-md w-full space-y-4">
                    <h3 className="text-base font-extrabold">Confirm Import</h3>
                    <p className="text-xs sm:text-sm text-gray-600 dark:text-slate-300">
                      Import <b>{enabledTablesList.length}</b> table
                      {enabledTablesList.length === 1 ? "" : "s"} (
                      <b>{totalRowsToImport.toLocaleString()}</b> rows) in merge mode with{" "}
                      <b>{conflictPolicy === "upsert" ? "upsert" : "skip duplicates"}</b>. Existing rows are updated
                      or skipped — nothing is deleted or truncated.
                    </p>
                    <ul className="text-xs font-mono space-y-1 max-h-40 overflow-y-auto">
                      {enabledTablesList.map((t) => (
                        <li key={t.source_table}>
                          {t.source_table} → {t.target_table} ({(t.row_count || 0).toLocaleString()} rows)
                        </li>
                      ))}
                    </ul>
                    {committing && commitProgress && (
                      <div className="rounded-xl border border-indigo-500/25 bg-indigo-500/5 p-3 space-y-2">
                        <div className="flex items-center justify-between text-xs font-semibold">
                          <span>
                            Importing <span className="font-mono text-indigo-600 dark:text-indigo-300">{commitProgress.current_table || "…"}</span>
                            {" "}({commitProgress.completed_tables}/{commitProgress.total_tables} tables)
                          </span>
                          <span>
                            {commitProgress.total_rows > 0
                              ? `${Math.min(100, Math.round((commitProgress.processed_rows / commitProgress.total_rows) * 100))}%`
                              : "…"}
                          </span>
                        </div>
                        <div className="h-2 w-full rounded-full bg-gray-200 dark:bg-slate-700 overflow-hidden">
                          <div
                            className="h-full bg-indigo-600 dark:bg-indigo-400 transition-all duration-300"
                            style={{
                              width: `${commitProgress.total_rows > 0
                                ? Math.min(100, Math.round((commitProgress.processed_rows / commitProgress.total_rows) * 100))
                                : 10}%`,
                            }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[11px] text-gray-500 dark:text-slate-400 font-mono">
                          <span>
                            {(commitProgress.processed_rows || 0).toLocaleString()} / {(commitProgress.total_rows || 0).toLocaleString()} rows
                          </span>
                          <span>
                            +{(commitProgress.inserted || 0).toLocaleString()} ins · ~{(commitProgress.updated || 0).toLocaleString()} upd · {(commitProgress.skipped || 0).toLocaleString()} skip
                          </span>
                        </div>
                      </div>
                    )}
                    <div className="flex justify-end gap-2.5">
                      <GlassBtn onClick={() => setConfirmOpen(false)} disabled={committing}>
                        Cancel
                      </GlassBtn>
                      <GlassBtn variant="primary" onClick={handleExecuteImport} disabled={committing}>
                        {committing ? "Importing…" : "Run Import"}
                      </GlassBtn>
                    </div>
                  </GlassCard>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
