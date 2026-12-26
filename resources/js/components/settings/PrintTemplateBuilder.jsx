import useDirtyFormGuard from "@/hooks/useDirtyFormGuard.js";
import DraftRecoveryBanner from "@/components/DraftRecoveryBanner.jsx";
// Custom template BUILDER (2026-12-13, Malik): left = grouped options,
// centre = LIVE preview (the exact server HTML that prints, re-rendered
// on every change via unsaved template_def), right = drag-and-drop
// receipt sections + custom text/divider/spacer blocks. Printer
// dimensions: every thermal preset + fully typed width/height/content/
// offset. The old editor preview was fake grey bars (MiniPreview) that
// never reflected options — that is why "live preview not working".
import { useEffect, useMemo, useRef, useState } from "react";
import { fetchSignedPrintUrl } from "@/components/SignedPrintPreview.jsx";
import { fitPageScale } from "@/utils/printPreviewScale.js";
import {
  A4_BUILTIN_TEMPLATES, CORE_SECTIONS, LAYOUT_ELEMENTS, LAYOUT_GROUPS,
  LEGACY_TEMPLATES, PAPER_PRESETS,
  TEMPLATE_OPTION_SELECTS, THEME_COLORS, THERMAL_BUILTIN_TEMPLATES,
  defaultLayout, defaultOptionsForBase, layoutFromOptions, moveSection,
  sanitizeTemplateOptions, templateKindForBase,
} from "@/utils/printTemplates.js";

// [title, toggles, selects] — text/number extras render per group below.
const GROUPS = [
  ["Header", [
    ["showLogo", "Logo"], ["showStoreName", "Store name"],
    ["showStoreAddress", "Store address"], ["showStorePhone", "Store phone"],
    ["showStoreInfo", "Store info (master)"],
  ], ["headerStyle"]],
  ["Document", [["showPaymentStatus", "Payment status (Paid / Due)"]], ["copyLabel"]],
  ["Customer & details", [["showCustomer", "Customer"]], ["detailLevel"]],
  ["Items", [
    ["showCode", "Item code"], ["showBatch", "Batch"],
    ["showExpiry", "Expiry"], ["showDosage", "Dosage"],
  ], []],
  ["Totals", [
    ["showDiscount", "Discount"], ["showTax", "Tax"], ["showDue", "Balance / due"],
  ], []],
  ["Totals extras", [
    ["showAmountInWords", "Amount in words"], ["showYouSaved", "You saved"],
    ["showPreviousBalance", "Previous balance"],
  ], []],
  ["Business", [
    ["showLicence", "Drug licence / NTN / STRN"], ["showBankDetails", "Bank details"],
    ["showSignature", "Signature line"], ["showPaymentQr", "Payment QR"],
  ], []],
  ["Footer", [
    ["showStaff", "Cashier / staff"], ["showThankYou", "Thank-you line"],
  ], []],
  ["Style", [], ["fontSize", "density", "alignment", "dividerStyle", "sectionSpacing"]],
];
// Free-text option fields, by group: [key, label, maxLength, placeholder]
const GROUP_TEXTS = {
  Document: [
    ["documentTitle", "Document title", 60, "Sale Invoice"],
  ],
  Business: [
    ["urduHeaderLine", "Urdu header line", 120, "Optional Urdu line under the shop name"],
  ],
  Footer: [
    ["footerNote", "Footer note", 200, "Thank you for shopping with us"],
    ["thankYouText", "Thank-you text", 200, "Thank you!"],
    ["returnPolicy", "Return policy", 300, "e.g. No return on refrigerated items"],
  ],
};
const selectFor = (key) => TEMPLATE_OPTION_SELECTS.find(([k]) => k === key);
const sectionLabel = (sec) =>
  sec.type === "section"
    ? (CORE_SECTIONS.find(([id]) => id === sec.id)?.[1] || sec.id)
    : sec.type === "text" ? "Text block" : sec.type === "divider" ? "Divider" : "Spacer";

