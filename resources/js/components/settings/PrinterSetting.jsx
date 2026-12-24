// Print & Receipt Layouts (redesigned 2026-12-13, Malik: scrub the
// scattered option sprawl). One clean page, same for A4 and thermal:
//   1. Printer type toggle (Thermal / A4)
//   2. Template gallery (built-ins + customs + Create Custom builder)
//   3. Footer note + auto-open preview
//   4. Business & print identity (licence/NTN/STRN/bank/QR text)
//   5. Calibration tucked in one collapsed section: paper width,
//      content width, left offset, darkness, ruler/test/save.
// Backend settings fields are unchanged; removed controls (margins,
// font scale, scale mode, logo toggle, preset cards) keep their stored
// values and still ride along on save/test-print.
import { useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { printUrlViaIframe } from "@/utils/printHelper.js";
import PrintTemplateGallery from "@/components/settings/PrintTemplateGallery.jsx";
import { BUSINESS_PRINT_FIELDS, getAutoOpenPrintPopup, setAutoOpenPrintPopup } from "@/utils/printTemplates.js";
import { ScaledPagePreviewFrame, SignedPrintPreviewFrame, fetchSignedPrintUrl } from "@/components/SignedPrintPreview.jsx";
import { IconPrinter as PrinterIcon, IconFileText as DocumentTextIcon, IconEye as EyeIcon, IconScale as ScaleIcon, IconId as IdentificationIcon } from "@tabler/icons-react";

// Every common thermal roll + Auto; any other width can be typed.
const PAPER_SIZE_PILLS = [
  { label: "Auto", value: 0 },
  { label: "58mm roll", value: 58 },
  { label: "72mm roll", value: 72 },
  { label: "76mm roll", value: 76 },
  { label: "80mm roll", value: 80 },
  { label: "82.5mm roll", value: 82.5 },
  { label: "110mm roll", value: 110 },
];
const CONTENT_WIDTH_PILLS_THERMAL = [
  { label: "Auto (safe)", value: 0 },
  { label: "48mm", value: 48 },
  { label: "64mm", value: 64 },
  { label: "68mm (safe default)", value: 68 },
  { label: "70mm", value: 70 },
  { label: "72mm (ruler only)", value: 72 },
];
const CONTENT_WIDTH_PILLS_A4 = [
  { label: "Auto", value: 0 },
  { label: "180mm", value: 180 },
  { label: "190mm (safe)", value: 190 },
  { label: "200mm", value: 200 },
];

const clampLeftOffset = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-10, Math.min(10, n));
};

// Per-printer calibration map: device name -> { printableWidthMm,
// leftOffsetMm }. Never edited as raw JSON in the UI; parsed here only
// to list known printers and to round-trip it unchanged on save.
function parseCalibrationMap(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    return {};
  }
}

// Unsaved-form overrides for test print / preview / ruler slip, so what
// prints is what is on screen — not the last saved settings.
function calibrationOverrideParams(form) {
  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  return {
    print_paper_width_mm: String(num(form.print_paper_width_mm, 0)),
    print_paper_size_mm: String(num(form.print_paper_size_mm, 0)),
    print_left_offset_mm: String(clampLeftOffset(form.print_left_offset_mm ?? 0)),
    print_margin_top_mm: String(num(form.print_margin_top_mm, 0)),
    print_margin_bottom_mm: String(num(form.print_margin_bottom_mm, 6)),
    print_margin_left_mm: String(num(form.print_margin_left_mm, 0)),
    print_margin_right_mm: String(num(form.print_margin_right_mm, 0)),
    print_font_scale: String(num(form.print_font_scale, 100)),
    print_contrast_mode: form.print_contrast_mode || "normal",
    print_scale_mode: form.print_scale_mode || "noscale",
    // Server parses this numerically (Number(v) !== 0): "false" would
    // read as true, so always send 1/0.
    print_show_logo: form.print_show_logo !== false ? "1" : "0",
    note: form.note ?? "",
  };
}

function withCalibrationOverrides(path, form, extra = {}) {
  const qs = new URLSearchParams({ ...extra, ...calibrationOverrideParams(form) }).toString();
  return `${path}?${qs}`;
}

