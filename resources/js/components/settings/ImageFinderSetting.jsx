// Settings card for the AI Image Finder. Self-contained: loads and saves via
// /api/image-finder/settings (its own Save button, separate from the main
// Settings save). Default is the NO-API chain: no key, no signup, no setup.
// Google Custom Search is optional and collapsed below; if a key is saved it
// is stored on the server only — the browser only ever sees a masked hint,
// never the full key. Leaving the key field blank keeps the stored key.
import React, { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link } from "react-router-dom";
import { IconPhoto as PhotoIcon, IconKey as KeyIcon, IconShieldCheck as ShieldCheckIcon, IconEye as EyeIcon, IconEyeOff as EyeSlashIcon, IconAlertTriangle as ExclamationTriangleIcon, IconChevronDown as ChevronDownIcon } from "@tabler/icons-react";
import {
  parseImageFinderSettings, buildSettingsPayload, providerMeta,
  CHAIN_SOURCES, settingsNeedsGoogleKey,
} from "@/utils/imageFinder.js";

const GOOGLE_SITES_TO_SEARCH = [
  "*.naheed.pk/*",
  "*.dvago.pk/*",
  "*.chemistdirect.pk/*",
  "*.khalidpharmacy.com/*",
  "*.servaid.com.pk/*",
  "*.gsk.com/*",
  "*.abbott.com.pk/*",
  "*.searle.com.pk/*",
  "*.getzpharma.com/*",
  "*.hiltonpharma.com/*",
  "*.martindow.com/*",
  "*.sami.com.pk/*",
  "*.ferozsons-labs.com/*",
  "*.pharmevo.com/*",
  "*.agp.com.pk/*",
  "*.indus-pharma.com/*",
  "*.tabrospharma.com/*",
  "*.novartis.com.pk/*",
  "*.pfizer.com.pk/*",
  "*.sanofi.com.pk/*",
  "*.roche.com.pk/*",
  "*.macter.com/*",
  "*.highnoon-labs.com/*",
  "*.boschpharma.com/*",
  "*.wilshirelabs.com/*",
];

