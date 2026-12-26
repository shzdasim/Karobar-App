// Product Images (Image Finder) — BATCH mode (Malik): embedded as the
// "Product Images" tab on the Products page (/products?tab=images); the old
// /image-finder route redirects there. Find 20 products/brands at a time,
// show all 20 in a grid with candidate/provider badge/source/score, change
// any card (next candidate / search again / reject / skip / untick / manual
// Google pick), then "Accept batch" applies only ticked cards and loads the
// next batch. Above the grid, "Fill all images" (Malik, 2026-12-26)
// runs every missing product image through DVago + Dawaai in one
// background go: only proven-exact matches auto-fill (never claimed
// 100%), the rest waits in one review list.
// Default search is the NO-API chain (no key); Google Custom
// Search is optional. Low-confidence cards are highlighted and NEVER
// pre-ticked or auto-accepted; nothing applies without Accept batch.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { Link } from "react-router-dom";
import { IconPhoto as PhotoIcon, IconSearch as MagnifyingGlassIcon, IconCircleCheck as CheckCircleIcon, IconCircleX as XCircleIcon, IconPlayerSkipForward as ForwardIcon, IconAlertTriangle as ExclamationTriangleIcon, IconRefresh as ArrowPathIcon, IconSettings as Cog6ToothIcon, IconExternalLink as ArrowTopRightOnSquareIcon, IconShieldCheck as ShieldCheckIcon, IconChevronLeft as ChevronLeftIcon, IconChevronRight as ChevronRightIcon, IconSparkles as SparklesIcon } from "@tabler/icons-react";
import {
  normalizeBatchItem, normalizeCandidate, sortCandidates, scoreBand,
  scorePercent, isLowConfidence, buildBatchApplyPayload, batchCounts,
  defaultBatchChecked, BATCH_SIZE, providerLabel, providersTriedLabel,
  normalizeProviderErrors, validateManualImageUrl, withManualCandidate,
  isAiMismatch, normalizeDvagoStatus, buildDvagoReviewPayload,
  dvagoProgressPercent,
} from "@/utils/imageFinder.js";

const card = "rounded-2xl border border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-900";
const btn = "inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed";
const btnGhost = `${btn} bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100`;
const btnSmall = "inline-flex items-center justify-center gap-1 px-2 py-1.5 rounded-lg text-xs font-bold disabled:opacity-50";
const inputClass = "h-10 border rounded-lg px-3 text-sm font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100";
const EXCLUDE_KEY = "image-finder-batch-exclude";

const BAND_STYLES = {
  high: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200",
  medium: "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200",
  low: "bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-200",
  unknown: "bg-gray-100 text-gray-700 dark:bg-slate-800 dark:text-slate-300",
};
const BAND_LABELS = { high: "High match", medium: "Possible match", low: "Low confidence", unknown: "Unscored" };

function ScoreBadge({ score }) {
  const band = scoreBand(score);
  const pct = scorePercent(score);
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold ${BAND_STYLES[band]}`}>
      {BAND_LABELS[band]}{pct !== null ? ` · ${pct}%` : ""}
    </span>
  );
}

function ProviderBadge({ candidate }) {
  if (!candidate) return null;
  return (
    <span
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-indigo-100 text-indigo-800 dark:bg-indigo-900/50 dark:text-indigo-200"
      data-provider-badge={candidate.provider || "unknown"}
      title={`Found via ${candidate.providerLabel}`}
    >
      {candidate.providerLabel}
    </span>
  );
}

const AI_TONE_STYLES = {
  positive: "bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200",
  negative: "bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-200",
  uncertain: "bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200",
  neutral: "bg-violet-100 text-violet-800 dark:bg-violet-900/50 dark:text-violet-200",
};

/**
 * Optional agent check on a candidate (ai_verdict / ai_explanation /
 * ai_checked). Renders nothing when the backend sent none of those fields.
 */
function AgentVerdict({ candidate }) {
  if (!candidate || (!candidate.aiVerdict && !candidate.aiExplanation && !candidate.aiChecked)) {
    return null;
  }
  const checkedOn = candidate.aiCheckedAt
    ? new Date(candidate.aiCheckedAt).toLocaleDateString(undefined,
        { day: "numeric", month: "short", year: "numeric" })
    : "";
  return (
    <div className="rounded-lg border border-violet-200 dark:border-violet-800 bg-violet-50 dark:bg-violet-950/40 px-2 py-1.5 space-y-1"
      data-ai-verdict={candidate.aiVerdict || "checked"}>
      <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold ${AI_TONE_STYLES[candidate.aiVerdictTone] || AI_TONE_STYLES.neutral}`}>
        <SparklesIcon className="w-3.5 h-3.5" />
        {candidate.aiVerdictLabel || "Agent checked"}
      </span>
      {candidate.aiExplanation && (
        <p className="text-xs font-semibold text-gray-700 dark:text-slate-200" data-ai-explanation>
          {candidate.aiExplanation}
        </p>
      )}
      <p className="text-[11px] text-gray-500 dark:text-slate-400">
        Checked by the agent{checkedOn ? ` on ${checkedOn}` : ""} — your tick still decides.
      </p>
    </div>
  );
}

const loadExclude = () => {
  try { return JSON.parse(sessionStorage.getItem(EXCLUDE_KEY) || "[]"); } catch { return []; }
};