export default function PrintTemplateBuilder({ editor, setEditor, onSave, onClose, saving, type = "thermal" }) {
  const initial = useRef(JSON.stringify(editor));
  const [previewUrl, setPreviewUrl] = useState(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [dragId, setDragId] = useState(null);
  // Old customs may predate newer option keys — fill base defaults
  // underneath the raw options (raw text stays untrimmed while typing;
  // sanitize runs on preview/save).
  const opts = { ...defaultOptionsForBase(editor.base), ...editor.options };
  const dims = opts.dimensions || {};
  const dirty = JSON.stringify(editor) !== initial.current;
  const guard = useDirtyFormGuard({
    id: "print-template-builder",
    label: "Print Template Builder",
    dirty,
    getSnapshot: () => editor,
    restore: (snap) => { if (snap) setEditor(snap); },
  });

  const setOpt = (key, value) => {
    const options = { ...opts, [key]: value };
    // Re-enabling a legacy extra while on Simple means it is no
    // longer simple — flip to Custom so the renderer shows it.
    if (key !== "layout" && opts.layout?.preset === "simple") {
      options.layout = { ...opts.layout, preset: "custom" };
    }
    setEditor({ ...editor, options });
  };
  // Layout designer: effective elements (legacy-mapped until a layout
  // is saved). Any element change saves a layout and flips to Custom.
  const layout = layoutFromOptions(opts, editor.base);
  const applyPreset = (preset) => {
    if (preset === "custom") { setOpt("layout", { ...layout, preset: "custom" }); return; }
    const options = { ...opts, layout: defaultLayout(preset) };
    if (preset === "simple") {
      // Simple = products + total only: legacy extras off too (the
      // renderer also suppresses doc extras under the simple preset).
      Object.assign(options, {
        showAmountInWords: false, showYouSaved: false,
        showPaymentStatus: false, showBankDetails: false,
        showSignature: false, showPreviousBalance: false,
      });
    }
    setEditor({ ...editor, options });
  };
  const setElement = (id, patch) => setOpt("layout", {
    preset: "custom",
    elements: { ...layout.elements, [id]: { ...layout.elements[id], ...patch } },
  });
  const groupElementIds = (group) => LAYOUT_ELEMENTS
    .filter(([, , g]) => g === group)
    .map(([id]) => id)
    .sort((a, b) => (layout.elements[a].order - layout.elements[b].order)
      || (LAYOUT_ELEMENTS.findIndex(([id]) => id === a)
        - LAYOUT_ELEMENTS.findIndex(([id]) => id === b)));
  const moveElement = (group, id, dir) => {
    const ids = groupElementIds(group);
    const i = ids.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    const elements = { ...layout.elements };
    ids.forEach((eid, order) => { elements[eid] = { ...elements[eid], order }; });
    setOpt("layout", { preset: "custom", elements });
  };
  const setDims = (patch) => setOpt("dimensions", { ...dims, ...patch });
  const setSections = (sections) => setOpt("sections", sections);

  const close = () => {
    if (dirty && !window.confirm("Discard unsaved template changes?")) return;
    onClose();
  };
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // Live preview: debounce, mint signed URL for the UNSAVED def, swap
  // iframe src. Same renderInvoiceHtml as print — preview = print.
  const previewPath = useMemo(() => {
    const def = {
      ...(editor.id ? { id: editor.id } : {}),
      name: editor.name.trim() || "Preview Template",
      base: editor.base,
      options: sanitizeTemplateOptions(editor.base, opts),
    };
    const kind = templateKindForBase(editor.base) === "a4"
      || dims.paperPreset === "a4" || Number(dims.paperWidthMm) >= 200 ? "a4" : type;
    return `/print/${kind}-preview/${editor.base}?template_def=${encodeURIComponent(JSON.stringify(def))}`;
  }, [editor, opts, dims.paperPreset, dims.paperWidthMm, type]);

  useEffect(() => {
    let alive = true;
    setPreviewBusy(true);
    const t = setTimeout(() => {
      fetchSignedPrintUrl(previewPath)
        .then((u) => { if (alive && u) { setPreviewUrl(u); setPreviewError(""); } })
        .catch(() => { if (alive) setPreviewError("Preview could not load — check the options and try again."); })
        .finally(() => { if (alive) setPreviewBusy(false); });
    }, 300);
    return () => { alive = false; clearTimeout(t); };
  }, [previewPath]);

  const kindIsA4 = type === "a4" || templateKindForBase(editor.base) === "a4";
  const paperMm = Number(dims.paperWidthMm) > 0 ? Number(dims.paperWidthMm)
    : dims.paperPreset === "a4" || kindIsA4 ? 210 : 80;
  const contentMm = Number(dims.contentWidthMm) > 0 ? Number(dims.contentWidthMm)
    : paperMm === 210 ? 190 : Math.max(32, paperMm - 12);
  const pxPerMm = 96 / 25.4;
  // A4 (or any fixed-height page): show the FULL page fit to the
  // preview pane. Thermal roll: true width, capped at 380px.
  const isA4Page = paperMm >= 200;
  const pageHeightMm = Number(dims.paperHeightMm) > 0 ? Number(dims.paperHeightMm)
    : isA4Page ? 297 : null;
  const previewBoxRef = useRef(null);
  const [previewBox, setPreviewBox] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = previewBoxRef.current;
    if (!el || typeof ResizeObserver === "undefined") return undefined;
    const ro = new ResizeObserver(() => setPreviewBox({ w: el.clientWidth || 0, h: el.clientHeight || 0 }));
    ro.observe(el);
    setPreviewBox({ w: el.clientWidth || 0, h: el.clientHeight || 0 });
    return () => ro.disconnect();
  }, []);
  const pageWidthPx = paperMm * pxPerMm;
  const pageHeightPx = pageHeightMm ? pageHeightMm * pxPerMm : 640;
  const scale = pageHeightMm
    ? fitPageScale(Math.max(0, previewBox.w - 32), Math.max(0, previewBox.h - 90), pageWidthPx, pageHeightPx)
    : Math.min(1, 380 / pageWidthPx);
  const missingCore = CORE_SECTIONS.filter(([id]) => !opts.sections.some((s) => s.id === id));

  const addBlock = (blockType) => {
    const id = `block-${Date.now().toString(36)}`;
    const block = blockType === "text"
      ? { id, type: "text", text: "Your text here", align: "center" }
      : { id, type: blockType };
    setSections([...opts.sections, block]);
  };
  const numField = (label, key, step = "0.5", hint) => (
    <label className="settings-field" key={key}>
      <span className="settings-label">{label}</span>
      <input type="number" step={step} value={dims[key] ?? 0}
        onChange={(e) => setDims({ [key]: e.target.value === "" ? 0 : Number(e.target.value) })} />
      {hint && <span className="settings-hint">{hint}</span>}
    </label>
  );

  return (
    <div className="settings-modal" role="dialog" aria-modal="true" aria-label="Custom print template builder"
      onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="settings-modal-card template-builder-card">
        <div className="settings-modal-heading">
          <div className="min-w-0">
            <h3 className="settings-block-title">{editor.id ? "Edit" : "Create"} Custom Template</h3>
            <p className="settings-block-note">
              Change anything — the preview updates live and prints exactly like this.
              {dirty ? " Unsaved changes." : ""}
            </p>
          </div>
          <button type="button" onClick={close} className="products-action"
            style={{ marginLeft: "auto" }} aria-label="Close template builder">✕</button>
        </div>

        <div className="template-builder-grid">
          {/* LEFT: options */}
          <div className="template-builder-pane">
            <label className="settings-field">
              <span className="settings-label">Template name</span>
              <input value={editor.name} autoFocus maxLength={60} placeholder="e.g. City Pharmacy Compact"
                onChange={(e) => setEditor({ ...editor, name: e.target.value })} />
            </label>
            <label className="settings-field">
              <span className="settings-label">Base layout</span>
              <select value={editor.base}
                onChange={(e) => setEditor({ ...editor, base: e.target.value, options: sanitizeTemplateOptions(e.target.value, opts) })}>
                <optgroup label="Thermal">
                  {THERMAL_BUILTIN_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </optgroup>
                <optgroup label="A4">
                  {A4_BUILTIN_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </optgroup>
                <optgroup label="Legacy">
                  {LEGACY_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </optgroup>
              </select>
            </label>

            <fieldset className="template-builder-group">
              <legend>Layout designer</legend>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }} role="group" aria-label="Layout preset">
                {[["full", "Full"], ["simple", "Simple — products + total only"], ["custom", "Custom"]].map(([preset, label]) => (
                  <button key={preset} type="button" data-testid={`layout-preset-${preset}`}
                    aria-pressed={opts.layout?.preset === preset}
                    className={`products-action ${opts.layout?.preset === preset ? "products-action-primary theme-btn-primary" : "theme-btn-secondary"}`}
                    onClick={() => applyPreset(preset)}>{label}</button>
                ))}
              </div>
              <p className="settings-hint">
                {opts.layout
                  ? "This layout governs what prints. Change any element below — it becomes Custom. The FBR invoice block always prints when FBR has issued a number."
                  : "No layout saved yet — the toggles below govern, exactly as before. Pick a preset or change any element to take full control."}
              </p>
              <label className="settings-field">
                <span className="settings-label">Printer this layout is for</span>
                <input value={opts.printerDevice || ""} maxLength={120}
                  placeholder="e.g. POS-80 counter printer"
                  onChange={(e) => setOpt("printerDevice", e.target.value)} />
                <span className="settings-hint">Saved with this template, so each printer can keep its own layout template. Printer calibration still owns the actual device.</span>
              </label>
              {LAYOUT_GROUPS.map((group) => (
                <fieldset key={group} className="template-builder-group">
                  <legend>{group}</legend>
                  <div style={{ display: "grid", gap: 6 }}>
                    {groupElementIds(group).map((id, i, ids) => {
                      const label = LAYOUT_ELEMENTS.find(([eid]) => eid === id)[1];
                      const el = layout.elements[id];
                      const num = (field, min, max, title) => (
                        <input type="number" min={min} max={max} step={1} value={el[field]}
                          aria-label={`${label} ${title}`} title={title}
                          style={{ width: 52 }}
                          onChange={(e) => setElement(id, {
                            [field]: Math.min(max, Math.max(min, Math.round(Number(e.target.value) || min))),
                          })} />
                      );
                      return (
                        <div key={id} data-testid={`layout-element-${id}`}
                          style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                          <label className="flex items-center gap-2 cursor-pointer text-sm" style={{ flex: "1 1 130px", minWidth: 0 }}>
                            <input type="checkbox" className="w-4 h-4 rounded accent-blue-600"
                              checked={Boolean(el.show)} aria-label={`Show ${label}`}
                              onChange={(e) => setElement(id, { show: e.target.checked })} />
                            <span>{label}</span>
                          </label>
                          <span style={{ display: "flex", gap: 2 }}>
                            <button type="button" aria-label={`Move ${label} up`} disabled={i === 0}
                              onClick={() => moveElement(group, id, -1)}>↑</button>
                            <button type="button" aria-label={`Move ${label} down`} disabled={i === ids.length - 1}
                              onClick={() => moveElement(group, id, 1)}>↓</button>
                          </span>
                          <label className="text-xs">W% {num("width", 5, 100, "width %")}</label>
                          <select value={el.align} aria-label={`${label} alignment`} title="Alignment"
                            onChange={(e) => setElement(id, { align: e.target.value })}>
                            <option value="left">Left</option>
                            <option value="center">Center</option>
                            <option value="right">Right</option>
                          </select>
                          <label className="text-xs">Font% {num("fontScale", 70, 160, "font size %")}</label>
                          <label className="flex items-center gap-1 cursor-pointer text-xs">
                            <input type="checkbox" checked={Boolean(el.bold)}
                              aria-label={`${label} bold`}
                              onChange={(e) => setElement(id, { bold: e.target.checked })} />
                            Bold
                          </label>
                        </div>
                      );
                    })}
                  </div>
                </fieldset>
              ))}
            </fieldset>

            {GROUPS.map(([title, toggles, selects]) => (
              <fieldset key={title} className="template-builder-group">
                <legend>{title}</legend>
                {selects.map((key) => {
                  const [, label, values] = selectFor(key);
                  return (
                    <label key={key} className="settings-field">
                      <span className="settings-label">{label}</span>
                      <select value={opts[key]} onChange={(e) => setOpt(key, e.target.value)}>
                        {values.map(([v, friendly]) => <option key={v} value={v}>{friendly}</option>)}
                      </select>
                    </label>
                  );
                })}
                {toggles.map(([key, label]) => (
                  <label key={key} className="flex items-center gap-2.5 cursor-pointer text-sm">
                    <input type="checkbox" className="w-4 h-4 rounded accent-blue-600"
                      checked={Boolean(opts[key])}
                      onChange={(e) => setOpt(key, e.target.checked)} />
                    <span>{label}</span>
                  </label>
                ))}
                {(GROUP_TEXTS[title] || []).map(([key, label, maxLength, placeholder]) => (
                  <label key={key} className="settings-field">
                    <span className="settings-label">{label}</span>
                    <input value={opts[key] || ""} maxLength={maxLength}
                      placeholder={placeholder}
                      dir={key === "urduHeaderLine" ? "auto" : undefined}
                      onChange={(e) => setOpt(key, e.target.value)} />
                  </label>
                ))}
                {title === "Business" && (
                  <p className="settings-hint">
                    Licence, NTN/STRN, bank details and the payment QR text come from
                    Settings → Printer → Business &amp; print identity.
                  </p>
                )}
                {title === "Style" && (
                  <>
                    <div className="settings-field">
                      <span className="settings-label">Theme colour</span>
                      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Theme colour">
                        {THEME_COLORS.map((c) => (
                          <button key={c.id} type="button" role="radio"
                            aria-checked={opts.themeColor === c.id}
                            title={c.label} aria-label={`Theme colour ${c.label}`}
                            onClick={() => setOpt("themeColor", c.id)}
                            style={{
                              width: 30, height: 30, borderRadius: 999, background: c.hex,
                              border: opts.themeColor === c.id
                                ? "3px solid var(--workspace-accent, #2563eb)"
                                : "2px solid rgba(100,116,139,.45)",
                              cursor: "pointer",
                            }} />
                        ))}
                      </div>
                      <span className="settings-hint">
                        {THEME_COLORS.find((c) => c.id === opts.themeColor)?.label || "Black"} —
                        colour prints on A4 / colour printers; thermal receipts always print black.
                      </span>
                    </div>
                    <label className="settings-field">
                      <span className="settings-label">Feed lines after print</span>
                      <input type="number" min={0} max={10} step={1}
                        value={opts.feedLines ?? 0}
                        onChange={(e) => setOpt("feedLines",
                          Math.min(10, Math.max(0, Math.round(Number(e.target.value) || 0))))} />
                      <span className="settings-hint">Blank lines fed so the receipt clears the tear bar (0–10).</span>
                    </label>
                  </>
                )}
              </fieldset>
            ))}

            <fieldset className="template-builder-group">
              <legend>Printer dimensions</legend>
              <label className="settings-field">
                <span className="settings-label">Printer / paper type</span>
                <select value={dims.paperPreset || "auto"}
                  onChange={(e) => {
                    const [value, , width] = PAPER_PRESETS.find(([v]) => v === e.target.value);
                    setDims({ paperPreset: value, paperWidthMm: width || dims.paperWidthMm || 0 });
                  }}>
                  {PAPER_PRESETS.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
                </select>
              </label>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                {numField("Paper width (mm)", "paperWidthMm", "0.5", "0 = auto")}
                {numField("Paper height (mm)", "paperHeightMm", "1", "0 = roll / auto")}
                {numField("Content width (mm)", "contentWidthMm", "0.5", "0 = auto safe")}
                {numField("Left offset (mm)", "leftOffsetMm", "0.5")}
              </div>
              <p className="settings-hint">
                {paperMm}mm paper · {contentMm}mm content
                {Number(dims.paperHeightMm) > 0 ? ` · ${dims.paperHeightMm}mm fixed height` : " · roll height"}
              </p>
            </fieldset>
          </div>

          {/* CENTRE: live preview at true width */}
          <div className="template-builder-preview" ref={previewBoxRef}>
            <div className="template-builder-ruler" aria-hidden="true"
              style={{ width: paperMm * pxPerMm * scale }}>
              {Array.from({ length: Math.floor(paperMm / 10) + 1 }, (_, i) => (
                <span key={i} style={{ left: i * 10 * pxPerMm * scale }}>{i * 10}</span>
              ))}
            </div>
            <div style={{
              width: pageWidthPx * scale, height: pageHeightPx * scale,
              overflow: "hidden", margin: "0 auto", background: "#fff",
              boxShadow: "0 8px 28px rgba(15,23,42,.18)",
            }}>
              {previewUrl ? (
                <iframe key={previewUrl} src={previewUrl} title="Live template preview"
                  data-testid="template-live-preview"
                  style={{
                    width: pageWidthPx, height: pageHeightPx, border: 0,
                    transform: `scale(${scale})`, transformOrigin: "top left",
                  }} />
              ) : (
                <p className="settings-hint" style={{ padding: 16 }}>Loading live preview…</p>
              )}
            </div>
            <p className="settings-hint" style={{ textAlign: "center" }}>
              {previewBusy ? "Updating preview…" : previewError || `Live preview · ${paperMm}mm${pageHeightMm ? ` × ${pageHeightMm}mm full page` : " paper"} · ${contentMm}mm content`}
            </p>
          </div>

          {/* RIGHT: drag-and-drop sections */}
          <div className="template-builder-pane">
            <h4 className="settings-label">Receipt sections — drag to reorder</h4>
            <div style={{ display: "grid", gap: 8 }}>
              {opts.sections.map((sec, i) => (
                <div key={sec.id} draggable
                  data-testid={`builder-section-${sec.id}`}
                  onDragStart={() => setDragId(sec.id)}
                  onDragEnd={() => setDragId(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => { e.preventDefault(); if (dragId) setSections(moveSection(opts.sections, dragId, sec.id)); setDragId(null); }}
                  className={`template-builder-section ${dragId === sec.id ? "is-dragging" : ""}`}>
                  <span aria-hidden="true" title="Drag to reorder" style={{ cursor: "grab" }}>⠿</span>
                  <span style={{ flex: 1, minWidth: 0 }}>
                    <strong style={{ display: "block", fontSize: 13 }}>{sectionLabel(sec)}</strong>
                    {sec.type === "text" && (
                      <span style={{ display: "grid", gap: 6, marginTop: 6 }}>
                        <input value={sec.text} maxLength={300} aria-label="Text block content"
                          onChange={(e) => setSections(opts.sections.map((s) => s.id === sec.id ? { ...s, text: e.target.value } : s))} />
                        <select value={sec.align || "center"} aria-label="Text block alignment"
                          onChange={(e) => setSections(opts.sections.map((s) => s.id === sec.id ? { ...s, align: e.target.value } : s))}>
                          <option value="left">Left</option><option value="center">Center</option><option value="right">Right</option>
                        </select>
                      </span>
                    )}
                  </span>
                  <span style={{ display: "grid", gap: 2 }}>
                    <button type="button" aria-label={`Move ${sectionLabel(sec)} up`} disabled={i === 0}
                      onClick={() => setSections(moveSection(opts.sections, sec.id, opts.sections[i - 1].id))}>↑</button>
                    <button type="button" aria-label={`Move ${sectionLabel(sec)} down`}
                      disabled={i === opts.sections.length - 1}
                      onClick={() => setSections(moveSection(opts.sections, sec.id, opts.sections[i + 1].id))}>↓</button>
                  </span>
                  {sec.id !== "items" && (
                    <button type="button" aria-label={`Remove ${sectionLabel(sec)}`}
                      onClick={() => setSections(opts.sections.filter((s) => s.id !== sec.id))}>✕</button>
                  )}
                </div>
              ))}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
              <button type="button" className="products-action theme-btn-secondary" onClick={() => addBlock("text")}>+ Text</button>
              <button type="button" className="products-action theme-btn-secondary" onClick={() => addBlock("divider")}>+ Divider</button>
              <button type="button" className="products-action theme-btn-secondary" onClick={() => addBlock("spacer")}>+ Spacer</button>
              {missingCore.map(([id, label]) => (
                <button key={id} type="button" className="products-action theme-btn-secondary"
                  onClick={() => setSections([...opts.sections, { id, type: "section" }])}>
                  + {label}
                </button>
              ))}
            </div>
            <p className="settings-hint">Items section always stays. Everything else can move or be removed.</p>
          </div>
        </div>

        <div className="settings-modal-footer">
          <span className="settings-hint">{dirty ? "Unsaved changes" : "Saved"}</span>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="products-action theme-btn-tertiary" onClick={close}>Cancel</button>
            <button type="button" disabled={saving} onClick={onSave}
              className="products-action products-action-primary theme-btn-primary">
              {saving ? "Saving…" : editor.id ? "Save template" : "Create template"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