export default function PrinterSetting({
  form,
  handleChange,
  disableInputs,
  saving,
  handleSave,
}) {
  const [selectedThermalTemplate, setSelectedThermalTemplate] = useState(form.thermal_template || "standard");
  const [selectedA4Template, setSelectedA4Template] = useState(form.a4_template || "standard");
  // Form loads async from /api/settings — keep the highlighted card in
  // sync with the saved selection, not the initial default.
  useEffect(() => { if (form.thermal_template) setSelectedThermalTemplate(form.thermal_template); }, [form.thermal_template]);
  useEffect(() => { if (form.a4_template) setSelectedA4Template(form.a4_template); }, [form.a4_template]);
  const [showPreviewModal, setShowPreviewModal] = useState(false);
  const [previewingTemplate, setPreviewingTemplate] = useState(null);
  const [previewingType, setPreviewingType] = useState('thermal'); // 'thermal' or 'a4'

  // Selecting a gallery card saves it as the default right away
  // (thermal_template / a4_template), not just into the unsaved form.
  const saveDefaultTemplate = async (field, templateId) => {
    try {
      await axios.post("/api/settings", { [field]: templateId });
      window.dispatchEvent(new CustomEvent("settingsChanged"));
      toast.success("Default print template saved");
    } catch (err) {
      toast.error(err?.response?.data?.message || "Template picked, but saving the default failed — use Save Settings.");
    }
  };
  const handleTemplateSelect = (templateId) => {
    if (!disableInputs) {
      setSelectedThermalTemplate(templateId);
      handleChange({ target: { name: 'thermal_template', value: templateId } });
      saveDefaultTemplate('thermal_template', templateId);
    }
  };

  const handleA4TemplateSelect = (templateId) => {
    if (!disableInputs) {
      setSelectedA4Template(templateId);
      handleChange({ target: { name: 'a4_template', value: templateId } });
      saveDefaultTemplate('a4_template', templateId);
    }
  };

  const [autoOpenPopup, setAutoOpenPopup] = useState(() => getAutoOpenPrintPopup());
  const [savingIdentity, setSavingIdentity] = useState(false);

  // Business/print identity fields (drug_licence_no, ntn_no, strn_no,
  // bank_details, payment_qr_text): Setting.jsx's load enumerates the
  // fields it merges and does not include these yet, so fetch them here
  // once and merge any the form does not already know. Typing goes
  // through handleChange like every other field.
  useEffect(() => {
    let alive = true;
    axios.get("/api/settings").then(({ data }) => {
      if (!alive || !data) return;
      BUSINESS_PRINT_FIELDS.forEach(({ name }) => {
        if (form[name] === undefined && data[name] !== undefined && data[name] !== null) {
          handleChange({ target: { name, value: String(data[name]) } });
        }
      });
    }).catch(() => { /* fields stay blank; Save reports unconfirmed */ });
    return () => { alive = false; };
    // Mount-only: form/handleChange are the page's, identity is ours.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Page-level Save Settings (Setting.jsx) appends an enumerated field
  // list that does not include the identity fields yet, so save them
  // here as a partial update — same pattern as Save Calibration. Only
  // fields the form knows are sent, and the response must confirm each
  // one, so an unknown field never silently looks saved.
  const handleSaveIdentity = async () => {
    if (disableInputs || savingIdentity) return;
    const payload = {};
    BUSINESS_PRINT_FIELDS.forEach(({ name }) => {
      if (form[name] !== undefined) payload[name] = String(form[name] ?? "");
    });
    if (!Object.keys(payload).length) {
      toast.error("Nothing to save yet — fill in a field first.");
      return;
    }
    setSavingIdentity(true);
    try {
      const { data } = await axios.post("/api/settings", payload);
      const unconfirmed = Object.entries(payload)
        .filter(([k, v]) => !data || data[k] === undefined || String(data[k] ?? "") !== v)
        .map(([k]) => k);
      Object.keys(payload).forEach((k) => {
        if (data && data[k] !== undefined) {
          handleChange({ target: { name: k, value: String(data[k] ?? "") } });
        }
      });
      if (unconfirmed.length) {
        toast.error(`Print identity sent, but the server did not confirm: ${unconfirmed.join(", ")}`);
      } else {
        toast.success("Business & print identity saved");
      }
      window.dispatchEvent(new CustomEvent("settingsChanged"));
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to save print identity");
    } finally {
      setSavingIdentity(false);
    }
  };

  const [savingCalibration, setSavingCalibration] = useState(false);

  const setFieldRaw = (name, value) => handleChange({ target: { name, value } });
  // Any calibration edit stamps geometry schema v2 into the form, so the
  // page-level Save Settings persists it too, not just Save Calibration.
  const setField = (name, value) => {
    setFieldRaw(name, value);
    if (name.startsWith("print_") && name !== "print_geometry_version") {
      setFieldRaw("print_geometry_version", 2);
    }
  };


  const isThermal = (form.printer_type || "thermal") !== "a4";
  const activeTemplate = isThermal
    ? (form.thermal_template || "standard")
    : (form.a4_template || "standard");
  // Test print / preview always carry the unsaved form values.
  const previewPath = (type, tpl) => withCalibrationOverrides(`/print/${type}-preview/${tpl}`, form);

  const handleTestPrint = () => {
    fetchSignedPrintUrl(previewPath(isThermal ? "thermal" : "a4", activeTemplate))
      .then((u) => { if (u) printUrlViaIframe(u, { title: "Test print", template: activeTemplate }); })
      .catch(() => toast.error("Could not open the print preview."));
  };

  const handleRulerSlip = async () => {
    const path = withCalibrationOverrides("/print/ruler-slip", form, { template: activeTemplate });
    try {
      // Preferred: signed URL via the preview-url mint. The mint
      // allowlist currently covers *-preview paths only, so until the
      // server adds ruler-slip this throws and we fall back below.
      const u = await fetchSignedPrintUrl(path);
      if (u) { printUrlViaIframe(u, { title: "Ruler slip", allowTemplate: false }); return; }
      throw new Error("mint returned no url");
    } catch (_) {
      printUrlViaIframe(path, { title: "Ruler slip", allowTemplate: false });
    }
  };

  // Save Calibration posts only printer/calibration fields — the
  // settings endpoint is a partial update, so nothing else is touched.
  // This guarantees the new geometry fields persist even though the
  // page-level save handler lives outside this component.
  const handleSaveCalibration = async () => {
    if (disableInputs || savingCalibration) return;
    const num = (v, fallback) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : fallback;
    };
    const payload = {
      printer_type: form.printer_type || "thermal",
      thermal_template: form.thermal_template || "standard",
      a4_template: form.a4_template || "standard",
      print_paper_width_mm: num(form.print_paper_width_mm, 0),
      print_margin_top_mm: num(form.print_margin_top_mm, 0),
      print_margin_bottom_mm: num(form.print_margin_bottom_mm, 6),
      print_margin_left_mm: num(form.print_margin_left_mm, 0),
      print_margin_right_mm: num(form.print_margin_right_mm, 0),
      print_font_scale: num(form.print_font_scale, 100),
      print_scale_mode: form.print_scale_mode || "noscale",
      print_contrast_mode: form.print_contrast_mode || "normal",
      print_show_logo: form.print_show_logo !== false ? 1 : 0,
      print_geometry_version: 2,
    };
    // New fields: only send what the form actually knows. If the page
    // load did not merge them (undefined), omitting preserves the
    // stored server values instead of clobbering them with defaults —
    // above all print_calibration_json, whose other printers' entries
    // must round-trip untouched.
    if (form.print_paper_size_mm !== undefined) {
      payload.print_paper_size_mm = num(form.print_paper_size_mm, 0);
    }
    if (form.print_left_offset_mm !== undefined) {
      payload.print_left_offset_mm = clampLeftOffset(form.print_left_offset_mm);
    }
    const device = String(form.print_printer_device || "").trim();
    if (form.print_printer_device !== undefined) {
      payload.print_printer_device = device;
    }
    if (form.print_calibration_json !== undefined) {
      const map = { ...parseCalibrationMap(form.print_calibration_json) };
      if (device) {
        const entry = { leftOffsetMm: clampLeftOffset(form.print_left_offset_mm ?? 0) };
        // Auto width (0) stores no printableWidthMm, so the printer
        // keeps following the global Auto/safe width.
        if (payload.print_paper_width_mm > 0) entry.printableWidthMm = payload.print_paper_width_mm;
        map[device] = entry;
      }
      payload.print_calibration_json = JSON.stringify(map);
    }

    setSavingCalibration(true);
    try {
      const { data } = await axios.post("/api/settings", payload);
      // Merge the response back into the form and verify every field
      // we sent actually came back with the same value — a field the
      // server does not know yet must not silently look saved.
      const numericKeys = new Set([
        "print_paper_width_mm", "print_paper_size_mm", "print_left_offset_mm",
        "print_margin_top_mm", "print_margin_bottom_mm", "print_margin_left_mm",
        "print_margin_right_mm", "print_font_scale", "print_geometry_version",
      ]);
      const unconfirmed = [];
      Object.entries(payload).forEach(([k, v]) => {
        if (!data || data[k] === undefined) { unconfirmed.push(k); return; }
        if (k === "print_calibration_json") {
          const sent = parseCalibrationMap(v);
          const got = parseCalibrationMap(data[k]);
          const same = Object.keys(sent).every((d) =>
            got[d] &&
            Number(got[d].leftOffsetMm ?? 0) === Number(sent[d].leftOffsetMm ?? 0) &&
            Number(got[d].printableWidthMm ?? 0) === Number(sent[d].printableWidthMm ?? 0));
          if (!same) unconfirmed.push(k);
          setFieldRaw(k, typeof data[k] === "string" ? data[k] : JSON.stringify(got));
          return;
        }
        if (k === "print_show_logo") {
          if (Boolean(Number(data[k])) !== Boolean(v)) unconfirmed.push(k);
          setFieldRaw(k, Boolean(Number(data[k])));
          return;
        }
        if (numericKeys.has(k)) {
          if (Number(data[k]) !== Number(v)) unconfirmed.push(k);
          setFieldRaw(k, Number(data[k]));
          return;
        }
        if (String(data[k] ?? "") !== String(v ?? "")) unconfirmed.push(k);
        setFieldRaw(k, data[k]);
      });
      if (unconfirmed.length) {
        toast.error(`Calibration sent, but the server did not confirm: ${unconfirmed.join(", ")}`);
      } else {
        toast.success("Printer calibration saved");
      }
      window.dispatchEvent(new CustomEvent("settingsChanged"));
    } catch (err) {
      const msg = err?.response?.data?.message || "Failed to save printer calibration";
      toast.error(msg);
    } finally {
      setSavingCalibration(false);
    }
  };

  const widthPills = isThermal ? CONTENT_WIDTH_PILLS_THERMAL : CONTENT_WIDTH_PILLS_A4;
  const currentWidthMm = Number(form.print_paper_width_mm ?? 0);
  const currentPaperSizeMm = Number(form.print_paper_size_mm ?? 0);
  const calibrationMap = parseCalibrationMap(form.print_calibration_json);
  const knownPrinters = Object.keys(calibrationMap);
  const applyKnownPrinter = (device) => {
    const entry = calibrationMap[device] || {};
    setField("print_printer_device", device);
    if (Number(entry.printableWidthMm) > 0) setField("print_paper_width_mm", Number(entry.printableWidthMm));
    if (Number.isFinite(Number(entry.leftOffsetMm))) setField("print_left_offset_mm", clampLeftOffset(entry.leftOffsetMm));
    toast.success(`Loaded saved calibration for "${device}" — test print, then Save Calibration.`);
  };
  const pill = (active) => `px-2.5 py-1 rounded-md text-xs font-medium border transition ${active ? "bg-blue-600 text-white border-blue-600" : "border-slate-300 dark:border-slate-700 hover:border-blue-500/60"}`;

  return (
    <div data-testid="print-layouts-page">
      {/* 1 — Printer type */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon"><PrinterIcon /></div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Printer Type</h2>
              <p className="settings-block-note">Pick the printer, pick a layout — everything else is optional.</p>
            </div>
          </div>
        </div>
        <div className="settings-body">
          <div className="settings-options settings-options-2" role="radiogroup" aria-label="Printer type">
            <label className={`settings-option ${isThermal ? "is-active" : ""}`}>
              <input type="radio" name="printer_type" value="thermal" checked={isThermal}
                onChange={handleChange} disabled={disableInputs} className="sr-only" />
              <span className="settings-option-head">
                <PrinterIcon aria-hidden="true" />
                <span className="settings-option-title">Thermal Printer</span>
              </span>
              <span className="settings-option-tagline">Receipt roll — 58mm to 110mm, or any width you type.</span>
            </label>
            <label className={`settings-option ${!isThermal ? "is-active" : ""}`}>
              <input type="radio" name="printer_type" value="a4" checked={!isThermal}
                onChange={handleChange} disabled={disableInputs} className="sr-only" />
              <span className="settings-option-head">
                <DocumentTextIcon aria-hidden="true" />
                <span className="settings-option-title">A4 Printer</span>
              </span>
              <span className="settings-option-tagline">Full A4 invoice sheets.</span>
            </label>
          </div>
        </div>
      </div>

      {/* 2 — Templates */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon"><DocumentTextIcon /></div>
            <div className="min-w-0">
              <h2 className="settings-block-title">{isThermal ? "Thermal Templates" : "A4 Templates"}</h2>
              <p className="settings-block-note">
                Set a default, or create your own with live preview and drag-and-drop sections.
              </p>
            </div>
          </div>
        </div>
        <div className="settings-body">
          <PrintTemplateGallery
            type={isThermal ? 'thermal' : 'a4'}
            selectedId={isThermal ? selectedThermalTemplate : selectedA4Template}
            onSelect={isThermal ? handleTemplateSelect : handleA4TemplateSelect}
            disableInputs={disableInputs}
            onPreview={(template, type) => {
              setPreviewingTemplate(template);
              setPreviewingType(type);
              setShowPreviewModal(true);
            }}
          />
        </div>
      </div>

      {/* 3 — Footer note + behaviour */}
      <div className="settings-block">
        <div className="settings-body" style={{ display: "grid", gap: 14 }}>
          <div className="settings-field">
            <label className="settings-label" htmlFor="setting-invoice-note">Invoice footer note</label>
            <textarea id="setting-invoice-note" name="note" value={form.note}
              onChange={handleChange} disabled={disableInputs} rows={2}
              placeholder="Printed at the bottom of every invoice…"
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  if (!disableInputs) handleSave();
                }
              }} />
          </div>
          <label className="flex items-center gap-2.5 cursor-pointer text-sm">
            <input type="checkbox" className="w-4 h-4 rounded accent-blue-600"
              checked={autoOpenPopup}
              onChange={(e) => { setAutoOpenPopup(e.target.checked); setAutoOpenPrintPopup(e.target.checked); }} />
            <span>
              Auto-open print preview after a POS sale
              <span className="settings-hint" style={{ display: "block" }}>
                Nothing prints until Enter/Print in preview — then it prints directly to this printer, no system dialog.
              </span>
            </span>
          </label>
        </div>
      </div>

      {/* 4 — Business & print identity */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon"><IdentificationIcon /></div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Business &amp; Print Identity</h2>
              <p className="settings-block-note">
                Printed only by templates that turn these on (licence line, bank details, payment QR).
              </p>
            </div>
          </div>
        </div>
        <div className="settings-body" style={{ display: "grid", gap: 14 }}>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            {BUSINESS_PRINT_FIELDS.filter((f) => !f.multiline && f.name !== "payment_qr_text").map((f) => (
              <label key={f.name} className="settings-field">
                <span className="settings-label">{f.label}</span>
                <input type="text" name={f.name} disabled={disableInputs}
                  value={form[f.name] ?? ""} onChange={handleChange}
                  placeholder={f.placeholder} />
                <span className="settings-hint">{f.hint}</span>
              </label>
            ))}
          </div>
          {BUSINESS_PRINT_FIELDS.filter((f) => f.multiline || f.name === "payment_qr_text").map((f) => (
            <label key={f.name} className="settings-field">
              <span className="settings-label">{f.label}</span>
              {f.multiline ? (
                <textarea name={f.name} disabled={disableInputs} rows={2}
                  value={form[f.name] ?? ""} onChange={handleChange}
                  placeholder={f.placeholder} />
              ) : (
                <input type="text" name={f.name} disabled={disableInputs}
                  value={form[f.name] ?? ""} onChange={handleChange}
                  placeholder={f.placeholder} />
              )}
              <span className="settings-hint">{f.hint}</span>
            </label>
          ))}
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={handleSaveIdentity}
              disabled={disableInputs || savingIdentity}
              className="products-action products-action-primary theme-btn-primary">
              {savingIdentity ? "Saving…" : "Save Print Identity"}
            </button>
          </div>
        </div>
      </div>

      {/* 5 — Calibration, tucked away */}
      <div className="settings-block">
        <details>
          <summary className="settings-block-heading" style={{ cursor: "pointer", listStyle: "none" }}>
            <div className="flex items-center gap-3 min-w-0">
              <div className="settings-block-icon"><ScaleIcon /></div>
              <div className="min-w-0">
                <h2 className="settings-block-title">Printer Calibration</h2>
                <p className="settings-block-note">
                  Only if prints clip, shift, or look faint. Auto is safe for most printers.
                </p>
              </div>
            </div>
          </summary>
          <div className="settings-body" style={{ display: "grid", gap: 16 }}>
            {isThermal && (
              <div>
                <div className="text-xs font-semibold uppercase tracking-wide opacity-70 mb-2">
                  Physical Paper Size (roll in the printer)
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PAPER_SIZE_PILLS.map((p) => (
                    <button key={p.value} type="button" disabled={disableInputs}
                      onClick={() => setField("print_paper_size_mm", p.value)}
                      className={pill(currentPaperSizeMm === p.value)}>{p.label}</button>
                  ))}
                </div>
              </div>
            )}
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide opacity-70 mb-2">
                Content Width — printable area inside the {isThermal ? "roll" : "A4 page"}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {widthPills.map((p) => (
                  <button key={p.value} type="button" disabled={disableInputs}
                    onClick={() => setField("print_paper_width_mm", p.value)}
                    className={pill(currentWidthMm === p.value)}>{p.label}</button>
                ))}
              </div>
              {isThermal && currentWidthMm >= 72 && (
                <p className="settings-hint">No slack at this width — keep it only if a ruler slip inks cleanly.</p>
              )}
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <label className="settings-field">
                <span className="settings-label">Paper width (mm)</span>
                <input type="number" min={0} max={130} step={0.5} disabled={disableInputs}
                  value={form.print_paper_size_mm ?? 0}
                  onChange={(e) => setField("print_paper_size_mm", Number(e.target.value) || 0)} />
                <span className="settings-hint">0 = Auto. Type any roll width.</span>
              </label>
              <label className="settings-field">
                <span className="settings-label">Content width (mm)</span>
                <input type="number" min={0} max={300} step={0.5} disabled={disableInputs}
                  value={form.print_paper_width_mm ?? 0}
                  onChange={(e) => setField("print_paper_width_mm", Number(e.target.value) || 0)} />
                <span className="settings-hint">0 = Auto safe.</span>
              </label>
              <label className="settings-field">
                <span className="settings-label">Left offset (mm)</span>
                <input type="number" min={-10} max={10} step={0.5} disabled={disableInputs}
                  value={form.print_left_offset_mm ?? 0}
                  onChange={(e) => setField("print_left_offset_mm", e.target.value)}
                  onBlur={(e) => setField("print_left_offset_mm", clampLeftOffset(e.target.value))} />
                <span className="settings-hint">Measure with the ruler slip.</span>
              </label>
              <label className="settings-field">
                <span className="settings-label">Darkness</span>
                <select disabled={disableInputs} value={form.print_contrast_mode || "normal"}
                  onChange={(e) => setField("print_contrast_mode", e.target.value)}>
                  <option value="normal">Normal</option>
                  <option value="high_contrast">High contrast (pure black)</option>
                  <option value="extra_bold">Extra dark &amp; bold</option>
                </select>
              </label>
            </div>
            <div>
              <label className="settings-field" style={{ maxWidth: 360 }}>
                <span className="settings-label" htmlFor="setting-print-printer-device">Preferred printer (optional)</span>
                <input id="setting-print-printer-device" type="text" disabled={disableInputs}
                  value={form.print_printer_device ?? ""}
                  onChange={(e) => setField("print_printer_device", e.target.value)}
                  placeholder="e.g. POS-80" />
              </label>
              {knownPrinters.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <span className="text-xs opacity-70">Saved printers:</span>
                  {knownPrinters.map((device) => (
                    <button key={device} type="button" disabled={disableInputs}
                      onClick={() => applyKnownPrinter(device)}
                      className={pill(String(form.print_printer_device || "").trim() === device)}>
                      {device}{Number(calibrationMap[device]?.printableWidthMm) > 0
                        ? ` · ${calibrationMap[device].printableWidthMm}mm` : ""}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={handleRulerSlip} disabled={disableInputs}
                className="products-action theme-btn-secondary">
                <ScaleIcon className="w-4 h-4" /> Ruler Slip
              </button>
              <button type="button" onClick={handleTestPrint} disabled={disableInputs}
                className="products-action theme-btn-secondary">
                <PrinterIcon className="w-4 h-4" /> Test Print
              </button>
              <button type="button" onClick={handleSaveCalibration}
                disabled={disableInputs || savingCalibration}
                className="products-action products-action-primary theme-btn-primary">
                {savingCalibration ? "Saving…" : "Save Calibration"}
              </button>
            </div>
          </div>
        </details>
      </div>

      {/* Template preview modal */}
      {showPreviewModal && previewingTemplate && (
        <div className="settings-modal" role="dialog" aria-modal="true"
          aria-labelledby="template-preview-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) { setShowPreviewModal(false); setPreviewingTemplate(null); }
          }}>
          <div className="settings-modal-card settings-modal-card-lg">
            <div className="settings-modal-heading">
              <div className="settings-block-icon"><EyeIcon /></div>
              <div className="min-w-0">
                <h3 id="template-preview-title" className="settings-block-title">
                  {previewingTemplate.name} Template Preview
                </h3>
                <p className="settings-block-note">{previewingTemplate.description}</p>
              </div>
              <button type="button" className="products-action" style={{ marginLeft: "auto" }}
                aria-label="Close preview"
                onClick={() => { setShowPreviewModal(false); setPreviewingTemplate(null); }}>✕</button>
            </div>
            <div className="settings-modal-body-flush">
              <div className="settings-template-frame"
                style={{ maxWidth: previewingType === 'a4' ? '560px' : '400px', margin: '0 auto' }}>
                {previewingType === 'a4' ? (
                  <ScaledPagePreviewFrame
                    path={previewPath(previewingType, previewingTemplate.id)}
                    maxHeight={640}
                    title={`${previewingTemplate.name} Template Preview`} />
                ) : (
                  <SignedPrintPreviewFrame
                    path={previewPath(previewingType, previewingTemplate.id)}
                    sandbox="allow-same-origin allow-scripts" className="border-0"
                    style={{ minHeight: '400px', width: '100%' }}
                    title={`${previewingTemplate.name} Template Preview`} />
                )}
              </div>
            </div>
            <div className="settings-modal-footer">
              <button type="button" className="products-action theme-btn-secondary"
                onClick={async () => {
                  const u = await fetchSignedPrintUrl(previewPath(previewingType, previewingTemplate.id)).catch(() => null);
                  if (u) printUrlViaIframe(u, { title: `${previewingTemplate.name} template`, template: previewingTemplate.id });
                }}>
                Open print preview
              </button>
              <div className="flex flex-wrap gap-2">
                <button type="button" className="products-action theme-btn-tertiary"
                  onClick={() => { setShowPreviewModal(false); setPreviewingTemplate(null); }}>Close</button>
                <button type="button" disabled={disableInputs}
                  className="products-action products-action-primary theme-btn-primary"
                  onClick={() => {
                    if (previewingType === 'a4') handleA4TemplateSelect(previewingTemplate.id);
                    else handleTemplateSelect(previewingTemplate.id);
                    setShowPreviewModal(false); setPreviewingTemplate(null);
                  }}>
                  {(previewingType === 'a4' ? form.a4_template : form.thermal_template) === previewingTemplate.id
                    ? "Already selected" : `Select ${previewingTemplate.name}`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
