// Global print popup — ONLY entry (Malik 2026-12-16: Enter prints
// directly, NO native dialog). Preview/template picker preserved.
// Lifecycle state machine: idle -> printing -> printed: close(true);
// cancelled: back to preview, still open, resolve NOT called (retry or
// close manually); error: error banner + preview retained. While
// printing, Esc/backdrop/X/Cancel/template/Print are all locked out.
// Keyboard-only counter flow (Malik 2026-12-13, no mouse):
// ArrowUp/ArrowDown cycle templates (wrap), preview follows,
// Enter prints the selected template, Esc closes, Left/Right
// toggle A4 Fit/100% zoom.
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import useModalFocusTrap from "@/hooks/useModalFocusTrap.js";
import axios from "axios";
import {
  OPEN_PRINT_POPUP_EVENT,
  isElectronPrintEnvironment,
  normalizeDialogPrintResult,
  setPrintPopupPrinting,
} from "@/utils/printHelper.js";
import {
  builtinTemplatesForType,
  cycleTemplateId,
  normalizeCustomTemplates,
  templateFromUrl,
  urlWithTemplate,
} from "@/utils/printTemplates.js";
import { ScaledPagePreviewFrame, SignedPrintPreviewFrame } from "@/components/SignedPrintPreview.jsx";
import { A4_HEIGHT_PX, A4_WIDTH_PX, fitPageScale } from "@/utils/printPreviewScale.js";
import {
  PRINT_LANGUAGES, normalizePrintLanguage, resolvePrintLanguage,
  urlWithPrintLanguage, printLanguageFromUrl,
} from "@/utils/module4.js";

function MiniTemplatePreview({ template }) {
  const o = template.options || {};
  const bar = (w, h = 5, dark = false) => (
    <div style={{ width: w, height: h, borderRadius: 2, background: dark ? "#111827" : "#cbd5e1", margin: "3px auto" }} />
  );
  return (
    <div aria-hidden="true" style={{ padding: "8px 10px", background: "#fff", height: "100%", boxSizing: "border-box" }}>
      {o.showLogo !== false && bar("34%", 10, true)}
      {o.showStoreInfo !== false && bar("55%")}
      {bar("70%", 4)}
      <div style={{ borderTop: "1px dashed #94a3b8", margin: "6px 0" }} />
      {bar("90%", 4)}{bar("82%", 4)}{bar("88%", 4)}
      <div style={{ borderTop: "1px dashed #94a3b8", margin: "6px 0" }} />
      {bar("45%", 8, true)}
      {o.footerNote ? bar("60%", 4) : null}
    </div>
  );
}

// Browser fallback safety net: if afterprint never arrives (dialog
// stuck, browser quirk), unlock back to the preview with an error
// instead of locking the popup forever. Browsers cannot distinguish
// print vs cancel in their dialog — afterprint is treated as printed
// (documented limitation); a print completed after this timeout keeps
// the preview, and the user closes it manually.
const BROWSER_PRINT_TIMEOUT_MS = 60_000;

