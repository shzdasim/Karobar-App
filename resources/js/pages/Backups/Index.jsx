// resources/js/pages/Backups/Index.jsx
import React, { useState, useEffect, useMemo, useRef } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import Select from "react-select";
import { FilePond, registerPlugin } from "react-filepond";
import FilePondPluginImagePreview from "filepond-plugin-image-preview";
import "filepond/dist/filepond.min.css";
import { usePermissions, Guard } from "@/api/usePermissions";
import { useTheme } from "@/context/ThemeContext";
import { getThemeButtonClasses } from "@/utils/buttonStyles";
import SettingsGearLink from "@/components/settings/SettingsGearLink.jsx";
import { IconServer as ServerIcon, IconCloudDownload as CloudArrowDownIcon, IconCloudUpload as CloudArrowUpIcon, IconRefresh as ArrowPathIcon, IconFolder as FolderIcon, IconFolderOpen as FolderOpenIcon, IconFolderPlus as FolderPlusIcon, IconCircleCheck as CheckCircleIcon, IconCircleX as XCircleIcon, IconTrash as TrashIcon, IconFile as DocumentIcon, IconAlertTriangle as ExclamationTriangleIcon, IconClock as ClockIcon, IconShieldCheck as ShieldCheckIcon, IconDownload as ArrowDownTrayIcon, IconPlayerPlay as PlayIcon, IconInfoCircle as InformationCircleIcon, IconDatabase as CircleStackIcon, IconHome as HomeIcon, IconDeviceDesktop as ComputerDesktopIcon, IconChevronRight as ChevronRightIcon, IconArrowUp as ArrowUpIcon, IconSearch as MagnifyingGlassIcon, IconPlus as PlusIcon, IconLock as LockClosedIcon } from "@tabler/icons-react";

registerPlugin(FilePondPluginImagePreview);

const BACKUP_STATUS = {
  completed: { icon: CheckCircleIcon, color: "text-emerald-500", bg: "bg-emerald-50 dark:bg-emerald-950/40 border-emerald-300 dark:border-emerald-800" },
  failed: { icon: XCircleIcon, color: "text-rose-500", bg: "bg-rose-50 dark:bg-rose-950/40 border-rose-300 dark:border-rose-800" },
  restored: { icon: CheckCircleIcon, color: "text-blue-500", bg: "bg-blue-50 dark:bg-blue-950/40 border-blue-300 dark:border-blue-800" },
  pending: { icon: ArrowPathIcon, color: "text-amber-500", bg: "bg-amber-50 dark:bg-amber-950/40 border-amber-300 dark:border-amber-800" },
};

const MANUAL_BACKUP_TYPE_OPTIONS = [
  { value: "full", label: "Full Backup (DB + Settings + Files)" },
  { value: "database", label: "Database Only (SQL)" },
  { value: "settings", label: "Settings Only (JSON)" },
];

const TYPE_FILTER_OPTIONS = [
  { value: "all", label: "All Types" },
  { value: "full", label: "Full Backup" },
  { value: "database", label: "Database Only" },
  { value: "settings", label: "Settings Only" },
];

const FREQUENCY_OPTIONS = [
  { value: "daily", label: "Daily (Every Day)" },
  { value: "weekly", label: "Weekly (Once per week)" },
  { value: "monthly", label: "Monthly (Once per month)" },
];

const DAY_OF_WEEK_OPTIONS = [
  { value: 0, label: "Sunday" },
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
];

const AUTOMATED_BACKUP_TYPE_OPTIONS = [
  { value: "full", label: "Full Archive (Database + Media + Config)" },
  { value: "database", label: "Database Only (SQL)" },
  { value: "settings", label: "Settings Only (JSON)" },
];

// Operations only: archives + recovery guide. Schedule, storage and
// encryption configuration lives in Settings -> Backup & Server
// (Malik, 2026-12-27) — gear button in the tab bar below.
const BACKUP_TABS = [
  { id: "archives", label: "Backup Archives", icon: FolderIcon },
  { id: "guide", label: "Disaster Recovery Guide", icon: ShieldCheckIcon },
];