// Two-source single-go fill (Malik, 2026-12-26): one button fills
// every missing product image from DVago + Dawaai in the background.
// Only exact matches (both sources agree, or one exact) fill
// automatically; wrong strength / variant / disagreement / not-found
// wait in ONE review list below (unticked) — no more batches of 20.
function DvagoFillPanel({ enabled, onApplied }) {
  const [status, setStatus] = useState(null);
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState("");
  const [loadError, setLoadError] = useState("");

  const applyStatus = useCallback((data) => {
    const normalized = normalizeDvagoStatus(data || {});
    setStatus(normalized);
    setRows((prev) => {
      const prevById = new Map(prev.map((r) => [r.itemId, r]));
      return normalized.review.map((row) => {
        const old = prevById.get(row.itemId);
        return old ? {
          ...row, checked: old.checked, skip: old.skip,
          checkedCandidateId: old.checkedCandidateId ?? row.checkedCandidateId,
        } : row;
      });
    });
    return normalized;
  }, []);

  const refresh = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/image-finder/dvago-fill/status");
      applyStatus(data);
      setLoadError("");
    } catch (err) {
      setLoadError(err?.response?.data?.message || "Could not load image fill progress.");
    }
  }, [applyStatus]);

  useEffect(() => { refresh(); }, [refresh]);
  const running = status?.run?.status === "running";
  useEffect(() => {
    if (!running) return undefined;
    const timer = setInterval(refresh, 2000);
    return () => clearInterval(timer);
  }, [running, refresh]);

  const start = async () => {
    if (!window.confirm(
      "Fill all missing product images?\n\n"
      + "• DVago and Dawaai are both checked for every product with no image, in the background — you can keep working.\n"
      + "• Only EXACT matches (same name, strength, form and variant) fill automatically. No system is 100% — anything unsure is NOT applied.\n"
      + "• Wrong strength, different variant, disagreement between the two sites and not-found products wait in one review list here.\n"
      + "• Products that already have an image are never touched."
    )) return;
    setBusy("start");
    try {
      const { data } = await axios.post("/api/image-finder/dvago-fill/start", {});
      applyStatus(data);
      toast.success(data?.message || "Image fill started.");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not start image fill.");
    } finally { setBusy(""); }
  };

  const cancel = async () => {
    setBusy("cancel");
    try {
      const { data } = await axios.post("/api/image-finder/dvago-fill/cancel", {});
      applyStatus(data);
      toast(data?.message || "Image fill will stop.");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not stop image fill.");
    } finally { setBusy(""); }
  };

  const applyReview = async () => {
    const payload = buildDvagoReviewPayload(rows);
    if (!payload.approve.length && !payload.skip.length) {
      toast("Tick the images you want, or mark rows Skip, then apply.");
      return;
    }
    if (!window.confirm(
      `Apply review list?\n\n${payload.approve.length} ticked image(s) will be applied. `
      + `${payload.skip.length} row(s) will be skipped and left blank. Unticked rows stay here for later.`
    )) return;
    setBusy("review");
    try {
      const { data } = await axios.post("/api/image-finder/dvago-fill/review/apply", payload);
      applyStatus(data);
      toast.success(data?.message || "Review applied.");
      if (onApplied) onApplied();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not apply the review list.");
    } finally { setBusy(""); }
  };

  const counts = status?.counts;
  const run = status?.run;
  const ticked = rows.filter((r) => r.checkedCandidateId).length;

  return (
    <section className={`${card} p-4 space-y-3`} data-dvago-fill aria-label="Fill all product images from DVago and Dawaai">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-lg font-extrabold flex items-center gap-2">
            <PhotoIcon className="w-5 h-5" /> Fill all images
          </h2>
          <p className="text-sm text-gray-600 dark:text-slate-400 mt-1 max-w-2xl">
            One go, no batches of 20: every product with no image is searched on
            <strong> DVago and Dawaai</strong> in the background. <strong>Exact matches fill
            automatically</strong> — same name, strength, form and variant, checked on both
            sites. No system is 100%, so anything unsure (wrong strength, different variant,
            the two sites disagreeing, not found) waits in <strong>one review list</strong> below
            instead of being applied. Products that already have an image are never touched.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {running ? (
            <button type="button" className={`${btn} bg-red-600 hover:bg-red-700 text-white`}
              onClick={cancel} disabled={Boolean(busy)} data-dvago-fill-cancel>
              <XCircleIcon className="w-4 h-4" /> {busy === "cancel" ? "Stopping…" : "Cancel fill"}
            </button>
          ) : (
            <button type="button" className={`${btn} bg-emerald-600 hover:bg-emerald-700 text-white`}
              onClick={start} disabled={Boolean(busy) || enabled === false} data-dvago-fill-start>
              <PhotoIcon className="w-4 h-4" /> {busy === "start" ? "Starting…" : "Fill all images"}
            </button>
          )}
          <button type="button" className={btnGhost} onClick={refresh} disabled={Boolean(busy)}>
            <ArrowPathIcon className="w-4 h-4" /> Refresh
          </button>
        </div>
      </div>

      {enabled === false && (
        <p className="text-sm font-semibold text-amber-700 dark:text-amber-300">
          Image Finder is switched off — turn it on in Products → Settings to use image fill.
        </p>
      )}
      {loadError && <p className="text-sm font-semibold text-red-700 dark:text-red-300">{loadError}</p>}

      {run && counts && (
        <div className="space-y-2" data-dvago-fill-progress>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm font-bold">
            <span>{running ? "Filling from DVago + Dawaai…" : run.status === "done" ? "Image fill finished" : run.status === "cancelled" ? "Image fill cancelled" : "Image fill stopped"}</span>
            <span>{counts.done} of {counts.total} done</span>
            <span className="text-emerald-700 dark:text-emerald-300">{counts.filled + counts.applied} filled</span>
            <span className="text-amber-700 dark:text-amber-300">{counts.review} to review</span>
            <span>{counts.notFound} not found</span>
            {counts.error > 0 && <span className="text-red-700 dark:text-red-300">{counts.error} site errors</span>}
            {counts.pending > 0 && <span>{counts.pending} still to do</span>}
          </div>
          <div className="h-3 rounded-full bg-gray-200 dark:bg-slate-700 overflow-hidden" role="progressbar"
            aria-valuenow={dvagoProgressPercent(counts)} aria-valuemin={0} aria-valuemax={100}
            aria-label="Image fill progress">
            <div className="h-full bg-emerald-600 transition-all" style={{ width: `${dvagoProgressPercent(counts)}%` }} />
          </div>
          {run.errorMessage && (
            <p className="text-sm font-semibold text-red-700 dark:text-red-300" role="alert">{run.errorMessage}</p>
          )}
          {running && (
            <p className="text-xs font-semibold text-gray-500 dark:text-slate-400">
              You can leave this page and keep working — progress is saved, and pressing the button again will not start a second run.
            </p>
          )}
        </div>
      )}

      {rows.length > 0 && (
        <div className="space-y-2" data-dvago-review-list>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-extrabold">Review list — {rows.length} product(s) that could not be filled exactly</h3>
            <button type="button" className={`${btn} bg-emerald-600 hover:bg-emerald-700 text-white`}
              onClick={applyReview} disabled={Boolean(busy)} data-dvago-review-apply>
              <CheckCircleIcon className="w-4 h-4" />
              {busy === "review" ? "Applying…" : `Apply ticked (${ticked})`}
            </button>
          </div>
          <p className="text-xs font-semibold text-gray-500 dark:text-slate-400">
            Wrong-strength, different-variant and disagreement rows start unticked. Where both sites found a pack they are shown side by side — tick the right one only after checking it, or mark Skip to leave the image blank.
          </p>
          <ul className="divide-y divide-gray-200 dark:divide-slate-700">
            {rows.map((row) => (
              <li key={row.itemId} className="py-3 space-y-2" data-dvago-review-row={row.itemId}>
                <div className="flex flex-wrap items-start gap-3">
                  <div className="flex-1 min-w-[220px]">
                    <p className="font-extrabold text-sm">{row.productName}</p>
                    <p className="text-xs font-semibold text-amber-700 dark:text-amber-300">{row.message}</p>
                  </div>
                  <label className="flex items-center gap-2 text-sm font-bold cursor-pointer">
                    <input type="checkbox" className="w-4 h-4" checked={Boolean(row.skip)}
                      aria-label={`Skip ${row.productName}, leave image blank`}
                      onChange={(e) => setRows((prev) => prev.map((r) =>
                        r.itemId === row.itemId ? {
                          ...r, skip: e.target.checked,
                          checked: e.target.checked ? false : r.checked,
                          checkedCandidateId: e.target.checked ? null : r.checkedCandidateId,
                        } : r))} />
                    Skip
                  </label>
                </div>
                {row.candidates.length > 0 ? (
                  <div className="flex flex-wrap gap-3" data-dvago-review-candidates>
                    {row.candidates.map((cand) => (
                      <div key={cand.id}
                        className="flex items-center gap-3 rounded-lg border border-gray-200 dark:border-slate-700 p-2 min-w-[260px] flex-1 sm:flex-none"
                        data-dvago-review-candidate={cand.provider}>
                        <div className="w-16 h-16 shrink-0 grid place-items-center rounded-lg bg-gray-50 dark:bg-slate-800 overflow-hidden">
                          <img src={cand.imageUrl} alt={cand.title || row.productName}
                            className="max-h-16 max-w-full object-contain"
                            onError={(e) => { e.currentTarget.style.display = "none"; }} />
                        </div>
                        <div className="min-w-0 flex-1">
                          <p className="text-xs font-extrabold">{cand.providerLabel}</p>
                          {cand.title && (
                            <p className="text-xs text-gray-600 dark:text-slate-400 break-words">{cand.title}</p>
                          )}
                          {cand.sourceUrl && (
                            <a href={cand.sourceUrl} target="_blank" rel="noopener noreferrer"
                              className="text-xs font-bold text-indigo-700 dark:text-indigo-300 hover:underline">
                              View on {cand.providerLabel}
                            </a>
                          )}
                          <label className="flex items-center gap-2 text-sm font-bold cursor-pointer mt-1">
                            <input type="checkbox" className="w-4 h-4"
                              checked={row.checkedCandidateId === cand.id}
                              aria-label={`Apply ${cand.providerLabel} image for ${row.productName}`}
                              onChange={(e) => setRows((prev) => prev.map((r) =>
                                r.itemId === row.itemId ? {
                                  ...r,
                                  checked: e.target.checked,
                                  checkedCandidateId: e.target.checked ? cand.id : null,
                                  skip: false,
                                } : r))} />
                            Apply this image
                          </label>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs font-semibold text-gray-500 dark:text-slate-400">
                    No pack photo found on DVago or Dawaai for this product.
                  </p>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

export function ImageFinderBatch({ embedded = false } = {}) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [enabled, setEnabled] = useState(null);
  const [provider, setProvider] = useState("chain");
  const [googleConfigured, setGoogleConfigured] = useState(false);
  const [cards, setCards] = useState([]);
  const [progress, setProgress] = useState(null);
  // Embedded under Products, the queue defaults to products only; the
  // labelled toggle inside switches to brands (or both) when wanted.
  const [typeFilter, setTypeFilter] = useState(embedded ? "product" : "all");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(""); // batch | accept | card key
  const [batchNo, setBatchNo] = useState(1);
  const [doneSession, setDoneSession] = useState(0);
  const excludeRef = useRef(loadExclude());
  const searchTimer = useRef(null);
  const counts = useMemo(() => batchCounts(cards), [cards]);

  const loadBatch = useCallback(async ({ resetExclude = false } = {}) => {
    if (resetExclude) {
      excludeRef.current = [];
      sessionStorage.removeItem(EXCLUDE_KEY);
      setBatchNo(1); setDoneSession(0);
    }
    setLoading(true);
    try {
      const settingsRes = await axios.get("/api/image-finder/settings").catch(() => ({ data: null }));
      if (settingsRes.data) {
        setEnabled(Boolean(settingsRes.data.image_finder_enabled));
        setProvider(settingsRes.data.image_finder_provider === "google" ? "google" : "chain");
        setGoogleConfigured(Boolean(settingsRes.data.google_configured));
      }
      const { data } = await axios.post("/api/image-finder/batch/next", {
        type: typeFilter, search: search || undefined, size: BATCH_SIZE,
        exclude: excludeRef.current,
      });
      setCards((data?.items || []).map(normalizeBatchItem));
      setProgress(data?.progress || null);
      setLoadError("");
    } catch (err) {
      setLoadError(err?.response?.data?.message || "Could not load the next batch.");
    } finally { setLoading(false); }
  }, [typeFilter, search]);

  useEffect(() => { loadBatch(); }, [loadBatch]);
  useEffect(() => { if (!embedded) document.title = "Product Images - Karobar App"; }, [embedded]);

  const onSearchChange = (value) => {
    clearTimeout(searchTimer.current);
    searchTimer.current = setTimeout(() => setSearch(value), 350);
  };

  const updateCard = (key, patch) =>
    setCards((prev) => prev.map((c) => (c.key === key ? { ...c, ...(typeof patch === "function" ? patch(c) : patch) } : c)));

  const moveCandidate = (cardItem, delta) => updateCard(cardItem.key, (c) => {
    const idx = Math.min(Math.max(c.candidateIdx + delta, 0), Math.max(c.candidates.length - 1, 0));
    return { candidateIdx: idx, checked: defaultBatchChecked(c.candidates[idx]), lowConfirmed: false };
  });

  const searchAgain = async (cardItem) => {
    setBusy(cardItem.key);
    try {
      const { data } = await axios.post("/api/image-finder/search", { entity_type: cardItem.type, entity_id: cardItem.id });
      const found = sortCandidates((data?.candidates || []).map(normalizeCandidate));
      updateCard(cardItem.key, { candidates: found, candidateIdx: 0,
        checked: found.length ? defaultBatchChecked(found[0]) : true,
        usePlaceholder: found.length === 0, noImageFound: found.length === 0,
        lowConfirmed: false, error: "",
        providersTried: data?.providers_tried || [],
        providerErrors: normalizeProviderErrors(data?.provider_errors) });
      if (!found.length) toast(`No image found for ${cardItem.name} — name placeholder will be placed, or pick one with the Google Images button.`);
    } catch (err) {
      toast.error(err?.response?.data?.message || "Image search failed.");
    } finally { setBusy(""); }
  };

  // Manual Google assist: the USER opens Google Images themselves (no
  // automated Google scraping) and pastes back the image URL they picked.
  const openGoogleAssist = async (cardItem) => {
    // Open the tab synchronously so popup blockers allow it, then point it
    // at the assist URL the backend built for this exact item.
    const win = window.open("about:blank", "_blank");
    try {
      const { data } = await axios.get("/api/image-finder/google-assist", {
        params: { entity_type: cardItem.type, entity_id: cardItem.id },
      });
      if (!data?.url) throw new Error("No Google Images link returned.");
      if (win) { win.opener = null; win.location.href = data.url; }
      else window.open(data.url, "_blank", "noopener,noreferrer");
      toast(`Google Images opened for ${cardItem.name} — right-click the right picture, copy its image address, and paste it on this card.`);
    } catch (err) {
      if (win) win.close();
      toast.error(err?.response?.data?.message || err?.message || "Could not open Google Images.");
    }
  };

  const addManualCandidate = async (cardItem) => {
    const imageUrl = (cardItem.manualUrl || "").trim();
    const problem = validateManualImageUrl(imageUrl);
    if (problem) { toast.error(problem); return; }
    setBusy(cardItem.key);
    try {
      const { data } = await axios.post("/api/image-finder/manual-candidate", {
        entity_type: cardItem.type, entity_id: cardItem.id, image_url: imageUrl,
      });
      if (!data?.candidate) throw new Error("No candidate returned.");
      updateCard(cardItem.key, (c) => withManualCandidate(c, data.candidate));
      toast.success(data.existing
        ? "That image is already a candidate on this card — selected for you. Nothing is applied until you accept the batch."
        : "Manual Google pick added as a candidate — check it, then accept the batch to apply it.");
    } catch (err) {
      toast.error(err?.response?.data?.message || err?.message || "Could not add that image URL.");
    } finally { setBusy(""); }
  };

  const rejectCandidate = async (cardItem) => {
    const cand = cardItem.candidates[cardItem.candidateIdx];
    if (!cand) return;
    setBusy(cardItem.key);
    try {
      await axios.post(`/api/image-finder/candidates/${cand.id}/reject`, {});
      updateCard(cardItem.key, (c) => {
        const remaining = c.candidates.filter((_, i) => i !== c.candidateIdx);
        const idx = Math.min(c.candidateIdx, Math.max(remaining.length - 1, 0));
        return { candidates: remaining, candidateIdx: idx,
          checked: remaining.length ? defaultBatchChecked(remaining[idx]) : false,
          usePlaceholder: remaining.length === 0, noImageFound: false, lowConfirmed: false };
      });
      toast.success("Candidate rejected — next candidate shown.");
    } catch (err) { toast.error(err?.response?.data?.message || "Could not reject."); }
    finally { setBusy(""); }
  };

  const skipCard = async (cardItem) => {
    setBusy(cardItem.key);
    try {
      for (const c of cardItem.candidates) {
        await axios.post(`/api/image-finder/candidates/${c.id}/skip`, {});
      }
      excludeRef.current = [...excludeRef.current, { entity_type: cardItem.type, entity_id: cardItem.id }];
      sessionStorage.setItem(EXCLUDE_KEY, JSON.stringify(excludeRef.current));
      setCards((prev) => prev.filter((c) => c.key !== cardItem.key));
      toast(`Skipped ${cardItem.name} for now — it stays in the queue for later.`);
    } catch (err) { toast.error(err?.response?.data?.message || "Could not skip."); }
    finally { setBusy(""); }
  };

  // Accept batch: apply ticked cards only (partial accept OK), unticked /
  // no-candidate cards are excluded this session so the next batch moves on,
  // then the next batch of 20 loads automatically.
  const acceptBatch = async () => {
    if (busy) return;
    const payload = buildBatchApplyPayload(cards);
    const lowUnchecked = cards.filter((c) => {
      const cand = c.candidates[c.candidateIdx];
      return cand && (cand.lowConfidence || isLowConfidence(cand.score) || isAiMismatch(cand)) && !c.checked;
    }).length;
    if (!window.confirm(
      `Accept this batch?\n\n${payload.approve.length} image(s) and ${payload.placeholders.length} name placeholder(s) will be applied.` +
      (lowUnchecked ? `\n${lowUnchecked} low-confidence / agent-mismatch card(s) are unticked and will NOT be applied.` : "") +
      `\n${cards.length - payload.approve.length} card(s) left for later. The next batch of ${BATCH_SIZE} will load.`
    )) return;
    setBusy("accept");
    try {
      let approved = 0; let failed = 0;
      if (payload.approve.length || payload.placeholders.length) {
        const { data } = await axios.post("/api/image-finder/batch/apply", payload);
        approved = (data?.counts?.approved || 0) + (data?.counts?.placeholders || 0);
        failed = data?.counts?.failed || 0;
        const failedIds = new Set((data?.results || []).filter((r) => !r.ok).map((r) => r.candidate_id));
        if (failed) toast.error(`${failed} image(s) failed to apply — they stay in the queue.`);
        // Cards that failed stay eligible later; everything else moves on.
        const approvedKeys = new Set(cards.filter((c) => c.checked && c.candidates[c.candidateIdx]
          && !failedIds.has(c.candidates[c.candidateIdx].id)).map((c) => c.key));
        excludeRef.current = [...excludeRef.current,
          ...cards.filter((c) => !approvedKeys.has(c.key)).map((c) => ({ entity_type: c.type, entity_id: c.id }))];
      } else {
        excludeRef.current = [...excludeRef.current, ...cards.map((c) => ({ entity_type: c.type, entity_id: c.id }))];
      }
      sessionStorage.setItem(EXCLUDE_KEY, JSON.stringify(excludeRef.current));
      setDoneSession((n) => n + approved);
      toast.success(`Batch ${batchNo} accepted: ${approved} applied${failed ? `, ${failed} failed` : ""}. Loading next batch…`);
      setBatchNo((n) => n + 1);
      await loadBatch();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not accept this batch.");
    } finally { setBusy(""); }
  };

  return (
    <div className={`${embedded ? "" : "p-4 sm:p-6 "}space-y-4 text-gray-900 dark:text-slate-100`} data-image-finder data-product-images>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          {embedded ? (
            <h2 className="text-2xl font-extrabold flex items-center gap-2">
              <PhotoIcon className="w-7 h-7" /> Product Images
            </h2>
          ) : (
            <h1 className="text-2xl font-extrabold flex items-center gap-2">
              <PhotoIcon className="w-7 h-7" /> Product Images
            </h1>
          )}
          <p className="text-sm text-gray-600 dark:text-slate-400 mt-1 max-w-2xl">
            No API key needed. Batch mode: {BATCH_SIZE} at a time — products by default, switch the toggle below to brand logos or both — searched through the
            free chain — your approved images, barcode databases, Wikimedia logos, Pakistani pharmacy
            sites (ChemistDirect, Servaid, Healthwire…), then <strong>both DuckDuckGo and Gemini</strong>:
            Gemini writes the search queries, DuckDuckGo fetches the images for both queries, the same
            image from independent sources is merged and scored higher, and Gemini reads the top packs
            to flag wrong ones{googleConfigured ? ", plus your configured Google" : ""}.
            Check the grid, change any card you do not like, then accept the batch — the next {BATCH_SIZE} load
            automatically. Where nothing was found, the name placeholder (black background, white text) is pre-ticked.
          </p>
          <p className="text-xs font-bold mt-1" data-image-finder-provider-mode>
            Search: {provider === "google"
              ? "Google Images only (optional key + cx configured in Settings)"
              : "Dual source — DuckDuckGo + Gemini queries, pharmacy sites first (no Google key required)"}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btnGhost} onClick={() => loadBatch()} disabled={loading || Boolean(busy)}>
            <ArrowPathIcon className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} /> Reload batch
          </button>
          <button type="button" className={btnGhost} onClick={() => loadBatch({ resetExclude: true })} disabled={loading || Boolean(busy)}>
            Start over
          </button>
          <Link to="/products?tab=settings" className={btnGhost}>
            <Cog6ToothIcon className="w-4 h-4" /> Settings
          </Link>
        </div>
      </div>

      <div className="flex items-start gap-2 rounded-xl border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-sm">
        <ShieldCheckIcon className="w-5 h-5 shrink-0 text-emerald-700 dark:text-emerald-300" />
        <p>
          <strong>Batch mode applies nothing automatically</strong> — only ticked cards, on
          <strong> Accept batch</strong>. The image fill above auto-applies <strong>exact
          matches only</strong>; wrong strength / variant / not-found wait in its review list.
          Low-confidence cards are highlighted red and start unticked.
        </p>
      </div>

      <DvagoFillPanel enabled={enabled} onApplied={() => loadBatch()} />

      {enabled === false && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-sm">
          <ExclamationTriangleIcon className="w-5 h-5 shrink-0 text-amber-700 dark:text-amber-300" />
          <p className="flex-1">
            Image Finder is switched <strong>off</strong>. Turn it on in Products → Settings
            before searching — the default no-API chain needs no key, no signup
            and no setup.
          </p>
          <Link to="/products?tab=settings" className={`${btn} bg-amber-600 hover:bg-amber-700 text-white`}>
            Open Image Finder settings
          </Link>
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        {[
          [`Batch ${batchNo} · cards`, counts.total],
          ["Ticked to apply", counts.checked],
          ["Low confidence in batch", counts.lowConfidence],
          ["Applied this session", doneSession],
          ["Still missing after batch", progress?.remaining_after_batch ?? "—"],
        ].map(([label, value]) => (
          <div key={label} className={`${card} p-3`}>
            <div className="text-xs font-bold uppercase tracking-wide text-gray-500 dark:text-slate-400">{label}</div>
            <div className="text-2xl font-extrabold mt-1">{value}</div>
          </div>
        ))}
      </div>
      {progress && (
        <p className="text-xs font-semibold text-gray-500 dark:text-slate-400">
          Progress: {progress.total_missing} missing in total · {progress.in_batch} in this batch ·
          {" "}{progress.with_candidates} with candidates · {progress.without_candidates} without ·
          {" "}{progress.remaining_after_batch} after this batch. Reloading resumes — found candidates are kept.
        </p>
      )}

      {counts.agentChecked > 0 && (
        <p className="text-xs font-semibold text-violet-700 dark:text-violet-300" data-agent-summary>
          Agent checked {counts.agentChecked} of {counts.total} shown
          {counts.agentMismatch ? ` · ${counts.agentMismatch} flagged as mismatch (unticked — tick only if you disagree)` : ""}.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-bold" id="product-images-queue-label">Find images for:</span>
        <div className="inline-flex rounded-lg border border-gray-300 dark:border-slate-600 overflow-hidden" role="tablist" aria-label="Find images for" aria-labelledby="product-images-queue-label" data-image-queue-toggle>
          {[["product", "Products only"], ["brand", "Brands only"], ["all", "All (products + brands)"]].map(([value, label]) => (
            <button key={value} type="button" role="tab" aria-selected={typeFilter === value}
              onClick={() => setTypeFilter(value)}
              className={`karobar-tab px-3 py-2 text-sm font-bold ${typeFilter === value
                ? "is-active"
                : "bg-white dark:bg-slate-800 text-gray-800 dark:text-slate-100"}`}>
              {label}
            </button>
          ))}
        </div>
        <input type="search" placeholder="Search missing items by name…" aria-label="Search missing items"
          className={`${inputClass} flex-1 min-w-[200px]`} onChange={(e) => onSearchChange(e.target.value)} />
        <button type="button" onClick={acceptBatch} disabled={loading || Boolean(busy) || cards.length === 0}
          className={`${btn} bg-emerald-600 hover:bg-emerald-700 text-white`}>
          <CheckCircleIcon className="w-5 h-5" />
          {busy === "accept" ? "Applying…" : `Accept batch (${counts.checked} ticked)`}
        </button>
      </div>

      {loadError ? (
        <div className={`${card} p-6 text-center space-y-3`}>
          <PhotoIcon className="w-10 h-10 mx-auto text-gray-400" />
          <p className="text-sm font-semibold">{loadError}</p>
          <button type="button" className={btnGhost} onClick={() => loadBatch()}>Try again</button>
        </div>
      ) : loading ? (
        <div className={`${card} p-6 text-center text-sm font-semibold`}>
          Searching the {provider === "google" ? "Google Images" : "no-API chain"} for the next batch of {BATCH_SIZE}… local pharmacies are checked first and the search stops as soon as a confident pack is found, so a batch usually takes about a minute. Found candidates are kept — reloading later resumes from them.
        </div>
      ) : cards.length === 0 ? (
        <div className={`${card} p-6 text-center space-y-2`}>
          <CheckCircleIcon className="w-10 h-10 mx-auto text-emerald-600" />
          <p className="font-bold">No more missing images in this queue.</p>
          <p className="text-sm text-gray-600 dark:text-slate-400">
            {doneSession ? `${doneSession} applied this session. ` : ""}
            Skipped items return on Start over.
          </p>
        </div>
      ) : (
        <>
          <div className="grid sm:grid-cols-2 xl:grid-cols-4 gap-3" data-image-finder-batch-grid>
            {cards.map((item) => {
              const cand = item.candidates[item.candidateIdx] || null;
              const low = cand && (cand.lowConfidence || isLowConfidence(cand.score));
              const aiMismatch = isAiMismatch(cand);
              const cardBusy = busy === item.key;
              return (
                <article key={item.key}
                  className={`${card} p-3 space-y-2 ${low || aiMismatch ? "ring-2 ring-red-500" : item.checked && cand ? "ring-2 ring-emerald-500" : ""}`}
                  data-batch-card={item.key}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <h2 className="font-extrabold text-sm truncate" title={item.name}>{item.name}</h2>
                      <p className="text-xs text-gray-500 dark:text-slate-400 truncate">
                        {item.type === "brand" ? "Brand logo" : [item.brandName, item.formulation, item.packSize ? `Pack of ${item.packSize}` : ""].filter(Boolean).join(" · ") || "Product"}
                      </p>
                    </div>
                    {cand && (
                      <span className="flex flex-col items-end gap-1 shrink-0">
                        <ScoreBadge score={cand.score} />
                        <ProviderBadge candidate={cand} />
                        {cand.agreementCount >= 2 && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-200"
                            data-source-agreement={cand.agreementCount}
                            title="The same image was found by independent sources">
                            {cand.agreementCount} sources agree
                          </span>
                        )}
                      </span>
                    )}
                  </div>

                  <div className="grid place-items-center h-40 rounded-lg bg-gray-50 dark:bg-slate-800 overflow-hidden">
                    {cand ? (
                      <img src={cand.imageUrl} alt={cand.title || `Candidate for ${item.name}`}
                        className="max-h-40 max-w-full object-contain"
                        onError={(e) => { e.currentTarget.style.display = "none"; }} />
                    ) : (
                      <span className="grid place-items-center w-full h-full bg-black text-white px-3"
                        data-name-placeholder={item.name}>
                        <span className="text-center font-extrabold text-xl leading-tight break-words">
                          {item.name}
                        </span>
                      </span>
                    )}
                  </div>

                  <AgentVerdict candidate={cand} />
                  {aiMismatch && (
                    <p className="flex items-start gap-1.5 text-xs font-bold text-red-700 dark:text-red-300" role="alert">
                      <ExclamationTriangleIcon className="w-4 h-4 shrink-0" />
                      Agent says this is a different product — not ticked. Try Next / Search again, or tick only if you have checked the pack yourself.
                    </p>
                  )}
                  {low && (
                    <p className="flex items-start gap-1.5 text-xs font-bold text-red-700 dark:text-red-300" role="alert">
                      <ExclamationTriangleIcon className="w-4 h-4 shrink-0" />
                      Low-confidence match — not ticked. Check name, strength and pack before ticking.
                    </p>
                  )}
                  {!cand && (
                    <p className="text-xs font-bold">
                      {item.error
                        ? `Search error: ${item.error} Tick below only if you want the name placeholder instead.`
                        : "No image found — this black name placeholder will be placed, or pick one yourself with the Google Images button below."}
                    </p>
                  )}
                  {cand && (
                    <div className="text-xs space-y-1">
                      {cand.title && <p className="font-semibold line-clamp-2" title={cand.title}>{cand.title}</p>}
                      <p className="text-gray-500 dark:text-slate-400">
                        Found via <strong>{cand.providerLabel}</strong>
                        {cand.sourceName ? <> · Source: </> : null}
                        {cand.sourceUrl ? (
                          <a href={cand.sourceUrl} target="_blank" rel="noopener noreferrer"
                            className="inline-flex items-center gap-0.5 text-indigo-700 dark:text-indigo-300 hover:underline font-bold">
                            {cand.sourceName || cand.sourceUrl}
                            <ArrowTopRightOnSquareIcon className="w-3 h-3" />
                          </a>
                         ) : (cand.sourceName || "")}
                      </p>
                      {cand.reasons.length > 0 && (
                        <p className="text-gray-500 dark:text-slate-400 line-clamp-2" title={cand.reasons.join("; ")}>
                          Why: {cand.reasons.join("; ")}
                        </p>
                      )}
                    </div>
                  )}
                  {(item.providersTried?.length > 0 || item.providerErrors?.length > 0) && (
                    <p className="text-[11px] text-gray-500 dark:text-slate-400" data-providers-tried>
                      {item.providersTried?.length > 0 && (
                        <>Sources tried: {providersTriedLabel(item.providersTried)}. </>
                      )}
                      {item.geminiQueries?.length > 0 && (
                        <>Gemini query: “{item.geminiQueries[0]}”. </>
                      )}
                      {item.providerErrors?.length > 0 && (
                        <span title={item.providerErrors.map((e) => `${e.providerLabel}: ${e.message}`).join("\n")}>
                          Skipped: {item.providerErrors.map((e) => e.providerLabel).join(", ")}.
                        </span>
                      )}
                    </p>
                  )}

                  {item.candidates.length > 1 && (
                    <div className="flex items-center gap-1.5">
                      <button type="button" className={`${btnSmall} ${btnGhost}`} disabled={item.candidateIdx === 0 || cardBusy}
                        onClick={() => moveCandidate(item, -1)} aria-label={`Previous candidate for ${item.name}`}>
                        <ChevronLeftIcon className="w-3.5 h-3.5" />
                      </button>
                      <span className="text-xs font-bold flex-1 text-center">
                        Candidate {item.candidateIdx + 1} of {item.candidates.length}
                      </span>
                      <button type="button" className={`${btnSmall} ${btnGhost}`} disabled={item.candidateIdx >= item.candidates.length - 1 || cardBusy}
                        onClick={() => moveCandidate(item, 1)} aria-label={`Next candidate for ${item.name}`}>
                        Next <ChevronRightIcon className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}

                  <label className="flex items-center gap-2 rounded-lg px-2 py-2 text-sm font-bold bg-gray-50 dark:bg-slate-800 cursor-pointer">
                    <input type="checkbox" className="w-4 h-4" disabled={cardBusy}
                      checked={Boolean(item.checked && (cand || item.usePlaceholder))}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        if (checked && (low || aiMismatch) && !window.confirm(
                          aiMismatch
                            ? `The agent flagged this image for ${item.name} as a mismatch${cand?.aiExplanation ? `: ${cand.aiExplanation}` : ""}.\n\nTick it for this batch anyway?`
                            : `Low-confidence match for ${item.name}. The picture may show a different strength or pack.\n\nTick it for this batch anyway?`
                        )) return;
                        updateCard(item.key, { checked, lowConfirmed: Boolean(checked && (low || aiMismatch)) });
                      }} />
                    {cand ? "Apply this image" : "Apply name placeholder"}
                  </label>

                  <div className="flex flex-wrap gap-1.5">
                    <button type="button" className={`${btnSmall} bg-indigo-600 hover:bg-indigo-700 text-white`}
                      disabled={cardBusy || enabled === false} onClick={() => searchAgain(item)}>
                      <MagnifyingGlassIcon className="w-3.5 h-3.5" /> {cardBusy ? "Working…" : "Search again"}
                    </button>
                    <button type="button" className={`${btnSmall} bg-red-600 hover:bg-red-700 text-white`}
                      disabled={!cand || cardBusy} onClick={() => rejectCandidate(item)}>
                      <XCircleIcon className="w-3.5 h-3.5" /> Reject
                    </button>
                    <button type="button" className={`${btnSmall} ${btnGhost}`}
                      disabled={cardBusy} onClick={() => skipCard(item)}>
                      <ForwardIcon className="w-3.5 h-3.5" /> Skip
                    </button>
                    <button type="button" className={`${btnSmall} bg-white dark:bg-slate-800 border border-gray-300 dark:border-slate-600 text-gray-800 dark:text-slate-100`}
                      disabled={cardBusy} onClick={() => openGoogleAssist(item)}
                      data-google-assist={item.key}
                      title="Open Google Images for this item in your browser and pick the picture yourself">
                      <ArrowTopRightOnSquareIcon className="w-3.5 h-3.5" /> Google Images
                    </button>
                  </div>

                  <div className="flex items-center gap-1.5" data-manual-candidate={item.key}>
                    <input
                      type="url"
                      value={item.manualUrl || ""}
                      disabled={cardBusy}
                      onChange={(e) => updateCard(item.key, { manualUrl: e.target.value })}
                      onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addManualCandidate(item); } }}
                      placeholder="Paste image URL from Google Images…"
                      aria-label={`Paste an image URL for ${item.name}`}
                      className="h-8 flex-1 min-w-0 border rounded-lg px-2 text-xs font-semibold bg-white dark:bg-slate-800 border-gray-300 dark:border-slate-600 text-gray-900 dark:text-slate-100"
                    />
                    <button type="button" className={`${btnSmall} bg-indigo-600 hover:bg-indigo-700 text-white shrink-0`}
                      disabled={cardBusy || !(item.manualUrl || "").trim()}
                      onClick={() => addManualCandidate(item)}>
                      Add
                    </button>
                  </div>
                </article>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 sticky bottom-3">
            <p className="text-sm font-bold bg-white/90 dark:bg-slate-900/90 rounded-lg px-3 py-2 border border-gray-200 dark:border-slate-700">
              Batch {batchNo}: {counts.checked} of {counts.total} ticked
              {counts.lowConfidence ? ` · ${counts.lowConfidence} low-confidence (unticked unless you tick them)` : ""}
            </p>
            <button type="button" onClick={acceptBatch} disabled={Boolean(busy)}
              className={`${btn} bg-emerald-600 hover:bg-emerald-700 text-white shadow-lg`}>
              <SparklesIcon className="w-5 h-5" />
              {busy === "accept" ? "Applying…" : `Accept batch & load next ${BATCH_SIZE}`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export default function ImageFinderPage() {
  return <ImageFinderBatch />;
}
