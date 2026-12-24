// resources/js/components/AppUpdateNotification.jsx
// End-user update banner — shows only what a shop owner needs: that a new
// version is available, which version they are on, and a plain-language
// summary. It never shows commit hashes, branch names, git commands,
// timestamps, raw commit messages, or a GitHub link.
//
// TWO CONTEXTS:
// - Inside the Electron desktop app this renders NOTHING. The shell's own
//   updater popup (electron/updater-popup) owns updates there — it downloads
//   the patch, shows progress, and restarts the app. The git-based banner
//   would be wrong in an installed app (no git checkout, git pull cannot
//   work) and would nag about every code push, not real releases.
// - In the browser (plain Node server install) there is NO self-install:
//   no endpoint can download + apply + restart the server, so there is no
//   "Update now" button here — a dead button would be worse than none.
//   The banner is informational: a new version is available, your data
//   stays untouched, "Later" dismisses it for a day. The administrator
//   installs the update the usual way.
// Data comes from GET /api/system/check-update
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
import { IconSparkles as SparklesIcon, IconX as XMarkIcon } from "@tabler/icons-react";
import { GlassCard, GlassSectionHeader } from "./Glass.jsx";

const UPDATE_DISMISSED_UNTIL_KEY = "karobar_update_dismissed_until";
const MANUAL_CHECK_TOAST_ID = "karobar-manual-update-check";
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// True inside the Electron desktop app: the tab preloads expose
// window.karobarShell (shell/preload.cjs) and window.karobarElectron
// (shell/tab-preload.cjs). The shell's updater popup owns updates there.
function isElectronApp() {
  if (typeof window === "undefined") return false;
  return Boolean(window.karobarShell || window.karobarElectron);
}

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
    // In the desktop app the shell's updater popup owns updates — this
    // banner never runs there (no check, no toasts).
    if (isElectronApp() || isPrintContext()) return;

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
          toast.success("A new version of Karobar-App is available.", {
            id: MANUAL_CHECK_TOAST_ID,
            duration: 5000,
          });
        } else {
          setIsDismissed(isDismissedForToday());
        }
      } else if (showManualFeedback) {
        toast.success(
          data.current_version
            ? `Karobar-App v${data.current_version} is up to date.`
            : "Karobar-App is up to date.",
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
    if (isElectronApp() || isPrintContext()) return undefined;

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

  if (isElectronApp() || isPrintContext() || !updateInfo?.update_available || isDismissed) {
    return null;
  }

  const currentVersion = updateInfo.current_version || null;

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
              <span>A new version is available</span>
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
          {currentVersion && (
            <p className="text-sm text-gray-700 dark:text-slate-300">
              You are using Karobar-App{" "}
              <span className="font-semibold">v{currentVersion}</span>.
            </p>
          )}
          <p className="text-sm leading-relaxed text-gray-600 dark:text-slate-300">
            Includes bug fixes and improvements.
          </p>
          <p className="text-xs leading-relaxed text-gray-500 dark:text-slate-400">
            Your data stays untouched by this update.
          </p>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={dismissForOneDay}
              className="g-btn-ghost px-3 cursor-pointer"
            >
              Later
            </button>
          </div>
        </div>
      </GlassCard>
    </div>
  );
}