export default function PrintPopup() {
  const [job, setJob] = useState(null); // {url, html, title, template, mintUrl, mintParams, allowTemplate, resolve}
  const [previewUrl, setPreviewUrl] = useState(null);
  const [template, setTemplate] = useState("standard");
  // Module 4 per-print language override (English / اردو / Both).
  // English default leaves the print URL untouched (zero change).
  const [language, setLanguage] = useState("en");
  const languageRef = useRef("en");
  const [customs, setCustoms] = useState([]);
  const [settings, setSettings] = useState(null);
  const [geometry, setGeometry] = useState(null); // {paperWidthMm, contentWidthMm, isThermal}
  const [frameHeight, setFrameHeight] = useState(520);
  const [zoom, setZoom] = useState("fit"); // A4: fit full page | 100%
  const [previewBox, setPreviewBox] = useState({ w: 0, h: 0 });
  const previewBoxRef = useRef(null);
  const [printState, setPrintState] = useState("idle"); // idle | printing
  const [printError, setPrintError] = useState(null);
  const [printNotice, setPrintNotice] = useState(null);
  const [switching, setSwitching] = useState(false);
  const printing = printState === "printing";
  const iframeRef = useRef(null);
  const printingRef = useRef(false);
  const switchingRef = useRef(false);
  const templateRef = useRef(template);
  templateRef.current = template;
  const previewUrlRef = useRef(null);
  previewUrlRef.current = previewUrl;
  const jobRef = useRef(null);
  jobRef.current = job;
  // Keyboard handler reads live picker state through refs (capture
  // listener registered once per job, never stale).
  const templatesRef = useRef([]);
  const showPickerRef = useRef(false);
  const isThermalRef = useRef(true);
  const pendingTemplateRef = useRef(null); // queued arrow target mid-switch
  const cardRefs = useRef(new Map());

  // Synchronous lock: taken before any await in handlePrint, mirrored
  // into printHelper so Ctrl+P / a second openPrintPopup are ignored.
  const lockPrinting = useCallback(() => {
    printingRef.current = true;
    setPrintPopupPrinting(true);
    setPrintError(null);
    setPrintNotice(null);
    setPrintState("printing");
  }, []);

  const unlockPrinting = useCallback(() => {
    printingRef.current = false;
    setPrintPopupPrinting(false);
    setPrintState("idle");
  }, []);

  // Terminal close (printed, or manual close while idle). Resolves the
  // job exactly once; jobRef is cleared before resolving.
  const closeNow = useCallback((printed) => {
    const current = jobRef.current;
    jobRef.current = null;
    setJob(null);
    setPreviewUrl(null);
    setGeometry(null);
    setPrintError(null);
    setPrintNotice(null);
    unlockPrinting();
    current?.resolve?.(Boolean(printed));
  }, [unlockPrinting]);

  // User-initiated close (Esc/backdrop/X/Cancel): ignored while printing.
  const requestClose = useCallback(() => {
    if (printingRef.current) return;
    closeNow(false);
  }, [closeNow]);

  // Tab trap + focus restore (Esc stays with the popup handler below
  // because it must respect the printing lock).
  const modalRef = useModalFocusTrap({
    isOpen: Boolean(job),
    onClose: requestClose,
    handleEscape: false,
    autoFocus: false,
  });

  // Cancel/failure: return to the preview, stay open, resolve NOT
  // called — the user can retry Print or close manually.
  const returnToPreview = useCallback(({ error = null, notice = null } = {}) => {
    unlockPrinting();
    setPrintError(error);
    setPrintNotice(notice);
  }, [unlockPrinting]);

  // Never leave the shared lock held if the popup unmounts mid-print.
  useEffect(() => () => setPrintPopupPrinting(false), []);

  useEffect(() => {
    const onOpen = (e) => {
      const detail = e.detail || {};
      if (printingRef.current) {
        // Never replace the popup mid-print (also covers direct event
        // dispatch from the Electron shell, bypassing printHelper).
        detail.resolve?.(false);
        return;
      }
      // A second print request while idle replaces the open popup.
      jobRef.current?.resolve?.(false);
      setGeometry(null);
      setPrintError(null);
      setPrintNotice(null);
      unlockPrinting();
      const initialLang = resolvePrintLanguage({
        perPrint: detail.language,
        customer: detail.customerPrintLanguage,
        shop: printLanguageFromUrl(detail.url),
      });
      languageRef.current = initialLang;
      setLanguage(initialLang);
      setPreviewUrl(detail.url
        ? (initialLang === "en" ? detail.url : urlWithPrintLanguage(detail.url, initialLang))
        : null);
      setTemplate(detail.template || templateFromUrl(detail.url) || "standard");
      jobRef.current = detail;
      setJob(detail);
      axios.get("/api/settings").then(({ data }) => {
        if (jobRef.current !== detail) return; // superseded while loading
        setSettings(data || null);
        // Shop default language applies only when neither the caller
        // nor the customer nor the URL already chose one.
        if (!detail.language && !detail.customerPrintLanguage
          && !printLanguageFromUrl(detail.url) && detail.url
          && detail.allowLanguage !== false) {
          const shopLang = normalizePrintLanguage(data?.distribution_print_language);
          if (shopLang !== "en") {
            languageRef.current = shopLang;
            setLanguage(shopLang);
            setPreviewUrl((prev) => urlWithPrintLanguage(prev || detail.url, shopLang));
          }
        }
        if (!detail.template && !templateFromUrl(detail.url)) {
          const isThermal = String(data?.printer_type || "thermal").toLowerCase() === "thermal";
          setTemplate((isThermal ? data?.thermal_template : data?.a4_template) || "standard");
        }
      }).catch(() => { if (jobRef.current === detail) setSettings(null); });
      axios.get("/api/print-templates")
        .then(({ data }) => setCustoms(normalizeCustomTemplates(data)))
        .catch(() => setCustoms([]));
    };
    window.addEventListener(OPEN_PRINT_POPUP_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_PRINT_POPUP_EVENT, onOpen);
  }, [unlockPrinting]);

  const switchTemplate = useCallback(async (next) => {
    const current = jobRef.current;
    // Refs, not state closures: rapid clicks / a print starting
    // mid-switch must see the current template and guards.
    if (!current?.url || next === templateRef.current) return;
    if (printingRef.current) return;
    if (switchingRef.current) {
      // Rapid ArrowUp/Down: highlight moves now, preview switch queues
      // to the latest target instead of dropping keypresses.
      pendingTemplateRef.current = next;
      setTemplate(next);
      return;
    }
    switchingRef.current = true;
    setPrintError(null);
    setPrintNotice(null);
    setTemplate(next);
    setSwitching(true);
    try {
      let url = null;
      if (current.mintUrl) {
        // Re-mint a signed URL bound to the chosen template.
        const { data } = await axios.get(current.mintUrl, {
          params: { ...(current.mintParams || {}), template: next, lang: languageRef.current },
          cache: false,
        });
        url = data?.url || null;
        if (url && templateFromUrl(url) !== next) url = urlWithTemplate(url, next);
      }
      if (jobRef.current !== current) return; // popup replaced/closed
      setPreviewUrl(url || urlWithTemplate(current.url, next));
    } catch {
      if (jobRef.current === current) {
        setPreviewUrl(urlWithTemplate(current.url, next));
      }
    } finally {
      switchingRef.current = false;
      setSwitching(false);
      const pending = pendingTemplateRef.current;
      pendingTemplateRef.current = null;
      if (pending && pending !== next && jobRef.current === current) {
        switchTemplate(pending);
      }
    }
  }, []);

  const switchLanguage = useCallback(async (next) => {
    const current = jobRef.current;
    if (!current?.url || next === languageRef.current) return;
    if (printingRef.current || switchingRef.current) return;
    languageRef.current = next;
    setLanguage(next);
    switchingRef.current = true;
    setSwitching(true);
    setPrintError(null);
    try {
      let url = null;
      if (current.mintUrl) {
        const { data } = await axios.get(current.mintUrl, {
          params: { ...(current.mintParams || {}), template: templateRef.current, lang: next },
          cache: false,
        });
        url = data?.url || null;
        if (url && printLanguageFromUrl(url) !== next) url = urlWithPrintLanguage(url, next);
      }
      if (jobRef.current !== current) return;
      setPreviewUrl(url || urlWithPrintLanguage(previewUrlRef.current || current.url, next));
    } catch {
      if (jobRef.current === current) {
        setPreviewUrl(urlWithPrintLanguage(previewUrlRef.current || current.url, next));
      }
    } finally {
      switchingRef.current = false;
      setSwitching(false);
    }
  }, []);

  const handlePrint = useCallback(async () => {
    const current = jobRef.current;
    if (!current || printingRef.current || switchingRef.current) return;
    // Synchronous lock BEFORE any await: duplicate Print/Enter/Ctrl+P,
    // Esc, backdrop, X, Cancel and the template picker all check it.
    lockPrinting();
    const electron = typeof window !== "undefined" ? window.karobarElectron : null;
    const isElectron = isElectronPrintEnvironment({
      karobarElectron: electron,
      userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "",
    });
    if (isElectron) {
      // Electron NEVER falls back to the browser iframe: a missing
      // bridge is a visible error with the preview retained.
      if (typeof electron?.dialogPrint !== "function") {
        returnToPreview({
          error: "Printing is unavailable: the Electron print bridge (dialogPrint) is missing. "
            + "Restart Karobar App and try again — nothing was printed.",
        });
        return;
      }
      let result;
      try {
        const preview = previewUrlRef.current;
        const payload = current.html && !preview
          ? { html: current.html }
          : { url: new URL(preview || current.url, window.location.origin).href };
        result = normalizeDialogPrintResult(await electron.dialogPrint(payload));
      } catch (err) {
        result = { status: "error", error: err?.message || String(err) };
      }
      if (jobRef.current !== current) return; // superseded; lock already reset
      if (result.status === "printed") {
        closeNow(true);
      } else if (result.status === "cancelled") {
        returnToPreview({
          notice: "Printing stopped. Preview kept — press Print to retry, or Cancel to close.",
        });
      } else {
        returnToPreview({
          error: `Printing failed${result.error ? `: ${result.error}` : ""}. `
            + "Preview kept — check the printer, then press Print to retry.",
        });
      }
      return;
    }
    // Browser fallback (non-Electron only): print the preview iframe.
    // afterprint is ambiguous (print vs cancel indistinguishable), so
    // it closes as printed; no focus-timer hack. A timeout returns to
    // the preview with an error if afterprint never arrives.
    const win = iframeRef.current?.contentWindow;
    if (!win) {
      returnToPreview({ error: "Print preview is not ready yet. Wait a moment, then press Print again." });
      return;
    }
    let done = false;
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      try { win.removeEventListener("afterprint", finish); } catch { /* frame gone */ }
    };
    const finish = () => {
      if (done) return;
      done = true;
      cleanup();
      if (jobRef.current === current) closeNow(true);
    };
    timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      if (jobRef.current === current) {
        returnToPreview({
          error: "No response from the browser print dialog. Preview kept — "
            + "if it did print, close this preview; otherwise press Print to retry.",
        });
      }
    }, BROWSER_PRINT_TIMEOUT_MS);
    try {
      win.addEventListener("afterprint", finish, { once: true });
      win.focus();
      win.print();
    } catch (err) {
      if (!done) {
        done = true;
        cleanup();
        returnToPreview({
          error: `Printing failed${err?.message ? `: ${err.message}` : ""}. Preview kept — press Print to retry.`,
        });
      }
    }
  }, [closeNow, lockPrinting, returnToPreview]);

  useEffect(() => {
    if (!job) return undefined;
    const onKey = (e) => {
      const keys = ["Escape", "Enter", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];
      if (!keys.includes(e.key)) return;
      if (printingRef.current) {
        // No close/duplicate/template change while printing; arrows must not scroll behind.
        e.preventDefault();
        return;
      }
      const tag = String(e.target?.tagName || "").toLowerCase();
      const typing = ["input", "textarea", "select"].includes(tag) || e.target?.isContentEditable;
      if (typing) return; // never hijack keys while typing
      if (e.key === "Escape") { e.preventDefault(); requestClose(); return; }
      if (e.key === "Enter") {
        // Enter on a focused button/link activates THAT control
        // (Cancel cancels, Print prints) — never print from Cancel.
        if (e.target?.closest?.("button, a[href], [role='button']")) return;
        // Print lock inside handlePrint makes repeat Enter a no-op.
        e.preventDefault();
        handlePrint();
        return;
      }
      // Arrows: stop page-behind scroll, then act.
      e.preventDefault();
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        if (!showPickerRef.current) return;
        const base = pendingTemplateRef.current || templateRef.current;
        const next = cycleTemplateId(templatesRef.current, base, e.key === "ArrowDown" ? 1 : -1);
        if (next) switchTemplate(next);
      } else if (!isThermalRef.current) {
        setZoom(e.key === "ArrowRight" ? "100" : "fit");
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [job, requestClose, handlePrint, switchTemplate]);

  useEffect(() => {
    const el = previewBoxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => setPreviewBox({ w: el.clientWidth || 0, h: el.clientHeight || 0 }));
    ro.observe(el);
    setPreviewBox({ w: el.clientWidth || 0, h: el.clientHeight || 0 });
    return () => ro.disconnect();
  }, [job]);

  // Keep the keyboard-selected template card visible in the picker.
  useEffect(() => {
    if (!job) return;
    cardRefs.current.get(template)?.scrollIntoView({ block: "nearest" });
  }, [job, template]);

  if (!job) return null;

  const isThermal = geometry
    ? geometry.isThermal
    : String(settings?.printer_type || "thermal").toLowerCase() === "thermal";
  const paperMm = geometry?.paperWidthMm || (isThermal
    ? (Number(settings?.print_paper_size_mm) || (["minimal", "compact"].includes(template) ? 58 : 80))
    : 210);
  const contentMm = geometry?.contentWidthMm
    || (Number(settings?.print_paper_width_mm) > 0
      ? Number(settings.print_paper_width_mm)
      : isThermal ? (paperMm === 58 ? 48 : 68) : 190);
  const templates = [...builtinTemplatesForType(isThermal ? "thermal" : "a4"), ...customs];
  const showPicker = Boolean(job.url) && job.allowTemplate !== false;
  templatesRef.current = templates;
  showPickerRef.current = showPicker;
  isThermalRef.current = isThermal;
  // A4: full 210x297 page fit into the preview pane (zoom 100% =
  // true size with scroll). Thermal: true width, unscaled.
  const a4Scale = !isThermal && zoom === "fit"
    ? fitPageScale(Math.max(0, previewBox.w - 36), Math.max(0, previewBox.h - 36))
    : 1;

  const onFrameLoad = () => {
    try {
      const doc = iframeRef.current?.contentDocument;
      if (!doc) return;
      // The print HTML carries a standalone-page "Print" button (.noprint,
      // hidden only in @media print). Inside this popup it showed as a
      // stray button inside the receipt preview — hide it here too; the
      // popup has its own Print button and print output is unchanged.
      const hideNoPrint = doc.createElement("style");
      hideNoPrint.textContent = ".noprint{display:none!important}";
      doc.head?.appendChild(hideNoPrint);
      const meta = doc.querySelector('meta[name="karobar-print-config"]');
      if (meta) {
        const cfg = JSON.parse(meta.getAttribute("content") || "{}");
        const eff = cfg.effective || {};
        if (eff.paperWidthMm || cfg.paperWidthMm) {
          setGeometry({
            isThermal: cfg.isThermal !== false,
            paperWidthMm: Number(eff.paperWidthMm || cfg.paperWidthMm) || null,
            contentWidthMm: Number(eff.contentWidthMm || eff.printableWidthMm || cfg.contentWidthMm) || null,
          });
        }
      }
      const h = Math.max(doc.body?.scrollHeight || 0, doc.documentElement?.scrollHeight || 0);
      if (h > 0) setFrameHeight(Math.min(Math.max(h + 24, 320), Math.round(window.innerHeight * 0.62)));
    } catch { /* cross-origin preview: keep settings geometry */ }
  };

  return createPortal(
    <div
      ref={modalRef}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label={job.title || "Print preview"}
      data-testid="print-popup"
      onClick={(e) => { if (e.target === e.currentTarget) requestClose(); }}
      style={{
        // Explicit viewport size: body{transform:translateZ(0)} in
        // app.css makes fixed/inset resolve against body, not viewport.
        position: "fixed", top: 0, left: 0, width: "100vw", height: "100dvh",
        zIndex: 10000, display: "flex",
        alignItems: "center", justifyContent: "center", padding: 16,
        background: "rgba(2, 6, 23, 0.62)", backdropFilter: "blur(3px)",
      }}
    >
      <div style={{
        display: "flex", flexDirection: "column", width: isThermal ? "min(880px, 100%)" : "min(1180px, 100%)",
        height: "min(92vh, 880px)", borderRadius: 20, overflow: "hidden",
        background: "var(--workspace-surface, #fff)", color: "var(--workspace-ink, #0f172a)",
        border: "1px solid var(--workspace-border, #e2e8f0)",
        boxShadow: "0 24px 64px rgba(2,6,23,.35)",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "14px 18px", borderBottom: "1px solid var(--workspace-border, #e2e8f0)" }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontWeight: 800, fontSize: 16, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {job.title || "Print preview"}
            </div>
            <div style={{ fontSize: 12, opacity: 0.72 }}>
              {isThermal ? `Thermal · ${paperMm}mm paper · ${contentMm}mm content` : `A4 · ${contentMm}mm content`}
              {showPicker ? ` · Template: ${templates.find((t) => t.id === template)?.name || template}` : ""}
              {" · Nothing prints until you press Print"}
            </div>
          </div>
          {!isThermal && (
            <span style={{ display: "inline-flex", gap: 4 }} role="group" aria-label="Preview zoom">
              {[["fit", "Fit page"], ["100", "100%"]].map(([v, label]) => (
                <button key={v} type="button" aria-pressed={zoom === v}
                  onClick={() => setZoom(v)}
                  className={`karobar-tab products-action ${zoom === v ? "is-active" : "theme-btn-secondary"}`}>
                  {label}
                </button>
              ))}
            </span>
          )}
          <button type="button" onClick={requestClose} disabled={printing} aria-label="Close print preview"
            className="products-action theme-btn-secondary">✕</button>
        </div>

        {printError && (
          <div role="alert" data-testid="print-popup-error" style={{
            padding: "10px 18px", fontSize: 13, fontWeight: 600,
            background: "color-mix(in srgb, #dc2626 12%, transparent)",
            color: "#b91c1c", borderBottom: "1px solid color-mix(in srgb, #dc2626 35%, transparent)",
          }}>{printError}</div>
        )}
        {printNotice && !printError && (
          <div role="status" data-testid="print-popup-notice" style={{
            padding: "10px 18px", fontSize: 13, fontWeight: 600,
            background: "color-mix(in srgb, #d97706 12%, transparent)",
            color: "#b45309", borderBottom: "1px solid color-mix(in srgb, #d97706 35%, transparent)",
          }}>{printNotice}</div>
        )}

        <div style={{ display: "flex", minHeight: 0, flex: 1 }}>
          {showPicker && (
            <div style={{
              width: 196, flexShrink: 0, overflowY: "auto", padding: 12,
              borderRight: "1px solid var(--workspace-border, #e2e8f0)",
              display: "flex", flexDirection: "column", gap: 10,
            }}>
              <div style={{ fontSize: 11, fontWeight: 800, letterSpacing: ".06em", textTransform: "uppercase", opacity: 0.65 }}>
                Template
              </div>
              {templates.map((t) => {
                const active = t.id === template;
                return (
                  <button
                    key={t.id}
                    ref={(el) => { if (el) cardRefs.current.set(t.id, el); else cardRefs.current.delete(t.id); }}
                    data-template-id={t.id}
                    type="button"
                    aria-pressed={active}
                    disabled={switching || printing}
                    onClick={() => switchTemplate(t.id)}
                    style={{
                      textAlign: "left", padding: 8, borderRadius: 14, cursor: "pointer", minWidth: 0, overflow: "hidden", flexShrink: 0,
                      border: `2px solid ${active ? "var(--workspace-accent, #2563eb)" : "var(--workspace-border, #e2e8f0)"}`,
                      background: active ? "color-mix(in srgb, var(--workspace-accent, #2563eb) 8%, transparent)" : "transparent",
                      color: "inherit",
                    }}
                  >
                    <span style={{ display: "block", height: isThermal ? 86 : "auto", overflow: "hidden", borderRadius: 8, border: "1px solid var(--workspace-border, #e2e8f0)", background: "#fff", pointerEvents: "none" }}>
                      {t.custom ? (
                        <MiniTemplatePreview template={t} />
                      ) : !isThermal ? (
                        <ScaledPagePreviewFrame path={`/print/a4-preview/${t.id}`}
                          title={`${t.name} template thumbnail`} />
                      ) : (
                        <span style={{ display: "block", width: "200%", height: "200%", transform: "scale(.5)", transformOrigin: "top left" }}>
                          <SignedPrintPreviewFrame
                            path={`/print/${isThermal ? "thermal" : "a4"}-preview/${t.id}`}
                            sandbox="allow-same-origin allow-scripts"
                            scrolling="no"
                            title={`${t.name} template thumbnail`}
                            style={{ width: "100%", height: "100%", border: 0, overflow: "hidden" }}
                          />
                        </span>
                      )}
                    </span>
                    <span style={{ display: "block", fontWeight: 700, fontSize: 13, marginTop: 6 }}>
                      {t.name}{active ? " ✓" : ""}
                    </span>
                    <span style={{ display: "block", fontSize: 11, opacity: 0.7 }}>{t.description}</span>
                  </button>
                );
              })}
            </div>
          )}

          <div ref={previewBoxRef} style={{
            flex: 1, minWidth: 0, overflow: "auto", padding: 18,
            background: "color-mix(in srgb, var(--workspace-ink, #0f172a) 6%, transparent)",
            display: "flex", justifyContent: "center", alignItems: "flex-start",
          }}>
            <div data-testid="print-preview-page" style={isThermal ? { flexShrink: 0 } : {
              width: A4_WIDTH_PX * a4Scale, height: A4_HEIGHT_PX * a4Scale,
              flexShrink: 0, overflow: "hidden", background: "#fff",
              boxShadow: "0 8px 28px rgba(2,6,23,.22)",
            }}>
              <iframe
                ref={iframeRef}
                key={previewUrl || "html"}
                title={job.title || "Print preview"}
                src={previewUrl || undefined}
                srcDoc={previewUrl ? undefined : job.html}
                sandbox="allow-same-origin allow-scripts allow-modals"
                onLoad={onFrameLoad}
                style={isThermal ? {
                  width: `${paperMm}mm`, maxWidth: "none", flexShrink: 0,
                  height: frameHeight, border: 0, background: "#fff",
                  boxShadow: "0 8px 28px rgba(2,6,23,.22)",
                } : {
                  width: A4_WIDTH_PX, height: A4_HEIGHT_PX, border: 0,
                  background: "#fff", transform: `scale(${a4Scale})`,
                  transformOrigin: "top left",
                }}
              />
            </div>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 18px", borderTop: "1px solid var(--workspace-border, #e2e8f0)" }}>
          <span style={{ fontSize: 12, opacity: 0.7, flex: 1 }}>
            {printing ? "Printing directly…" : switching ? "Loading template…" : showPicker ? `↑↓ template · Enter prints${isThermal ? "" : " · ←→ zoom"} · Esc closes` : "Enter prints · Esc closes"}
          </span>
          {job.url && job.allowLanguage !== false && (
            <span style={{ display: "inline-flex", gap: 4 }} role="group" aria-label="Print language">
              {PRINT_LANGUAGES.map((l) => (
                <button key={l.value} type="button" aria-pressed={language === l.value}
                  data-print-language={l.value}
                  disabled={printing || switching}
                  onClick={() => switchLanguage(l.value)}
                  className={`karobar-tab products-action ${language === l.value ? "is-active" : "theme-btn-secondary"}`}>
                  {l.value === "ur" ? "اردو" : l.value === "both" ? "Both" : "English"}
                </button>
              ))}
            </span>
          )}
          <button type="button" onClick={requestClose} disabled={printing}
            className="products-action theme-btn-secondary">Cancel</button>
          <button type="button" onClick={handlePrint} disabled={printing || switching} autoFocus
            className="products-action products-action-primary theme-btn-primary">
            {printing ? "Printing…" : "Print"}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
