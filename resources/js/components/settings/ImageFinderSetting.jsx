// Settings card for the AI Image Finder. Self-contained: loads and saves via
// /api/image-finder/settings (its own Save button, separate from the main
// Settings save). The API key is stored on the server only — the browser
// only ever sees a masked hint ("••••••••a1b2"), never the full key. Leaving
// the key field blank keeps the stored key.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link } from "react-router-dom";
import {
  PhotoIcon, KeyIcon, ShieldCheckIcon, EyeIcon, EyeSlashIcon,
  ExclamationTriangleIcon,
} from "@heroicons/react/24/solid";
import {
  parseImageFinderSettings, buildSettingsPayload, providerMeta,
} from "@/utils/imageFinder.js";

export default function ImageFinderSetting({ disableInputs = false }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [settings, setSettings] = useState(() => parseImageFinderSettings({}));
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get("/api/image-finder/settings");
      setSettings(parseImageFinderSettings(data || {}));
      setUnavailable(false);
    } catch (err) {
      if (err?.response?.status === 404) setUnavailable(true);
      else toast.error(err?.response?.data?.message || "Could not load Image Finder settings.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const meta = providerMeta(settings);
  const needsKey = true;
  const providerNote = meta.note;
  const missingKey = settings.enabled && !settings.hasApiKey && !apiKey.trim();
  const missingCx = settings.enabled && !settings.googleCx.trim();
  const notConfigured = missingKey || missingCx;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const { data } = await axios.put(
        "/api/image-finder/settings",
        buildSettingsPayload({
          enabled: settings.enabled,
          maxResults: settings.maxResults,
          apiKey,
          clearApiKey: clearKey,
          googleCx: settings.googleCx,
        }),
      );
      setSettings(parseImageFinderSettings(data || settings));
      setApiKey("");
      setClearKey(false);
      setShowKey(false);
      toast.success("Image Finder settings saved.");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not save Image Finder settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-block" data-image-finder-settings>
      <div className="settings-block-heading">
        <div className="flex items-center gap-3 min-w-0">
          <div className="settings-block-icon">
            <PhotoIcon />
          </div>
          <div className="min-w-0">
            <h2 className="settings-block-title">AI Image Finder</h2>
            <p className="settings-block-note">
              Searches <strong>Google Images only</strong> for products and brands
              that have no image. Every image is reviewed in batches of 20 —
              nothing is applied automatically. If Google finds nothing, the
              product/brand name is placed instead: black background, white text.
            </p>
          </div>
        </div>
        <span
          className="settings-chip"
          style={{ "--settings-chip": settings.enabled && !unavailable ? "#10b981" : "#64748b" }}
        >
          <ShieldCheckIcon aria-hidden="true" />
          {unavailable ? "Not installed" : settings.enabled ? "Enabled" : "Disabled"}
        </span>
      </div>

      <div className="settings-body">
        {unavailable ? (
          <div className="settings-note">
            <ExclamationTriangleIcon aria-hidden="true" />
            <div>
              <span className="settings-note-title">Image Finder service not available yet</span>
              This server does not have the Image Finder backend installed, so
              there is nothing to configure here yet. Once it is installed, the
              enable switch and Google API key fields will appear in this card.
            </div>
          </div>
        ) : loading ? (
          <p className="settings-hint">Loading Image Finder settings…</p>
        ) : (
          <>
            <div className="settings-fields">
              <div className="settings-field">
                <label className="settings-label" htmlFor="setting-image-finder-enabled">
                  Image Finder
                </label>
                <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
                  <input
                    id="setting-image-finder-enabled"
                    type="checkbox"
                    checked={settings.enabled}
                    disabled={disableInputs}
                    onChange={(e) => setSettings((s) => ({ ...s, enabled: e.target.checked }))}
                    className="sr-only peer"
                  />
                  <span
                    aria-hidden="true"
                    className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
                      settings.enabled ? "bg-emerald-500" : "bg-slate-300 dark:bg-slate-700"
                    }`}
                  >
                    <span className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${settings.enabled ? "translate-x-6" : "translate-x-1"}`} />
                  </span>
                  <span className="text-xs font-semibold uppercase tracking-wider">
                    {settings.enabled ? "Enabled" : "Disabled"}
                  </span>
                </label>
                <p className="settings-hint">
                  Off by default. While off, no Google searches are made and no
                  Google quota is used.
                </p>
              </div>

              <div className="settings-field">
                <label className="settings-label">Image search engine</label>
                <p className="text-sm font-bold">Google Images only</p>
                <p className="settings-hint">{providerNote}</p>
              </div>

              <div className="settings-field settings-field-wide">
                <label className="settings-label" htmlFor="setting-image-finder-cx">
                  Google Search Engine ID (cx)
                </label>
                <input
                  id="setting-image-finder-cx"
                  type="text"
                  value={settings.googleCx}
                  disabled={disableInputs}
                  onChange={(e) => setSettings((st) => ({ ...st, googleCx: e.target.value }))}
                  placeholder="e.g. a1b2c3d4e5f6g7h8i"
                  className="g-input font-mono"
                  autoComplete="off" spellCheck={false}
                />
                <p className="settings-hint">
                  From your Programmable Search Engine (programmablesearchengine.google.com):
                  create one, turn ON “Search the entire web” and “Image search”,
                  then copy its Search Engine ID here.
                </p>
              </div>

              <div className="settings-field settings-field-wide">
                <label className="settings-label" htmlFor="setting-image-finder-key">
                  Google API key
                </label>
                <div className="flex flex-wrap sm:flex-nowrap items-center gap-2 min-w-0">
                  <input
                    id="setting-image-finder-key"
                    type={showKey ? "text" : "password"}
                    value={apiKey}
                    disabled={disableInputs || clearKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder={
                      settings.hasApiKey
                        ? "Key saved on server (••••••••) — type a new key to replace it"
                        : "Paste the Google API key"
                    }
                    className="g-input flex-1 min-w-[200px] font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => setShowKey((v) => !v)}
                    disabled={!apiKey}
                    className="products-action theme-btn-tertiary shrink-0"
                    aria-label={showKey ? "Hide the key you typed" : "Show the key you typed"}
                  >
                    {showKey ? <EyeSlashIcon className="w-4 h-4" /> : <EyeIcon className="w-4 h-4" />}
                    <span>{showKey ? "Hide" : "Show"}</span>
                  </button>
                </div>
                <p className="settings-hint">
                  <KeyIcon className="inline w-3.5 h-3.5 align-text-bottom" /> The key is
                  stored on the server only and is never sent back to the browser —
                  this page only ever shows a masked hint. Leave the field blank to
                  keep the saved key; type a new key to replace it. Searches are made
                  by the server, so the key is never exposed to staff PCs.
                </p>
                {settings.hasApiKey && (
                  <label className="inline-flex items-center gap-2 text-sm font-semibold cursor-pointer mt-1">
                    <input
                      type="checkbox"
                      checked={clearKey}
                      disabled={disableInputs}
                      onChange={(e) => setClearKey(e.target.checked)}
                    />
                    Remove the saved API key when I save
                  </label>
                )}
                {notConfigured && (
                  <p className="settings-hint" role="alert">
                    <ExclamationTriangleIcon className="inline w-4 h-4 align-text-bottom text-amber-600" />{" "}
                    {missingCx
                      ? "Google search needs the Search Engine ID (cx) above before searches can run."
                      : "Google search needs an API key before searches can run."}
                  </p>
                )}
                {missingKey && (
                  <p className="settings-hint" role="alert">
                    <ExclamationTriangleIcon className="inline w-4 h-4 align-text-bottom text-amber-600" />{" "}
                    Google Images search needs an API key (Google Cloud project with
                    the Custom Search API enabled). Searches will fail until you
                    paste one above and save.
                  </p>
                )}
              </div>
            </div>

            <div className="settings-note">
              <ExclamationTriangleIcon aria-hidden="true" />
              <div>
                <span className="settings-note-title">Google setup — read first</span>
                1) Create a Programmable Search Engine, turn ON “Search the entire
                web” + “Image search”, copy its ID (cx) above. 2) In Google Cloud,
                enable the <strong>Custom Search API</strong> and create an API key,
                paste it above. 3) Save and enable. Google gives 100 free searches/day.
                Honest warning: Google has closed this API to <em>new</em> customers
                and announced it stops on 1 Jan 2027 — an existing key/cx works
                until then; if Google will not issue a new key, tell us and we will
                plan the replacement. There is no keyless Google route.
              </div>
            </div>

            <div className="settings-note">
              <ShieldCheckIcon aria-hidden="true" />
              <div>
                <span className="settings-note-title">How review works</span>
                Open <Link to="/image-finder" className="font-bold underline">Image Finder</Link> to
                see products and brands without an image. Bulk scan only collects
                Google candidate pictures with a match score and reasons, in
                batches of 20; change any card, then accept the batch. Where
                Google found nothing, the card shows the black name placeholder
                (white text) pre-ticked — untick it if you do not want it.
                Low-confidence matches need an extra confirmation.
              </div>
            </div>

            <div className="settings-actions settings-actions-between">
              <Link to="/image-finder" className="products-action theme-btn-secondary">
                <PhotoIcon className="w-4 h-4" />
                <span>Open Image Finder queue</span>
              </Link>
              <button
                type="button"
                onClick={save}
                disabled={disableInputs || saving}
                className="products-action products-action-primary theme-btn-primary"
              >
                <span>{saving ? "Saving…" : "Save Image Finder settings"}</span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