export default function BackupsIndex() {
  const { theme, isDark } = useTheme();
  const { loading: permsLoading, canFor } = usePermissions();

  const can = useMemo(() =>
    typeof canFor === "function" ? canFor("backup") : {
      view: false, create: false, delete: false, upload: false, restore: false
    },
    [canFor]
  );

  const btnPrimary = getThemeButtonClasses(theme, "primary");
  const btnSecondary = getThemeButtonClasses(theme, "secondary");
  const btnDanger = getThemeButtonClasses(theme, "danger");

  // React-Select custom styles matching theme & dark mode
  const selectStyles = useMemo(
    () => ({
      control: (base, state) => ({
        ...base,
        minHeight: "36px",
        borderRadius: "0.75rem",
        backgroundColor: isDark ? "rgba(30, 41, 59, 0.85)" : "#ffffff",
        borderColor: state.isFocused
          ? "var(--btn-primary-bg)"
          : isDark
          ? "rgba(51, 65, 85, 0.8)"
          : "rgba(209, 213, 219, 0.8)",
        boxShadow: state.isFocused ? `0 0 0 2px ${theme?.primary_color || "#3b82f6"}33` : "none",
        fontSize: "0.75rem",
        color: isDark ? "#f8fafc" : "#1e293b",
        transition: "all 0.15s ease",
        "&:hover": {
          borderColor: theme?.primary_color || "#3b82f6",
        },
      }),
      valueContainer: (base) => ({
        ...base,
        padding: "0 10px",
      }),
      input: (base) => ({
        ...base,
        color: isDark ? "#f8fafc" : "#1e293b",
        margin: 0,
        padding: 0,
      }),
      placeholder: (base) => ({
        ...base,
        color: isDark ? "rgba(148, 163, 184, 0.7)" : "rgba(156, 163, 175, 0.8)",
        fontSize: "0.75rem",
      }),
      singleValue: (base) => ({
        ...base,
        color: isDark ? "#f8fafc" : "#1e293b",
        fontSize: "0.75rem",
        fontWeight: "500",
      }),
      dropdownIndicator: (base) => ({
        ...base,
        padding: "4px 8px",
        color: isDark ? "rgba(148, 163, 184, 0.7)" : "rgba(156, 163, 175, 0.8)",
      }),
      indicatorSeparator: () => ({ display: "none" }),
      menuPortal: (base) => ({ ...base, zIndex: 99999 }),
      menu: (base) => ({
        ...base,
        backgroundColor: isDark ? "rgba(15, 23, 42, 0.98)" : "#ffffff",
        border: isDark ? "1px solid rgba(51, 65, 85, 0.8)" : "1px solid rgba(226, 232, 240, 0.9)",
        boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.25), 0 8px 10px -6px rgba(0, 0, 0, 0.25)",
        borderRadius: "0.75rem",
        overflow: "hidden",
      }),
      option: (base, state) => ({
        ...base,
        backgroundColor: state.isSelected
          ? "var(--btn-primary-bg)"
          : state.isFocused
          ? isDark
            ? "rgba(51, 65, 85, 0.7)"
            : "rgba(239, 246, 255, 1)"
          : "transparent",
        color: state.isSelected ? "var(--btn-primary-ink)" : isDark ? "#f8fafc" : "#1e293b",
        fontSize: "0.75rem",
        cursor: "pointer",
        padding: "8px 12px",
        transition: "background-color 0.1s ease",
      }),
    }),
    [isDark, theme]
  );

  // Navigation tabs: "archives", "schedule", "storage", "guide"
  const [activeTab, setActiveTab] = useState("archives");

  // Backup Archives state
  const [backups, setBackups] = useState([]);
  const [backupStats, setBackupStats] = useState(null);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [selectedBackupType, setSelectedBackupType] = useState("full");

  // Filter & Search
  const [searchTerm, setSearchTerm] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");

  // Restore Modal State
  const [showRestoreModal, setShowRestoreModal] = useState(false);
  const [backupToRestore, setBackupToRestore] = useState(null);
  const [restorePassword, setRestorePassword] = useState("");
  const [encryptionSecret, setEncryptionSecret] = useState("");
  const [restoring, setRestoring] = useState(false);
  const [deletingBackupId, setDeletingBackupId] = useState(null);

  // Upload modal state
  const [uploadFiles, setUploadFiles] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [showUploadModal, setShowUploadModal] = useState(false);

  // Schedule & Storage configuration state
  const [scheduleLoading, setScheduleLoading] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [testingFolder, setTestingFolder] = useState(false);
  const [folderTestResult, setFolderTestResult] = useState(null);
  const [runningJobNow, setRunningJobNow] = useState(false);
  const [showManualPathInput, setShowManualPathInput] = useState(false);

  // Folder Browser Modal State
  const [showFolderBrowser, setShowFolderBrowser] = useState(false);
  const [browserLoading, setBrowserLoading] = useState(false);
  const [browserData, setBrowserData] = useState({
    current_path: "",
    parent_path: null,
    is_writable: true,
    free_space: null,
    shortcuts: [],
    directories: [],
  });
  const [browserSearch, setBrowserSearch] = useState("");
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [showCreateFolderInput, setShowCreateFolderInput] = useState(false);

  const [scheduleForm, setScheduleForm] = useState({
    is_automated: false,
    frequency: "daily",
    time_of_day: "02:00",
    day_of_week: 0,
    day_of_month: 1,
    backup_type: "full",
    retention_days: 30,
    max_backups_keep: 10,
    storage_destination: "local",
    custom_backup_path: "",
    notify_on_failure: true,
    notification_email: "",
    offsite_path: "",
    next_run_at: null,
    last_run_at: null,
    last_run_status: "none",
    last_error_message: null,
  });
  const failureToastShown = useRef(false);
  const [testingRestoreId, setTestingRestoreId] = useState(null);

  // Fetch backups list
  const fetchBackups = async () => {
    try {
      setBackupsLoading(true);
      const { data } = await axios.get("/api/backups");
      setBackups(data.backups || []);
    } catch (err) {
      if (err.response?.status !== 403) {
        toast.error("Failed to load backups");
      }
    } finally {
      setBackupsLoading(false);
    }
  };

  // Fetch schedule and stats
  const fetchStatsAndSchedule = async () => {
    try {
      setScheduleLoading(true);
      const [statsRes, schedRes] = await Promise.all([
        axios.get("/api/backups/stats").catch(() => ({ data: null })),
        axios.get("/api/backups/schedule").catch(() => ({ data: null })),
      ]);

      if (statsRes?.data) {
        setBackupStats(statsRes.data);
      }

      if (schedRes?.data?.schedule) {
        const s = schedRes.data.schedule;
        setScheduleForm((prev) => ({
          ...prev,
          is_automated: Boolean(s.is_automated),
          frequency: s.frequency || "daily",
          time_of_day: s.time_of_day || "02:00",
          day_of_week: s.day_of_week ?? 0,
          day_of_month: s.day_of_month ?? 1,
          backup_type: s.backup_type || "full",
          retention_days: s.retention_days || 30,
          max_backups_keep: s.max_backups_keep || 10,
          custom_backup_path: s.custom_backup_path || "",
          storage_destination: s.storage_destination || (s.custom_backup_path ? "custom_folder" : "local"),
          notify_on_failure: Boolean(s.notify_on_failure),
          notification_email: s.notification_email || "",
          last_run_at: s.last_run_at,
          last_run_status: s.last_run_status,
          last_error_message: s.last_error_message,
          offsite_path: s.offsite_path || "",
          next_run_at: s.next_run_at || null,
        }));
        if (s.last_run_status === "failed" && !failureToastShown.current) {
          failureToastShown.current = true;
          toast.error(`Last scheduled backup failed: ${s.last_error_message || "see Backups page"}`);
        }
      }
    } finally {
      setScheduleLoading(false);
    }
  };

  useEffect(() => {
    fetchBackups();
    fetchStatsAndSchedule();
  }, []);

  // Filtered backups
  const filteredBackups = useMemo(() => {
    return backups.filter((b) => {
      const matchSearch =
        !searchTerm ||
        b.filename?.toLowerCase().includes(searchTerm.toLowerCase()) ||
        b.type_label?.toLowerCase().includes(searchTerm.toLowerCase());
      const matchType = typeFilter === "all" || b.type === typeFilter;
      return matchSearch && matchType;
    });
  }, [backups, searchTerm, typeFilter]);

  // Create Manual Backup
  const handleCreateBackup = async () => {
    if (!can.create) {
      toast.error("You don't have permission to create backups.");
      return;
    }

    try {
      setCreatingBackup(true);
      const { data } = await axios.post("/api/backups", {
        type: selectedBackupType,
        custom_backup_path: scheduleForm.storage_destination === "custom_folder" ? scheduleForm.custom_backup_path : undefined,
      });

      toast.success(data.message || "Backup created successfully!");
      await fetchBackups();
      await fetchStatsAndSchedule();
    } catch (error) {
      const msg = error.response?.data?.error || error.response?.data?.message || "Failed to create backup";
      toast.error(msg);
    } finally {
      setCreatingBackup(false);
    }
  };

  // Download backup
  const handleDownloadBackup = async (backup) => {
    if (!can.view) {
      toast.error("You don't have permission to download backups.");
      return;
    }

    try {
      const response = await axios.get(`/api/backups/${backup.id}/download`, {
        responseType: "blob",
      });
      const url = window.URL.createObjectURL(new Blob([response.data]));
      const link = document.createElement("a");
      link.href = url;
      const filename = backup.filename;
      link.setAttribute("download", filename);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
      toast.success("Download started");
    } catch (error) {
      toast.error("Failed to download backup");
    }
  };

  // Open Restore Modal
  const openRestoreModal = (backup) => {
    setBackupToRestore(backup);
    setRestorePassword("");
    setEncryptionSecret("");
    setShowRestoreModal(true);
  };

  // Restore Execution
  const handleRestoreBackup = async (e) => {
    e.preventDefault();
    if (!backupToRestore) return;

    try {
      setRestoring(true);
      await axios.post(`/api/backups/${backupToRestore.id}/restore`, {
        password: restorePassword,
        encryption_secret: encryptionSecret || undefined,
      });
      toast.success("Backup restored successfully! Please refresh the page.");
      setShowRestoreModal(false);
      setBackupToRestore(null);
      setRestorePassword("");
      setEncryptionSecret("");
      await fetchBackups();
      await fetchStatsAndSchedule();
    } catch (error) {
      const msg = error.response?.data?.message || error.response?.data?.error || "Restore failed. Verify password.";
      toast.error(msg);
    } finally {
      setRestoring(false);
    }
  };

  // Delete Backup
  const handleDeleteBackup = async (backup) => {
    if (!can.delete) {
      toast.error("You don't have permission to delete backups.");
      return;
    }

    if (!confirm(`Are you sure you want to delete "${backup.filename}"? This action cannot be undone.`)) {
      return;
    }

    try {
      setDeletingBackupId(backup.id);
      await axios.delete(`/api/backups/${backup.id}`);
      toast.success("Backup deleted successfully");
      await fetchBackups();
      await fetchStatsAndSchedule();
    } catch (error) {
      toast.error("Failed to delete backup");
    } finally {
      setDeletingBackupId(null);
    }
  };

  // Upload Backup
  const handleUploadBackup = async () => {
    if (!can.upload) {
      toast.error("You don't have permission to upload backups.");
      return;
    }

    if (uploadFiles.length === 0 || !uploadFiles[0].file) {
      toast.error("Please select a backup file to upload.");
      return;
    }

    try {
      setUploading(true);
      const formData = new FormData();
      formData.append("file", uploadFiles[0].file);

      const { data } = await axios.post("/api/backups/upload", formData, {
        headers: { "Content-Type": "multipart/form-data" },
      });

      toast.success("Backup file uploaded and validated successfully!");
      await fetchBackups();
      await fetchStatsAndSchedule();
      setUploadFiles([]);
      setShowUploadModal(false);
      openRestoreModal(data.backup);
    } catch (error) {
      let msg = error.response?.data?.message;
      if (error.response?.status === 413) {
        msg = "The backup file is too large for the web server (413 Request Entity Too Large).";
      } else if (!msg) {
        msg = "Failed to upload backup";
      }
      toast.error(msg);
    } finally {
      setUploading(false);
    }
  };

  // Restore test: prove a backup file is healthy without restoring it
  const handleTestRestore = async (backup) => {
    try {
      setTestingRestoreId(backup.id);
      const { data } = await axios.post(`/api/backups/${backup.id}/test-restore`);
      if (data.result?.ok) toast.success(data.message || "Restore test passed");
      else toast.error(data.message || "Restore test failed");
      await fetchBackups();
    } catch (err) {
      toast.error(err.response?.data?.message || "Restore test failed");
    } finally {
      setTestingRestoreId(null);
    }
  };

  // Run Scheduled Job Now
  const handleRunScheduledNow = async () => {
    if (!confirm("Execute automated scheduled backup immediately? This will dump current data and copy it to your configured destination.")) {
      return;
    }

    try {
      setRunningJobNow(true);
      const { data } = await axios.post("/api/backups/run-now");
      toast.success(data.message || "Scheduled backup executed successfully!");
      await fetchBackups();
      await fetchStatsAndSchedule();
    } catch (error) {
      const msg = error.response?.data?.message || "Scheduled job failed to run";
      toast.error(msg);
    } finally {
      setRunningJobNow(false);
    }
  };

  // Times are this computer's local time — label the timezone so
  // 02:00 is never mistaken for UTC.
  const localTimeZone = (() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "local time"; }
    catch { return "local time"; }
  })();
  const formatRunTime = (value) => {
    if (!value) return "—";
    const d = new Date(value);
    return Number.isNaN(d.getTime())
      ? String(value)
      : `${d.toLocaleString()} (${localTimeZone})`;
  };
  const isScheduleActive = scheduleForm.is_automated;
  const isCustomFolderActive = scheduleForm.storage_destination === "custom_folder" && Boolean(scheduleForm.custom_backup_path);

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12">
      {/* ===== Header & Status Hero ===== */}
      <div className="products-panel bg-white/70 dark:bg-slate-900/70 backdrop-blur-md rounded-2xl border border-slate-200/80 dark:border-slate-800/80 shadow-sm p-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <div className="w-12 h-12 rounded-xl bg-gradient-to-tr from-blue-600 to-indigo-600 flex items-center justify-center text-white shadow-md shadow-blue-500/20 shrink-0">
              <ServerIcon className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-xl font-bold text-slate-800 dark:text-slate-100">
                  Backups &amp; Storage Management
                </h1>
                <span className="px-2 py-0.5 text-xs font-semibold rounded-full bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                  System Recovery
                </span>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
                Automated database snapshots, custom folder mirroring, and disaster recovery.
              </p>
            </div>
          </div>

          {/* Quick Actions */}
          <div className="flex flex-wrap items-center gap-2.5">
            <Guard when={can.upload}>
              <button
                type="button"
                onClick={() => setShowUploadModal(true)}
                className="products-action theme-btn-secondary"
                title="Upload an existing backup archive from your computer"
              >
                <CloudArrowUpIcon className="w-4 h-4" />
                <span>Upload &amp; Restore</span>
              </button>
            </Guard>

            <Guard when={can.create}>
              <button
                type="button"
                onClick={handleRunScheduledNow}
                disabled={runningJobNow}
                className="products-action theme-btn-secondary"
                title="Test and run the scheduled automated backup pipeline right now"
              >
                <PlayIcon className={`w-4 h-4 text-emerald-500 ${runningJobNow ? "animate-spin" : ""}`} />
                <span>{runningJobNow ? "Running Backup…" : "Run Schedule Now"}</span>
              </button>
            </Guard>

            <button
              type="button"
              onClick={() => {
                fetchBackups();
                fetchStatsAndSchedule();
              }}
              className="products-action theme-btn-tertiary"
              title="Refresh backups list"
            >
              <ArrowPathIcon className={`w-4 h-4 ${backupsLoading ? "animate-spin" : ""}`} />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* KPI Status Strip */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mt-6 pt-6 border-t border-slate-200/60 dark:border-slate-800/60">
          <div className="p-3.5 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/50 dark:border-slate-700/50">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
              Total Backups
            </span>
            <div className="flex items-baseline gap-2 mt-1">
              <span className="text-2xl font-bold text-slate-800 dark:text-slate-100">
                {backupStats?.total_backups ?? backups.length}
              </span>
              <span className="text-xs text-slate-500 dark:text-slate-400">
                ({backupStats?.formatted_total_size || "0 B"})
              </span>
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/50 dark:border-slate-700/50">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
              Automated Schedule
            </span>
            <div className="flex items-center gap-2 mt-1.5">
              <span className={`w-2 h-2 rounded-full ${isScheduleActive ? "bg-emerald-500 animate-pulse" : "bg-slate-400"}`} />
              <span className="text-sm font-semibold text-slate-700 dark:text-slate-200">
                {isScheduleActive ? `${scheduleForm.frequency.toUpperCase()} at ${scheduleForm.time_of_day} (${localTimeZone})` : "Disabled"}
              </span>
            </div>
            {isScheduleActive && (
              <span className="text-[11px] text-slate-500 dark:text-slate-400 block mt-1">
                Next run: {formatRunTime(scheduleForm.next_run_at)}
              </span>
            )}
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/50 dark:border-slate-700/50">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
              Backup Destination
            </span>
            <div className="flex items-center gap-2 mt-1.5" title={scheduleForm.custom_backup_path || "Default server storage"}>
              <FolderIcon className={`w-4 h-4 ${isCustomFolderActive ? "text-emerald-500" : "text-blue-500"}`} />
              <span className="text-sm font-semibold text-slate-700 dark:text-slate-200 truncate">
                {isCustomFolderActive ? "Custom Folder" : "Default Local"}
              </span>
            </div>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50/70 dark:bg-slate-800/40 border border-slate-200/50 dark:border-slate-700/50">
            <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
              Last Backup Completed
            </span>
            <div className="flex items-center gap-1.5 mt-1">
              <ClockIcon className="w-4 h-4 text-indigo-500 shrink-0" />
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200 truncate" title={backupStats?.last_backup_at || "None recorded"}>
                {backupStats?.last_backup_at || "None recorded"}
              </span>
            </div>
          </div>
        </div>
      </div>

      {scheduleForm.last_run_status === "failed" && (
        <div className="rounded-2xl border border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 px-5 py-4 flex items-start gap-3">
          <ExclamationTriangleIcon className="w-5 h-5 text-rose-500 shrink-0 mt-0.5" />
          <div className="text-xs">
            <p className="font-bold text-rose-700 dark:text-rose-300">
              Last scheduled backup failed — {formatRunTime(scheduleForm.last_run_at)}
            </p>
            <p className="text-rose-600 dark:text-rose-400 mt-0.5">{scheduleForm.last_error_message || "Unknown error"}</p>
            <p className="text-rose-500 dark:text-rose-400 mt-1">
              Next attempt: {formatRunTime(scheduleForm.next_run_at)}. Use “Run Schedule Now” after fixing the cause.
            </p>
          </div>
        </div>
      )}
      {scheduleForm.last_run_status === "success" && scheduleForm.last_error_message && (
        <div className="rounded-2xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-5 py-4 flex items-start gap-3">
          <ExclamationTriangleIcon className="w-5 h-5 text-amber-500 shrink-0 mt-0.5" />
          <div className="text-xs">
            <p className="font-bold text-amber-700 dark:text-amber-300">Backup completed with a warning</p>
            <p className="text-amber-600 dark:text-amber-400 mt-0.5">{scheduleForm.last_error_message}</p>
          </div>
        </div>
      )}

      {/* ===== Modern Segmented Tab Bar ===== */}
      <div className="bg-white/80 dark:bg-slate-900/80 backdrop-blur-xl rounded-2xl border border-slate-200/80 dark:border-slate-800/80 p-2 shadow-sm">
        <div
          role="tablist"
          aria-label="Backup Management Sections"
          className="flex items-center gap-2 overflow-x-auto no-scrollbar"
        >
          {BACKUP_TABS.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`backup-tab-${tab.id}`}
                aria-selected={isActive}
                aria-controls={`backup-panel-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className={`karobar-tab group relative flex items-center gap-2.5 px-4 py-2.5 rounded-xl text-xs font-semibold whitespace-nowrap transition-all duration-200 cursor-pointer ${
                  isActive
                    ? "shadow-md shadow-blue-500/25 dark:shadow-blue-900/40"
                    : "text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100/80 dark:hover:bg-slate-800/60"
                }`}
              >
                <Icon
                  className={`w-4 h-4 transition-transform duration-200 group-hover:scale-110 ${
                    isActive ? "" : "text-slate-400 dark:text-slate-500 group-hover:text-blue-500"
                  }`}
                />
                <span>{tab.label}</span>

                {/* Badges / Status Chips */}
                {tab.id === "archives" && (
                  <span
                    className={`ml-1 px-2 py-0.5 rounded-full text-[10px] font-bold transition-colors ${
                      isActive
                        ? "bg-white/25 text-white"
                        : "bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border border-slate-200/60 dark:border-slate-700/60"
                    }`}
                  >
                    {backups.length}
                  </span>
                )}

                {tab.id === "schedule" && (
                  <span
                    className={`flex items-center gap-1.5 ml-1 px-2 py-0.5 rounded-full text-[10px] font-bold transition-colors ${
                      isActive
                        ? "bg-white/25 text-white"
                        : isScheduleActive
                        ? "bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 border border-emerald-200/60 dark:border-emerald-800/60"
                        : "bg-slate-100 dark:bg-slate-800 text-slate-400"
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        isActive
                          ? "bg-white"
                          : isScheduleActive
                          ? "bg-emerald-500 animate-pulse"
                          : "bg-slate-400"
                      }`}
                    />
                    {isScheduleActive ? "Active" : "Off"}
                  </span>
                )}

                {tab.id === "storage" && isCustomFolderActive && (
                  <span
                    className={`ml-1 px-2 py-0.5 rounded-full text-[10px] font-bold transition-colors ${
                      isActive
                        ? "bg-white/25 text-white"
                        : "bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 border border-indigo-200/60 dark:border-indigo-800/60"
                    }`}
                  >
                    Custom
                  </span>
                )}
              </button>
            );
          })}
          <SettingsGearLink tab="backup" label="Backup & Server Settings" />
        </div>
      </div>

      {/* ======================================================== */}
      {/* TAB 1: BACKUP ARCHIVES REGISTER                          */}
      {/* ======================================================== */}
      {activeTab === "archives" && (
        <div id="backup-panel-archives" role="tabpanel" aria-labelledby="backup-tab-archives" className="space-y-6">
          {/* Quick Create Card */}
          <Guard when={can.create}>
            <div className="products-panel bg-white/70 dark:bg-slate-900/70 backdrop-blur-md rounded-2xl border border-slate-200/80 dark:border-slate-800/80 p-5 shadow-sm">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div>
                  <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                    <CloudArrowDownIcon className="w-4 h-4 text-blue-500" />
                    Create On-Demand Backup
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Generate an instant snapshot of your database and application assets.
                    {isCustomFolderActive && (
                      <span className="block text-emerald-600 dark:text-emerald-400 font-medium mt-1">
                        Will also copy to: {scheduleForm.custom_backup_path}
                      </span>
                    )}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-3 w-full sm:w-auto">
                  <div className="flex items-center gap-2 w-full sm:w-auto sm:min-w-[270px]">
                    <label className="text-xs font-medium text-slate-600 dark:text-slate-400 whitespace-nowrap">
                      Type:
                    </label>
                    <div className="flex-1">
                      <Select
                        value={MANUAL_BACKUP_TYPE_OPTIONS.find((o) => o.value === selectedBackupType)}
                        onChange={(opt) => setSelectedBackupType(opt?.value || "full")}
                        options={MANUAL_BACKUP_TYPE_OPTIONS}
                        styles={selectStyles}
                        isSearchable={false}
                        menuPortalTarget={typeof document !== "undefined" ? document.body : null}
                        menuPosition="fixed"
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={handleCreateBackup}
                    disabled={creatingBackup}
                    className="products-action theme-btn-primary"
                  >
                    <CloudArrowDownIcon className={`w-4 h-4 ${creatingBackup ? "animate-pulse" : ""}`} />
                    <span>{creatingBackup ? "Generating Backup…" : "Create Backup Now"}</span>
                  </button>
                </div>
              </div>
            </div>
          </Guard>

          {/* Table Toolbar */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 w-full sm:w-auto">
              <input
                type="text"
                placeholder="Search backups by name or type…"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full sm:w-72 text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 px-3.5 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />

              <div className="w-full sm:w-44">
                <Select
                  value={TYPE_FILTER_OPTIONS.find((o) => o.value === typeFilter)}
                  onChange={(opt) => setTypeFilter(opt?.value || "all")}
                  options={TYPE_FILTER_OPTIONS}
                  styles={selectStyles}
                  isSearchable={false}
                  menuPortalTarget={typeof document !== "undefined" ? document.body : null}
                  menuPosition="fixed"
                />
              </div>
            </div>

            <div className="text-xs text-slate-500 dark:text-slate-400">
              Showing <strong>{filteredBackups.length}</strong> of <strong>{backups.length}</strong> backups
            </div>
          </div>

          {/* Backups Table */}
          <div className="products-panel bg-white/70 dark:bg-slate-900/70 backdrop-blur-md rounded-2xl border border-slate-200/80 dark:border-slate-800/80 shadow-sm overflow-hidden">
            <div className="overflow-x-auto">
              <table className="index-table w-full text-left text-xs">
                <thead className="bg-slate-50/80 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800 uppercase tracking-wider font-semibold text-[11px]">
                  <tr>
                    <th className="px-4 py-3">Archive Details</th>
                    <th className="px-4 py-3">Type</th>
                    <th className="px-4 py-3">Size</th>
                    <th className="px-4 py-3">Origin</th>
                    <th className="px-4 py-3">Storage Destination</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-700 dark:text-slate-200">
                  {backupsLoading ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-12 text-center text-slate-400">
                        <ArrowPathIcon className="w-6 h-6 animate-spin mx-auto text-blue-500 mb-2" />
                        <span>Loading backup archives…</span>
                      </td>
                    </tr>
                  ) : filteredBackups.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-4 py-12 text-center text-slate-400">
                        <ServerIcon className="w-8 h-8 mx-auto text-slate-300 dark:text-slate-700 mb-2" />
                        <span className="font-medium text-slate-600 dark:text-slate-400">No backups found</span>
                        <p className="text-[11px] text-slate-400 mt-1">
                          Create an on-demand snapshot or enable automated daily schedules.
                        </p>
                      </td>
                    </tr>
                  ) : (
                    filteredBackups.map((b) => {
                      const statusCfg = BACKUP_STATUS[b.status] || BACKUP_STATUS.pending;
                      const StatusIcon = statusCfg.icon;

                      return (
                        <tr key={b.id} className="hover:bg-slate-50/50 dark:hover:bg-slate-800/30 transition-colors">
                          <td className="px-4 py-3.5">
                            <div className="flex items-center gap-3">
                              <div className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
                                <DocumentIcon className="w-4 h-4" />
                              </div>
                              <div>
                                <span className="font-semibold text-slate-800 dark:text-slate-100 block">
                                  {b.filename}
                                </span>
                                <span className="text-[11px] text-slate-400 block mt-0.5">
                                  {b.created_at_formatted}
                                </span>
                                {b.encrypted && (
                                  <span className="inline-flex items-center gap-1 mt-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                                    <LockClosedIcon className="w-3 h-3" /> Encrypted
                                  </span>
                                )}
                                {b.metadata?.integrity && (
                                  <span className="inline-flex items-center gap-1 mt-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800">
                                    <ShieldCheckIcon className="w-3 h-3" /> Integrity {b.metadata.integrity}
                                  </span>
                                )}
                                {b.metadata?.restore_test && (
                                  <span className={`inline-flex items-center gap-1 mt-1 ml-1 px-1.5 py-0.5 rounded-full text-[10px] font-semibold border ${b.metadata.restore_test.ok ? "bg-blue-50 dark:bg-blue-950/40 text-blue-600 dark:text-blue-400 border-blue-200 dark:border-blue-800" : "bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border-rose-200 dark:border-rose-800"}`}>
                                    Restore test {b.metadata.restore_test.ok ? "passed" : "FAILED"}
                                  </span>
                                )}
                              </div>
                            </div>
                          </td>

                          <td className="px-4 py-3.5">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-700">
                              {b.type_label}
                            </span>
                          </td>

                          <td className="px-4 py-3.5 font-medium text-slate-600 dark:text-slate-300">
                            {b.formatted_size}
                          </td>

                          <td className="px-4 py-3.5">
                            {b.is_automated ? (
                              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
                                <ClockIcon className="w-3.5 h-3.5" />
                                Automated
                              </span>
                            ) : (
                              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                                Manual Trigger
                              </span>
                            )}
                          </td>

                          <td className="px-4 py-3.5">
                            {b.remote_status === "success" ? (
                              <span
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-600 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800 cursor-help"
                                title={`Offsite copy: ${b.remote_path || ""}`}
                              >
                                <CheckCircleIcon className="w-3.5 h-3.5" />
                                Offsite copy
                              </span>
                            ) : b.remote_status === "failed" ? (
                              <span
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 border border-rose-200 dark:border-rose-800 cursor-help"
                                title={`Offsite copy failed: ${b.remote_error || "Check folder permissions"}`}
                              >
                                <XCircleIcon className="w-3.5 h-3.5" />
                                Offsite Copy Failed
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                                <ServerIcon className="w-3 h-3 text-slate-400" />
                                Default Local
                              </span>
                            )}
                          </td>

                          <td className="px-4 py-3.5">
                            <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold border ${statusCfg.bg} ${statusCfg.color}`}>
                              <StatusIcon className="w-3 h-3" />
                              <span className="capitalize">{b.status}</span>
                            </span>
                          </td>

                          <td className="px-4 py-3.5 text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              {/* Download */}
                              <Guard when={can.view}>
                                <button
                                  type="button"
                                  onClick={() => handleDownloadBackup(b)}
                                  disabled={b.status === "failed"}
                                  className="p-1.5 rounded-lg text-slate-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-30 disabled:pointer-events-none"
                                  title="Download archive to your computer"
                                >
                                  <ArrowDownTrayIcon className="w-4 h-4" />
                                </button>
                              </Guard>

                              {/* Restore test */}
                              <Guard when={can.view}>
                                <button
                                  type="button"
                                  onClick={() => handleTestRestore(b)}
                                  disabled={b.status === "failed" || testingRestoreId === b.id}
                                  className="p-1.5 rounded-lg text-slate-500 hover:text-emerald-600 hover:bg-emerald-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-30 disabled:pointer-events-none"
                                  title="Test this backup file (opens it and checks integrity — does not restore)"
                                >
                                  <ShieldCheckIcon className={`w-4 h-4 ${testingRestoreId === b.id ? "animate-pulse" : ""}`} />
                                </button>
                              </Guard>

                              {/* Restore */}
                              <Guard when={can.restore}>
                                <button
                                  type="button"
                                  onClick={() => openRestoreModal(b)}
                                  disabled={b.status === "failed"}
                                  className="p-1.5 rounded-lg text-slate-500 hover:text-amber-600 hover:bg-amber-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-30 disabled:pointer-events-none"
                                  title="Restore database from this snapshot"
                                >
                                  <ArrowPathIcon className="w-4 h-4" />
                                </button>
                              </Guard>

                              {/* Delete */}
                              <Guard when={can.delete}>
                                <button
                                  type="button"
                                  onClick={() => handleDeleteBackup(b)}
                                  disabled={deletingBackupId === b.id}
                                  className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-slate-800 transition-colors disabled:opacity-30 disabled:pointer-events-none"
                                  title="Delete backup archive"
                                >
                                  <TrashIcon className={`w-4 h-4 ${deletingBackupId === b.id ? "animate-spin" : ""}`} />
                                </button>
                              </Guard>
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* TAB 4: DISASTER RECOVERY GUIDE                           */}
      {/* ======================================================== */}
      {activeTab === "guide" && (
        <div id="backup-panel-guide" role="tabpanel" aria-labelledby="backup-tab-guide" className="products-panel bg-white/70 dark:bg-slate-900/70 backdrop-blur-md rounded-2xl border border-slate-200/80 dark:border-slate-800/80 p-6 shadow-sm space-y-6">
          <div className="border-b border-slate-200 dark:border-slate-800 pb-4">
            <h3 className="text-base font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
              <ShieldCheckIcon className="w-5 h-5 text-blue-500" />
              Disaster Recovery Protocol &amp; System Integrity
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Follow these recommended operating procedures to guarantee uninterrupted pharmacy &amp; trade operations.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            <div className="p-4 rounded-xl bg-blue-50/60 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 space-y-2">
              <span className="font-bold text-xs text-blue-800 dark:text-blue-200 uppercase tracking-wider block">
                Rule 1: The 3-2-1 Rule
              </span>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Maintain at least <strong>3 copies</strong> of your data, on <strong>2 different media types</strong>, with at least <strong>1 copy off-site</strong> (e.g. an external USB drive or desktop cloud sync folder).
              </p>
            </div>

            <div className="p-4 rounded-xl bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 space-y-2">
              <span className="font-bold text-xs text-emerald-800 dark:text-emerald-200 uppercase tracking-wider block">
                Rule 2: Periodic Restore Drill
              </span>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                A backup is only as good as its restoration. Test your backup files quarterly on a secondary machine to verify that database tables, customer ledger balances, and batches restore seamlessly.
              </p>
            </div>

            <div className="p-4 rounded-xl bg-amber-50/60 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 space-y-2">
              <span className="font-bold text-xs text-amber-800 dark:text-amber-200 uppercase tracking-wider block">
                Rule 3: Protection &amp; Security
              </span>
              <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                Backups contain sensitive financial transactions, pricing, and patient ledger histories. Restores require your account password, and external storage drives should be stored securely.
              </p>
            </div>
          </div>

          <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 space-y-2 text-xs text-slate-600 dark:text-slate-300">
            <h4 className="font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <InformationCircleIcon className="w-4 h-4 text-blue-500" />
              Manual Database Restoration via Terminal (Advanced)
            </h4>
            <p>
              If web access is unavailable, database dumps (.sql.gz) can be extracted and restored directly via command line:
            </p>
            <div className="bg-slate-900 text-slate-100 p-3 rounded-lg font-mono text-[11px] overflow-x-auto space-y-1">
              <div>gzip -d -c storage/app/backups/backup_database_XXXX.sql.gz | mysql -u root -p karobar_db</div>
            </div>
          </div>
        </div>
      )}


      {/* ======================================================== */}
      {/* RESTORE PASSWORD MODAL                                   */}
      {/* ======================================================== */}
      {showRestoreModal && backupToRestore && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-md w-full shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                <ExclamationTriangleIcon className="w-5 h-5 text-amber-500" />
                Confirm Database Restore
              </h3>
              <button
                type="button"
                onClick={() => setShowRestoreModal(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                &times;
              </button>
            </div>

            <form onSubmit={handleRestoreBackup} className="p-5 space-y-4 text-xs">
              <div className="p-3.5 rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 leading-relaxed">
                <strong>Warning:</strong> Restoring this backup will overwrite current active data with the snapshot taken on <strong>{backupToRestore.created_at_formatted}</strong>. Current unbacked-up changes will be replaced.
              </div>

              <div className="space-y-1 text-slate-600 dark:text-slate-300">
                <div><strong>Archive:</strong> {backupToRestore.filename}</div>
                <div><strong>Type:</strong> {backupToRestore.type_label}</div>
                <div><strong>Size:</strong> {backupToRestore.formatted_size}</div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                  Confirm Account Password *
                </label>
                <input
                  type="password"
                  required
                  placeholder="Enter your current login password"
                  value={restorePassword}
                  onChange={(e) => setRestorePassword(e.target.value)}
                  className="w-full text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 px-3.5 py-2.5 focus:outline-none focus:ring-2 focus:ring-rose-500"
                />
              </div>

              {backupToRestore.encrypted && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1.5">
                    Backup password or recovery key *
                  </label>
                  <input
                    type="password"
                    required
                    placeholder="Password / recovery key for this encrypted backup"
                    value={encryptionSecret}
                    onChange={(e) => setEncryptionSecret(e.target.value)}
                    className="w-full text-xs rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 px-3.5 py-2.5 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1">
                    Wrong key = nothing is restored. Plain backups never ask for this.
                  </p>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowRestoreModal(false)}
                  className="products-action theme-btn-tertiary"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={restoring || !restorePassword || (backupToRestore.encrypted && !encryptionSecret)}
                  className="products-action theme-btn-danger"
                >
                  <span>{restoring ? "Restoring Database…" : "Proceed with Restore"}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ======================================================== */}
      {/* UPLOAD BACKUP MODAL                                      */}
      {/* ======================================================== */}
      {showUploadModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm">
          <div className="bg-white dark:bg-slate-900 rounded-2xl max-w-lg w-full shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
            <div className="p-5 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="text-sm font-bold text-slate-800 dark:text-slate-100 flex items-center gap-2">
                <CloudArrowUpIcon className="w-5 h-5 text-blue-500" />
                Upload Backup Archive
              </h3>
              <button
                type="button"
                onClick={() => setShowUploadModal(false)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                &times;
              </button>
            </div>

            <div className="p-5 space-y-4 text-xs">
              <p className="text-slate-500 dark:text-slate-400">
                Select or drag a previously downloaded backup file (.zip, .sql.gz, or .json) from your computer:
              </p>

              <FilePond
                files={uploadFiles}
                onupdatefiles={setUploadFiles}
                allowMultiple={false}
                maxFiles={1}
                name="file"
                labelIdle='Drag & Drop your backup archive or <span class="filepond--label-action">Browse</span>'
              />

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowUploadModal(false)}
                  className="products-action theme-btn-tertiary"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleUploadBackup}
                  disabled={uploading || uploadFiles.length === 0}
                  className="products-action theme-btn-primary"
                >
                  <span>{uploading ? "Uploading & Validating…" : "Upload & Validate"}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