export default function ImageFinderSetting({ disableInputs = false }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [settings, setSettings] = useState(() => parseImageFinderSettings({}));
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [clearKey, setClearKey] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [copiedSites, setCopiedSites] = useState(false);
  // Google is optional: its key/cx/guide stay collapsed unless the user
  // opens them or has explicitly chosen Google-only search.
  const [googleOpen, setGoogleOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await axios.get("/api/image-finder/settings");
      const parsed = parseImageFinderSettings(data || {});
      setSettings(parsed);
      if (parsed.provider === "google") setGoogleOpen(true);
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
  const providerNote = meta.note;
  // Only the explicit Google-only provider needs a key+cx. The default
  // no-API chain searches with no key at all.
  const needsGoogleKey = settingsNeedsGoogleKey(settings);
  const missingKey = needsGoogleKey && settings.enabled && !settings.hasApiKey && !apiKey.trim();
  const missingCx = needsGoogleKey && settings.enabled && !settings.googleCx.trim();
  const notConfigured = missingKey || missingCx;

  const save = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const { data } = await axios.put(
        "/api/image-finder/settings",
        buildSettingsPayload({
          enabled: settings.enabled,
          provider: settings.provider,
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

  // One real Google search (1 of the 100 free/day) using the values typed
  // above — no need to save first. Blank key field = saved key is tested.
  const testConnection = async () => {
    if (testing) return;
    setTesting(true);
    setTestResult(null);
    try {
      const { data } = await axios.post("/api/image-finder/test-connection", {
        image_finder_api_key: clearKey ? "" : apiKey.trim(),
        image_finder_google_cx: settings.googleCx.trim(),
      });
      setTestResult(data || { ok: false, message: "No answer from the server." });
    } catch (err) {
      setTestResult({
        ok: false,
        message: err?.response?.data?.message || "Test failed — could not reach the server.",
      });
    } finally {
      setTesting(false);
    }
  };

  const copySites = async () => {
    try {
      await navigator.clipboard.writeText(GOOGLE_SITES_TO_SEARCH.join("\n"));
      setCopiedSites(true);
      toast.success("Sites list copied — paste it into Google Sites to search.");
    } catch {
      toast.error("Copy failed — select the list and copy it manually.");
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
              Finds images for products and brands that have none —{" "}
              <strong>no Google API key needed</strong>. The default chain checks
              your approved images, barcode databases, Wikimedia brand logos and
              Pakistani pharmacy sites, then <strong>both DuckDuckGo and Gemini</strong> —
              Gemini writes the search queries (it cannot return image URLs
              itself), DuckDuckGo fetches both queries, duplicate images from
              independent sources merge with a higher score, and Gemini reads
              the top packs to flag wrong ones. Every image is reviewed
              in batches of 20 — nothing is applied automatically. If nothing
              is found, the product/brand name is placed instead: black
              background, white text.
            </p>
          </div>
        </div>
        <span
          className="settings-chip"
          style={{ "--settings-chip": settings.enabled && !unavailable ? "#10b981" : "#64748b" }}
        >
          <ShieldCheckIcon aria-hidden="true" />
          {unavailable ? "Not installed"
            : settings.enabled
              ? (needsGoogleKey ? "Enabled · Google only" : "Enabled · No-API chain")
              : "Disabled"}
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
              enable switch and search settings will appear in this card.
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
                  Off by default. Turn it on and search straight away — the
                  default chain needs no API key, no signup and no setup.
                  While off, no searches are made at all.
                </p>
              </div>

              <div className="settings-field settings-field-wide">
                <label className="settings-label">Image search</label>
                <div className="grid gap-2" role="radiogroup" aria-label="Image search provider">
                  {settings.providers.map((prov) => (
                    <label
                      key={prov.value}
                      className="flex items-start gap-2.5 rounded-xl border px-3 py-2.5 cursor-pointer"
                      style={{
                        borderColor: settings.provider === prov.value ? "#10b981" : undefined,
                      }}
                      data-image-finder-provider={prov.value}
                    >
                      <input
                        type="radio"
                        name="image-finder-provider"
                        value={prov.value}
                        checked={settings.provider === prov.value}
                        disabled={disableInputs}
                        onChange={() => {
                          setSettings((st) => ({ ...st, provider: prov.value }));
                          if (prov.value === "google") setGoogleOpen(true);
                        }}
                        className="mt-1"
                      />
                      <span className="min-w-0">
                        <span className="block text-sm font-bold">{prov.label}</span>
                        <span className="settings-hint">{prov.note}</span>
                      </span>
                    </label>
                  ))}
                </div>
                <p className="settings-hint">{providerNote}</p>
              </div>
            </div>

            <div className="settings-note" data-image-finder-chain-sources>
              <ShieldCheckIcon aria-hidden="true" />
              <div>
                <span className="settings-note-title">
                  How the no-API chain searches (no key required)
                </span>
                <ol className="list-none space-y-1.5 mt-1">
                  {CHAIN_SOURCES.map((src) => (
                    <li key={src.step}>
                      <strong>{src.step}. {src.label}</strong> — {src.detail}
                    </li>
                  ))}
                </ol>
                <p className="mt-2">
                  The chain stops early once it has a confident set of
                  candidates, and a source that fails or blocks is skipped —
                  one dead site never fails the search. Every candidate card
                  shows which source it came from.
                </p>
              </div>
            </div>

            <div className="settings-note" data-image-finder-google-optional>
              <KeyIcon aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <button
                  type="button"
                  onClick={() => setGoogleOpen((v) => !v)}
                  aria-expanded={googleOpen}
                  data-image-finder-google-toggle
                  className="flex w-full items-center justify-between gap-2 text-left cursor-pointer"
                >
                  <span className="settings-note-title">
                    Google Images API (optional — not required)
                    {settings.googleConfigured ? " · key + cx saved" : ""}
                  </span>
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={`w-5 h-5 shrink-0 transition-transform ${googleOpen ? "rotate-180" : ""}`}
                  />
                </button>
                <p>
                  {needsGoogleKey
                    ? "You chose Google-only search, so a Google API key + Search Engine ID (cx) are needed below. Switch back to the no-API chain to search without any key."
                    : "You do not need this. The chain searches free with no key. Only open this if you already have a Google API key + cx — then Google is added inside the chain as one more source."}
                </p>
              </div>
            </div>

            {googleOpen && (
            <>
            <div className="settings-fields">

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
                  Optional. From your Programmable Search Engine (programmablesearchengine.google.com):
                  create one with the Sites to search list in the guide below,
                  turn ON “Image search”, then copy its Search Engine ID here.
                  Google removed “Search the entire web” for new engines.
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
                      ? "Google-only search needs the Search Engine ID (cx) above before searches can run — or switch to the no-API chain to search with no key."
                      : "Google-only search needs an API key before searches can run — or switch to the no-API chain to search with no key."}
                  </p>
                )}
                {!needsGoogleKey && (
                  <p className="settings-hint">
                    No key is required for the no-API chain. If you save a key
                    + cx here, Google simply joins the chain as one more
                    source; clearing them returns to the free sources only.
                  </p>
                )}
              </div>
            </div>

            <div className="settings-note" data-image-finder-google-guide>
              <KeyIcon aria-hidden="true" />
              <div>
                <span className="settings-note-title">
                  How to get the Search Engine ID (cx) and Google API key
                </span>
                <p>
                  <strong>Optional:</strong> skip this whole guide if you use
                  the no-API chain — it needs no key. To add Google as an
                  extra source (or use Google-only search) you need two
                  things from Google, both free: a{" "}
                  <strong>Search Engine ID (cx)</strong> and an{" "}
                  <strong>API key</strong>. Do Part 1, then Part 2, paste both
                  into the fields above, then press{" "}
                  <strong>Test connection</strong>.
                </p>

                <p className="font-bold mt-3">
                  Part 1 — Search Engine ID (cx), about 2 minutes
                </p>
                <ol className="list-decimal ml-5 space-y-1">
                  <li>
                    Open Google&apos;s{" "}
                    <a
                      href="https://programmablesearchengine.google.com/controlpanel/create"
                      target="_blank" rel="noopener noreferrer"
                      className="font-bold underline"
                    >
                      Programmable Search Engine — Create
                    </a>{" "}
                    and sign in with your Google account.
                  </li>
                  <li>
                    <strong>Name your search engine:</strong> type{" "}
                    <em>Karobar Image Finder</em>.
                  </li>
                  <li>
                    <strong>Sites to search:</strong> Google removed{" "}
                    <strong>“Search the entire web”</strong> for new search
                    engines (January 2026) — a new engine can search a maximum
                    of <strong>50 domains</strong>. Copy the trusted pharmacy /
                    manufacturer list below and paste it into{" "}
                    <strong>Sites to search</strong> (one per line — the{" "}
                    <em>*.</em> and <em>/*</em> mean the whole domain, every
                    product page, not just the homepage).
                    <span className="block mt-2">
                      <textarea
                        readOnly
                        rows={8}
                        value={GOOGLE_SITES_TO_SEARCH.join("\n")}
                        data-image-finder-sites-to-search
                        aria-label="Trusted sites to search — copy and paste into Google"
                        className="g-input w-full font-mono text-xs"
                        onFocus={(e) => e.target.select()}
                      />
                      <button
                        type="button"
                        onClick={copySites}
                        className="products-action theme-btn-secondary mt-2"
                        data-image-finder-copy-sites
                      >
                        <span>{copiedSites ? "Copied ✓" : "Copy sites list"}</span>
                      </button>
                    </span>
                    <span className="block mt-2">
                      This means Google searches <strong>only these domains</strong>{" "}
                      for product/brand images — that is deliberate: trusted
                      Pakistani pharmacies and manufacturers, so pack photos are
                      the right local packs. You can add your own domains (up to
                      50 total) or remove any you do not trust, in Google&apos;s
                      Sites to search box.
                    </span>
                  </li>
                  <li>
                    <strong>Search settings:</strong> turn{" "}
                    <strong>Image search ON</strong> (and SafeSearch ON).
                  </li>
                  <li>Tick “I&apos;m not a robot”, then click <strong>Create</strong>.</li>
                  <li>
                    On the overview page, find <strong>Search engine ID</strong>{" "}
                    (in the Basic section) and copy it.
                  </li>
                  <li>
                    Paste it into <strong>Google Search Engine ID (cx)</strong>{" "}
                    in the field above. That ID is the “cx”.
                  </li>
                </ol>

                <p className="font-bold mt-3">
                  Part 2 — Google API key, about 3 minutes
                </p>
                <ol className="list-decimal ml-5 space-y-1">
                  <li>
                    Open{" "}
                    <a
                      href="https://console.cloud.google.com/projectcreate"
                      target="_blank" rel="noopener noreferrer"
                      className="font-bold underline"
                    >
                      Google Cloud Console — Create project
                    </a>
                    , name it <em>Karobar Image Finder</em>, click{" "}
                    <strong>Create</strong> (or select an existing project).
                  </li>
                  <li>
                    Open{" "}
                    <a
                      href="https://console.cloud.google.com/apis/library/customsearch.googleapis.com"
                      target="_blank" rel="noopener noreferrer"
                      className="font-bold underline"
                    >
                      Custom Search API in the API Library
                    </a>{" "}
                    and click <strong>Enable</strong>. Wait until it shows enabled.
                  </li>
                  <li>
                    Open{" "}
                    <a
                      href="https://console.cloud.google.com/apis/credentials"
                      target="_blank" rel="noopener noreferrer"
                      className="font-bold underline"
                    >
                      APIs &amp; Services → Credentials
                    </a>
                    , click <strong>Create credentials → API key</strong>.
                  </li>
                  <li>
                    Copy the key Google shows, then click{" "}
                    <strong>Edit API key</strong> (pencil icon): under{" "}
                    <strong>API restrictions</strong> choose{" "}
                    <strong>Restrict key → Custom Search API</strong> only, then{" "}
                    <strong>Save</strong>. This stops anyone else using your key
                    for other Google services. (Application restriction: only add
                    an IP address if the shop has a fixed/static IP — otherwise
                    leave it as None; the API restriction above is the important one.)
                  </li>
                  <li>
                    Paste the key into <strong>Google API key</strong> in the
                    field above.
                  </li>
                </ol>

                <p className="font-bold mt-3">Part 3 — Connect it here</p>
                <ol className="list-decimal ml-5 space-y-1">
                  <li>
                    Press <strong>Test Google connection</strong> below. It runs one
                    real Google image search with the cx + key you pasted
                    (no need to save first) and tells you if Google accepted them.
                  </li>
                  <li>
                    If the test passes: turn <strong>Image Finder</strong> ON
                    above and press <strong>Save Image Finder settings</strong>.
                  </li>
                  <li>
                    If it fails, the message says what Google objected to —
                    usually Image search OFF or no Sites to search in Part 1, Custom Search API not
                    enabled in Part 2, or a copied-with-spaces key/cx.
                  </li>
                </ol>

                <p className="mt-3">
                  <strong>Quota:</strong> Google gives{" "}
                  <strong>100 free searches per day</strong> — every product or
                  brand scanned uses one search, and each test uses
                  one too. A batch of 20 uses about 20. Extra searches are
                  billed by Google only if you turn on billing in Cloud Console.
                </p>
                <p className="mt-2">
                  <ExclamationTriangleIcon className="inline w-4 h-4 align-text-bottom text-amber-600" />{" "}
                  <strong>Honest warning:</strong> Google has closed this API to{" "}
                  <em>new</em> customers and announced it stops on{" "}
                  <strong>1 Jan 2027</strong> — an existing key/cx works until
                  then. That is exactly why Google is only optional here: the
                  no-API chain above keeps working with no key at all.
                </p>
              </div>
            </div>

            {testResult && (
              <div
                className="settings-note"
                role="status"
                data-image-finder-test-result={testResult.ok ? "ok" : "failed"}
                style={testResult.ok ? { borderColor: "#10b981" } : { borderColor: "#dc2626" }}
              >
                {testResult.ok
                  ? <ShieldCheckIcon aria-hidden="true" />
                  : <ExclamationTriangleIcon aria-hidden="true" />}
                <div>
                  <span className="settings-note-title">
                    {testResult.ok ? "Test connection — passed" : "Test connection — failed"}
                  </span>
                  {testResult.message}
                  {testResult.sample_title ? (
                    <span className="block mt-1">
                      Sample Google result: <em>{testResult.sample_title}</em>
                    </span>
                  ) : null}
                </div>
              </div>
            )}

            <div className="settings-actions">
              <button
                type="button"
                onClick={testConnection}
                disabled={disableInputs || testing}
                className="products-action theme-btn-secondary"
                data-image-finder-test-connection
              >
                <KeyIcon className="w-4 h-4" />
                <span>{testing ? "Testing Google…" : "Test Google connection"}</span>
              </button>
            </div>
            </>
            )}

            <div className="settings-note">
              <ShieldCheckIcon aria-hidden="true" />
              <div>
                <span className="settings-note-title">How review works</span>
                Open <Link to="/products?tab=images" className="font-bold underline">Products → Product Images</Link> to
                see products and brands without an image. Search only collects
                candidate pictures — each labelled with its source, match score
                and reasons — in batches of 20; change any card, use the
                Google Images button on a card to pick one yourself, then
                accept the batch. Where nothing was found, the card shows the
                black name placeholder (white text) pre-ticked — untick it if
                you do not want it. Low-confidence matches need an extra
                confirmation. Nothing is ever applied automatically.
              </div>
            </div>

            <div className="settings-actions settings-actions-between">
              <Link to="/products?tab=images" className="products-action theme-btn-secondary">
                <PhotoIcon className="w-4 h-4" />
                <span>Open Product Images queue</span>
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
