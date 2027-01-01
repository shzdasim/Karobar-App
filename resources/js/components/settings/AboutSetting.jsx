// About Karobar-App — version + manual update check, in
// Settings → Help. Version comes from GET /api/system/version
// (patch-aware in the packaged app). The update button never lies:
// in the Electron desktop app it asks the shell updater (the same
// manual check as the app menu); in a browser it fires the existing
// AppUpdateNotification manual check. No dead button either way.
import React, { useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import {
  IconInfoCircle as InfoIcon,
  IconRefresh as RefreshIcon,
} from "@tabler/icons-react";

export default function AboutSetting() {
  const [info, setInfo] = useState(null);
  const [failed, setFailed] = useState(false);
  const [checking, setChecking] = useState(false);

  useEffect(() => {
    let alive = true;
    axios.get("/api/system/version")
      .then(({ data }) => { if (alive) setInfo(data || {}); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, []);

  const checkForUpdates = async () => {
    if (checking) return;
    const shell = typeof window !== "undefined" ? window.karobarElectron : null;
    if (shell?.checkForUpdates) {
      // Desktop app: shell shows its own up-to-date / update popup.
      setChecking(true);
      try {
        await shell.checkForUpdates();
      } catch {
        toast.error("Could not start the update check. Please try again.");
      } finally {
        setChecking(false);
      }
      return;
    }
    // Browser install: AppUpdateNotification owns the manual check
    // (offline / up-to-date / update-available toasts + banner).
    window.dispatchEvent(new CustomEvent("karobar:check-updates"));
  };

  const version = info?.current_version || null;

  return (
    <section className="settings-block" aria-label="About Karobar-App" data-about-karobar>
      <div className="settings-block-heading">
        <div className="flex items-center gap-3 min-w-0">
          <span className="settings-block-icon"><InfoIcon /></span>
          <div className="min-w-0">
            <h2 className="settings-block-title">About Karobar-App</h2>
            <p className="settings-block-note">
              {failed
                ? "Version could not be read right now."
                : version
                  ? <>You are running <strong>Karobar-App v{version}</strong>
                      {info?.current_commit_short ? <> (build {info.current_commit_short})</> : null}.</>
                  : "Reading version…"}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={checkForUpdates}
          disabled={checking}
          className="products-action products-action-primary theme-btn-primary"
          data-check-for-updates
          title="Check if a newer Karobar-App version is available"
        >
          <RefreshIcon className={`w-4 h-4 ${checking ? "animate-spin" : ""}`} />
          <span>{checking ? "Checking…" : "Check for updates"}</span>
        </button>
      </div>
      <div className="settings-body">
        <p className="settings-hint">
          Updates never touch your shop data. If a new version is available,
          Karobar-App will tell you here and offer the update — nothing
          installs without your tap.
        </p>
      </div>
    </section>
  );
}
