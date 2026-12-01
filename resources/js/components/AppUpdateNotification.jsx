// resources/js/components/AppUpdateNotification.jsx
// App Update banner — web-adapted port of the .NET AppUpdateNotification
// (native-win/resources/js/components/AppUpdateNotification.jsx).
//
// WEB ADAPTATION: there is no self-install in the Node app — updates arrive
// via `git pull` on the `nodejs` branch. So this banner only reports that a
// newer commit exists (remote message + date) and tells the operator how to
// pull it; the action button opens the branch commits page on GitHub instead
// of downloading anything. Data comes from GET /api/system/check-update
// (server/src/routes/appUpdate.js); the check is cached server-side for
// 15 minutes (?force=1 on a manual check bypasses it).
//
// MOUNTING (coordinator): render once inside DashboardLayout, next to the
// other app-wide overlays (e.g. right after <SessionExpiryModal /> in
// resources/js/layouts/DashboardLayout.jsx). It renders nothing unless an
// update is available and it has not been dismissed for today.
import React, { useCallback, useEffect, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  ArrowPathIcon,
  SparklesIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { GlassCard, GlassSectionHeader } from "./Glass.jsx";

const UPDATE_DISMISSED_UNTIL_KEY = "karobar_update_dismissed_until";
const MANUAL_CHECK_TOAST_ID = "karobar-manual-update-check";
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function isPrintContext() {
  if (typeof window === "undefined") return false;
  const pathname = String(window.location?.pathname || "");
  const search = String(window.location?.search || "");
  return (
    pathname.startsWith("/print") ||
    /[?&](?:silent_print=1|__karobar_offscreen_print=1)/i.test(search)
  );
}

function getDismissedUntilMs() {
  try {
    const raw = localStorage.getItem(UPDATE_DISMISSED_UNTIL_KEY);
    if (!raw) return 0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  } catch {
    return 0;
  }
}

function isDismissedForToday() {
  return Date.now() < getDismissedUntilMs();
}

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString();
}

export default function AppUpdateNotification() {
  const [updateInfo, setUpdateInfo] = useState(null);
  const [isDismissed, setIsDismissed] = useState(() => isDismissedForToday());
  const [isChecking, setIsChecking] = useState(false);
  const checkingRef = useRef(false);
  const pendingManualRef = useRef(false);

  const dismissForOneDay = useCallback(() => {
    const until = Date.now() + ONE_DAY_MS;
    try {
      localStorage.setItem(UPDATE_DISMISSED_UNTIL_KEY, String(until));
    } catch {
      // ignore storage errors
    }
    setIsDismissed(true);
    window.dispatchEvent(new CustomEvent("karobar:update-dismissed", { detail: { until } }));
  }, []);

  const checkForUpdates = useCallback(async ({ manual = false } = {}) => {
    if (isPrintContext()) return;

    if (!manual && isDismissedForToday()) {
      setIsDismissed(true);
      return;
    }

    if (typeof navigator !== "undefined" && !navigator.onLine) {
      if (manual) {
        toast.error(
          "You are currently offline. Connect to the internet to check for Karobar-App updates.",
          { id: MANUAL_CHECK_TOAST_ID, duration: 5000 }
        );
      }
      return;
    }

    if (checkingRef.current) {
      if (manual) {
        pendingManualRef.current = true;
        toast.loading("Checking for Karobar-App updates…", { id: MANUAL_CHECK_TOAST_ID });
      }
      return;
    }

    checkingRef.current = true;
    setIsChecking(true);
    if (manual) {
      toast.loading("Checking for Karobar-App updates…", { id: MANUAL_CHECK_TOAST_ID });
    }

    try {
      const { data } = await axios.get("/api/system/check-update", {
        params: { ...(manual ? { force: 1 } : {}), _t: Date.now() },
      });

      const showManualFeedback = manual || pendingManualRef.current;

      // 403 (no system.view permission) or an unavailable check: stay silent
      // on automatic checks, explain only on a manual one.
      if (!data || !data.ok) {
        if (showManualFeedback) {
          toast.error(
            data?.message
              ? `Could not check for updates: ${data.message}`
              : "Could not reach GitHub right now. Please check your internet connection.",
            { id: MANUAL_CHECK_TOAST_ID, duration: 5500 }
          );
        }
        return;
      }

      if (data.update_available) {
        setUpdateInfo(data);
        if (showManualFeedback) {
          try {
            localStorage.removeItem(UPDATE_DISMISSED_UNTIL_KEY);
          } catch {
            // ignore
          }
          setIsDismissed(false);
          toast.success(
            `Update available: newer commit ${data.latest_commit_short || ""} on the nodejs branch.`,
            { id: MANUAL_CHECK_TOAST_ID, duration: 5000 }
          );
        } else {
          setIsDismissed(isDismissedForToday());
        }
      } else if (showManualFeedback) {
        toast.success(
          `Karobar-App is up to date (${data.current_commit_short || "unknown commit"} • nodejs branch)`,
          { id: MANUAL_CHECK_TOAST_ID, duration: 4000 }
        );
      }
    } catch (err) {
      // 403 = signed-in user without the system.view permission: the banner
      // is admin-only, so stay silent (also on manual checks).
      if (err?.response?.status === 403) return;
      if (manual || pendingManualRef.current) {
        toast.error(
          err?.response?.data?.message ||
            "Unable to check for updates right now. Please verify your internet connection.",
          { id: MANUAL_CHECK_TOAST_ID, duration: 5000 }
        );
      }
    } finally {
      checkingRef.current = false;
      pendingManualRef.current = false;
      setIsChecking(false);
    }
  }, []);

  useEffect(() => {
    const syncDismissState = () => {
      setIsDismissed(isDismissedForToday());
    };
    window.addEventListener("storage", syncDismissState);
    window.addEventListener("karobar:update-dismissed", syncDismissState);
    return () => {
      window.removeEventListener("storage", syncDismissState);
      window.removeEventListener("karobar:update-dismissed", syncDismissState);
    };
  }, []);

  // Re-open automatically once the 24-hour dismissal window expires
  useEffect(() => {
    if (!isDismissed) return;
    const remainingMs = getDismissedUntilMs() - Date.now();
    if (remainingMs <= 0) {
      setIsDismissed(false);
      checkForUpdates({ manual: false });
      return;
    }
    const timer = setTimeout(() => {
      setIsDismissed(false);
      checkForUpdates({ manual: false });
    }, Math.min(remainingMs + 500, ONE_DAY_MS + 1000));
    return () => clearTimeout(timer);
  }, [isDismissed, checkForUpdates]);

  useEffect(() => {
    if (isPrintContext()) return undefined;

    // Initial check shortly after startup when online
    const initialTimer = setTimeout(() => {
      if (typeof navigator === "undefined" || navigator.onLine) {
        checkForUpdates({ manual: false });
      }
    }, 3500);

    // Re-check automatically whenever the machine connects to the internet
    const handleOnline = () => {
      checkForUpdates({ manual: false });
    };
    window.addEventListener("online", handleOnline);

    // Manual trigger from custom DOM event (e.g. a Settings "Check for updates" button)
    const handleCustomTrigger = () => {
      checkForUpdates({ manual: true });
    };
    window.addEventListener("karobar:check-updates", handleCustomTrigger);

    // Periodic background check every 30 minutes
    const interval = setInterval(() => {
      if (typeof navigator === "undefined" || navigator.onLine) {
        checkForUpdates({ manual: false });
      }
    }, 30 * 60 * 1000);

    return () => {
      clearTimeout(initialTimer);
      clearInterval(interval);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("karobar:check-updates", handleCustomTrigger);
    };
  }, [checkForUpdates]);

  if (isPrintContext() || !updateInfo?.update_available || isDismissed) {
    return null;
  }

  return (
    <div
      className="fixed bottom-5 right-5 z-[9990] w-[410px] max-w-[calc(100vw-2rem)] print:hidden"
      role="region"
      aria-label="Software Update Notification"
    >
      <GlassCard className="overflow-hidden shadow-xl">
        <GlassSectionHeader
          title={
            <span className="inline-flex items-center gap-2">
              <SparklesIcon
                className="h-5 w-5 shrink-0"
                style={{ color: "var(--theme-primary, #2563eb)" }}
              />
              <span>Software Update Available</span>
            </span>
          }
          right={
            <button
              type="button"
              onClick={dismissForOneDay}
              className="h-8 w-8 inline-flex items-center justify-center rounded-lg text-slate-500 hover:bg-slate-200/60 dark:text-slate-300 dark:hover:bg-slate-700/60 transition-colors cursor-pointer"
              title="Remind me in 24 hours"
              aria-label="Close"
            >
              <XMarkIcon className="w-5 h-5" />
            </button>
          }
        />

        <div className="px-4 py-3.5 space-y-3">
          {/* Commit comparison */}
          <div className="flex items-center justify-between gap-3 rounded-xl border border-gray-200/80 dark:border-slate-700/80 bg-white/70 dark:bg-slate-800/70 px-3.5 py-2">
            <div>
              <div className="text-xs text-gray-500 dark:text-slate-400">
                Running Commit
              </div>
              <div className="mt-0.5 font-mono text-sm font-semibold text-gray-900 dark:text-slate-100">
                {updateInfo.current_commit_short || "unknown"}
              </div>
            </div>

            <div className="flex flex-col items-center">
              <span className="text-xs font-semibold text-gray-400 dark:text-slate-500">
                →
              </span>
              <span className="mt-0.5 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-300">
                nodejs branch
              </span>
            </div>

            <div className="text-right">
              <div className="text-xs text-gray-500 dark:text-slate-400">
                Latest Commit
              </div>
              <div
                className="mt-0.5 font-mono text-sm font-semibold"
                style={{ color: "var(--theme-primary, #2563eb)" }}
              >
                {updateInfo.latest_commit_short || "unknown"}
              </div>
            </div>
          </div>

          {/* Latest commit message + date */}
          {(updateInfo.latest_message || updateInfo.latest_committed_at) && (
            <div className="rounded-xl border border-gray-200/80 dark:border-slate-700/80 bg-white/60 dark:bg-slate-800/60 px-3.5 py-2">
              <div className="mb-1 text-xs font-semibold text-gray-700 dark:text-slate-300">
                Latest Change
              </div>
              {updateInfo.latest_message && (
                <p className="text-xs leading-relaxed text-gray-600 dark:text-slate-300">
                  {updateInfo.latest_message}
                </p>
              )}
              {updateInfo.latest_committed_at && (
                <p className="mt-1 text-[11px] text-gray-500 dark:text-slate-400">
                  {formatDate(updateInfo.latest_committed_at)}
                </p>
              )}
            </div>
          )}

          {/* Pull hint — updates arrive via git, there is no self-install */}
          <div className="rounded-xl border border-gray-200/80 dark:border-slate-700/80 bg-white/60 dark:bg-slate-800/60 px-3.5 py-2 text-xs text-gray-600 dark:text-slate-300">
            <span className="font-semibold text-gray-900 dark:text-slate-100">
              To update:
            </span>{" "}
            on the server run{" "}
            <code className="font-mono text-[11px] bg-gray-100 dark:bg-slate-700 rounded px-1 py-0.5">
              git pull origin nodejs
            </code>{" "}
            then restart the Node server. Your database and data are untouched
            by a code pull.
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={dismissForOneDay}
              className="g-btn-ghost px-3 cursor-pointer"
            >
              Later
            </button>
            <a
              href={updateInfo.release_url || "https://github.com/shzdasim/Karobar-App/commits/nodejs"}
              target="_blank"
              rel="noopener noreferrer"
              className="g-btn-base theme-btn-primary inline-flex items-center justify-center gap-2 px-4 cursor-pointer"
            >
              <ArrowPathIcon className="h-4 w-4" />
              <span>View Latest on GitHub</span>
            </a>
          </div>
        </div>
      </GlassCard>
    </div>
  );
}
