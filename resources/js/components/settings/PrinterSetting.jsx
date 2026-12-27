// Print & Receipt Layouts (redesigned 2026-12-13, Malik: scrub the
// scattered option sprawl). One clean page, same for A4 and thermal:
//   1. Printer type toggle (Thermal / A4)
//   2. Template gallery (built-ins + customs + Create Custom builder)
//   3. Footer note + auto-open preview
//   4. Business & print identity (licence/NTN/STRN/bank/QR text)
//   5. Option A step-by-step paper size & scale: printer found
//      automatically (+ one-tap "Fix my cut-off print"), paper roll,
//      sliders (print width / move / right gap / print size) with a
//      live preview, ruler and safe-area lines. A4 keeps width pills.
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
import {
  detectPrinterPaper, pickDetectedPrinter, oneTapFix, resetAuto,
  effectiveGeometrySummary, calibrationEntryFromForm,
  formFieldsFromCalibrationEntry, clampMoveMm,
} from "@/utils/printerCalibration.js";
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
const CONTENT_WIDTH_PILLS_A4 = [
  { label: "Auto", value: 0 },
  { label: "180mm", value: 180 },
  { label: "190mm (safe)", value: 190 },
  { label: "200mm", value: 200 },
];

const clampLeftOffset = clampMoveMm;

const stepBadgeStyle = {
  display: "grid", placeItems: "center", width: 26, height: 26, flexShrink: 0,
  borderRadius: "50%", background: "#0e7490", color: "#fff",
  fontSize: 13, fontWeight: 700,
};

// Slider + number box pair (Option A step 3). Native range input, so
// Tab reaches it and arrow keys adjust it; the number box is the same
// value typed. Both carry an aria-label naming the setting and unit.
function CalibrationSlider({ id, label, hint, min, max, step, value, unit, disabled, onChange }) {
  const numValue = Number.isFinite(Number(value)) ? Number(value) : 0;
  return (
    <div style={{ display: "grid", gridTemplateColumns: "minmax(120px, 170px) 1fr 92px", gap: 12, alignItems: "center" }}>
      <label htmlFor={id}>
        <span className="settings-label" style={{ display: "block" }}>{label}</span>
        <span className="settings-hint">{hint}</span>
      </label>
      <input id={id} type="range" min={min} max={max} step={step} value={numValue}
        disabled={disabled} aria-label={`${label} (${unit})`}
        className="focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        style={{ width: "100%", accentColor: "#0e7490" }}
        onChange={(e) => onChange(Number(e.target.value))} />
      <span className="flex items-center gap-1">
        <input type="number" min={min} max={max} step={step} value={numValue}
          disabled={disabled} aria-label={`${label} value in ${unit}`}
          className="focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
          style={{ width: 62 }}
          onChange={(e) => { if (e.target.value !== "" && e.target.value !== "-") onChange(Number(e.target.value)); }} />
        <span className="text-xs opacity-70">{unit}</span>
      </span>
    </div>
  );
}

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
      if (device && isThermal) {
        // Option A entry: printableWidthMm/leftOffsetMm (old fields,
        // Auto width stores no printableWidthMm) plus paperSizeMm,
        // rightGapMm, fontScale. A4 saves leave the thermal map alone.
        map[device] = calibrationEntryFromForm(form);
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
            ["leftOffsetMm", "printableWidthMm", "paperSizeMm", "rightGapMm", "fontScale"]
              .every((f) => Number(got[d][f] ?? 0) === Number(sent[d][f] ?? 0)));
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

  const currentWidthMm = Number(form.print_paper_width_mm ?? 0);
  const currentPaperSizeMm = Number(form.print_paper_size_mm ?? 0);
  const calibrationMap = parseCalibrationMap(form.print_calibration_json);
  const knownPrinters = Object.keys(calibrationMap);
  const summary = effectiveGeometrySummary(form);

  // Step 1: printers on this computer, via the Electron bridge
  // (window.karobarTerminalInfo.listPrinters — read-only, also answers
  // this settings page on the standalone/server PC). No bridge in a
  // plain browser: typed name fallback, everything else still works.
  const [detectedPrinters, setDetectedPrinters] = useState([]);
  const [detectState, setDetectState] = useState("loading");
  useEffect(() => {
    let alive = true;
    const bridge = typeof window !== "undefined" ? window.karobarTerminalInfo : null;
    if (!bridge || typeof bridge.listPrinters !== "function") {
      setDetectState("no-bridge");
      return undefined;
    }
    bridge.listPrinters()
      .then((r) => {
        if (!alive) return;
        const list = Array.isArray(r?.printers) ? r.printers.filter((x) => x && x.name) : [];
        setDetectedPrinters(list);
        setDetectState(r?.ok === false && list.length === 0 ? "error" : "done");
      })
      .catch(() => { if (alive) setDetectState("error"); });
    return () => { alive = false; };
  }, []);
  const typedDevice = String(form.print_printer_device || "").trim();
  const matchedPrinter = detectedPrinters.find(
    (x) => x.name.toLowerCase() === typedDevice.toLowerCase());
  // A typed name that is not in the detected list wins over the
  // system default — one-tap must use ITS roll, not the default's.
  const selectedPrinter = matchedPrinter
    || (typedDevice ? null : pickDetectedPrinter(detectedPrinters, ""));
  const detectedPaper = selectedPrinter
    ? detectPrinterPaper(selectedPrinter)
    : typedDevice ? detectPrinterPaper({ name: typedDevice }) : null;
  const oneTapRollMm = detectedPaper?.rollMm || currentPaperSizeMm || 80;

  const applyCalibrationFields = (fields) => {
    Object.entries(fields).forEach(([name, value]) => setField(name, value));
  };
  const applyKnownPrinter = (device) => {
    setField("print_printer_device", device);
    applyCalibrationFields(formFieldsFromCalibrationEntry(calibrationMap[device] || {}));
    toast.success(`Loaded saved calibration for "${device}" — test print, then Save calibration.`);
  };
  const handleSelectPrinter = (name) => {
    if (!name) return;
    if (calibrationMap[name]) { applyKnownPrinter(name); return; }
    setField("print_printer_device", name);
    const found = detectedPrinters.find((x) => x.name === name);
    const paper = found ? detectPrinterPaper(found) : null;
    if (paper?.rollMm) setField("print_paper_size_mm", paper.rollMm);
  };
  const handleOneTapFix = () => {
    if (selectedPrinter?.name) setField("print_printer_device", selectedPrinter.name);
    applyCalibrationFields(oneTapFix(oneTapRollMm));
    toast.success(`Cut-off fix applied for a ${oneTapRollMm}mm roll — Test print, then Save calibration.`);
  };
  const handleResetAuto = () => {
    applyCalibrationFields(resetAuto());
    toast.success("Back to Auto — Test print, then Save calibration.");
  };

  // Live preview path, debounced so dragging a slider does not mint a
  // signed preview URL per pixel. Same unsaved overrides as test print.
  const livePreviewPath = previewPath(isThermal ? "thermal" : "a4", activeTemplate);
  const [debouncedPreviewPath, setDebouncedPreviewPath] = useState(livePreviewPath);
  useEffect(() => {
    const t = setTimeout(() => setDebouncedPreviewPath(livePreviewPath), 350);
    return () => clearTimeout(t);
  }, [livePreviewPath]);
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

      {/* 5 — Option A: step-by-step paper size & scale */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon"><ScaleIcon /></div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Printer Paper Size &amp; Scale</h2>
              <p className="settings-block-note">
                Empty space on the left or Amount cut off on the right? Follow the 3 steps — or tap
                “Fix my cut-off print”.
              </p>
            </div>
          </div>
        </div>
        <div className="settings-body">
          <div style={{ display: "grid", gap: 20, gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 380px), 1fr))", alignItems: "start" }}>
            <div style={{ display: "grid", gap: 20, minWidth: 0 }}>
              {/* Step 1 — printer found automatically */}
              <section aria-labelledby="cal-step1-title" style={{ display: "grid", gap: 10 }}>
                <div className="flex items-start gap-3">
                  <span aria-hidden="true" style={stepBadgeStyle}>1</span>
                  <div>
                    <h3 id="cal-step1-title" className="settings-block-title">Your printer (found automatically)</h3>
                    <p className="settings-block-note">Karobar reads the paper width from the printer itself. You do not type anything.</p>
                  </div>
                </div>
                {detectState === "loading" && (
                  <p className="settings-hint" role="status">Looking for printers on this computer…</p>
                )}
                {detectState === "no-bridge" && (
                  <p className="settings-hint" role="status">
                    Printer detection works in the Karobar desktop app. In a browser, type your printer
                    name below — every other step still works.
                  </p>
                )}
                {(detectState === "error" || (detectState === "done" && detectedPrinters.length === 0)) && (
                  <p className="settings-hint" role="status">
                    No printer found on this computer. Check the printer is on and plugged in, or type
                    its name below.
                  </p>
                )}
                {detectedPrinters.length > 0 && (
                  <label className="settings-field">
                    <span className="settings-label">Printer</span>
                    <select aria-label="Choose printer" disabled={disableInputs}
                      value={selectedPrinter?.name || ""}
                      onChange={(e) => handleSelectPrinter(e.target.value)}>
                      {!selectedPrinter && <option value="">Choose a detected printer…</option>}
                      {detectedPrinters.map((p) => (
                        <option key={p.name} value={p.name}>
                          {p.displayName || p.name}{p.isDefault ? " (default)" : ""}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {selectedPrinter && (
                  <p className="settings-hint" role="status">
                    <strong>{selectedPrinter.displayName || selectedPrinter.name}</strong>
                    {detectedPaper?.rollMm
                      ? <> · Paper roll {detectedPaper.rollMm}mm · Can print up to {detectedPaper.printableMm}mm wide · ✓ Detected</>
                      : <> · Roll size not reported by this printer — pick it in Step 2.</>}
                  </p>
                )}
                <label className="settings-field" style={{ maxWidth: 360 }}>
                  <span className="settings-label" htmlFor="setting-print-printer-device">Or type printer name (optional)</span>
                  <input id="setting-print-printer-device" type="text" disabled={disableInputs}
                    value={form.print_printer_device ?? ""}
                    onChange={(e) => setField("print_printer_device", e.target.value)}
                    placeholder="e.g. POS-80" />
                  <span className="settings-hint">Saved settings are kept per printer, so each printer remembers its own fix.</span>
                </label>
                {knownPrinters.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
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
                {isThermal && (
                  <div>
                    <button type="button" onClick={handleOneTapFix} disabled={disableInputs}
                      className="products-action products-action-primary theme-btn-primary"
                      style={{ fontSize: 15, padding: "10px 18px" }}>
                      Fix my cut-off print
                    </button>
                    <span className="settings-hint" style={{ display: "block", marginTop: 6 }}>
                      One tap sets print width, right safety gap, move-left and print size for a{" "}
                      {oneTapRollMm}mm roll so the Amount column fits. Then Test print and Save calibration.
                    </span>
                  </div>
                )}
              </section>

              {isThermal ? (
                <>
                  {/* Step 2 — paper roll */}
                  <section aria-labelledby="cal-step2-title" style={{ display: "grid", gap: 10 }}>
                    <div className="flex items-start gap-3">
                      <span aria-hidden="true" style={stepBadgeStyle}>2</span>
                      <div>
                        <h3 id="cal-step2-title" className="settings-block-title">Paper roll in the printer</h3>
                        <p className="settings-block-note">Auto is correct for most shops. Pick 58mm only if your roll is the small one.</p>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2" role="group" aria-label="Paper roll">
                      <button type="button" disabled={disableInputs}
                        onClick={() => setField("print_paper_size_mm", 0)}
                        className={pill(currentPaperSizeMm === 0)} style={{ padding: "10px 16px", fontSize: 13 }}>
                        Auto{detectedPaper?.rollMm ? ` · from printer ${detectedPaper.rollMm}mm` : " · safe"}
                      </button>
                      <button type="button" disabled={disableInputs}
                        onClick={() => setField("print_paper_size_mm", 80)}
                        className={pill(currentPaperSizeMm === 80)} style={{ padding: "10px 16px", fontSize: 13 }}>
                        80mm roll · big roll, prints 72mm
                      </button>
                      <button type="button" disabled={disableInputs}
                        onClick={() => setField("print_paper_size_mm", 58)}
                        className={pill(currentPaperSizeMm === 58)} style={{ padding: "10px 16px", fontSize: 13 }}>
                        58mm roll · small roll, prints 48mm
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs opacity-70">Other roll widths:</span>
                      {PAPER_SIZE_PILLS.filter((p) => ![0, 58, 80].includes(p.value)).map((p) => (
                        <button key={p.value} type="button" disabled={disableInputs}
                          onClick={() => setField("print_paper_size_mm", p.value)}
                          className={pill(currentPaperSizeMm === p.value)}>{p.label}</button>
                      ))}
                      <label className="settings-field" style={{ maxWidth: 170 }}>
                        <span className="settings-label">Paper width (mm)</span>
                        <input type="number" min={0} max={130} step={0.5} disabled={disableInputs}
                          aria-label="Paper width in millimetres, 0 for Auto"
                          value={form.print_paper_size_mm ?? 0}
                          onChange={(e) => setField("print_paper_size_mm", Number(e.target.value) || 0)} />
                        <span className="settings-hint">0 = Auto. Type any roll width.</span>
                      </label>
                    </div>
                  </section>

                  {/* Step 3 — sliders */}
                  <section aria-labelledby="cal-step3-title" style={{ display: "grid", gap: 14 }}>
                    <div className="flex items-start gap-3">
                      <span aria-hidden="true" style={stepBadgeStyle}>3</span>
                      <div>
                        <h3 id="cal-step3-title" className="settings-block-title">Move the print left / right &amp; set size</h3>
                        <p className="settings-block-note">
                          Use mouse or keyboard: Tab to move, ← → to adjust. Preview updates at once.
                        </p>
                      </div>
                    </div>
                    <CalibrationSlider id="cal-print-width" label="Print width"
                      hint={currentWidthMm === 0
                        ? `Auto now (${summary.printWidthMm}mm) — move the slider to set your own. How wide the bill prints.`
                        : "How wide the bill prints"}
                      min={32} max={Math.max(34, summary.paperMm - 10)} step={1} unit="mm"
                      value={summary.printWidthMm} disabled={disableInputs}
                      onChange={(v) => setField("print_paper_width_mm", v)} />
                    <CalibrationSlider id="cal-move" label="Move left / right"
                      hint="Fixes empty space on the left. Minus moves left."
                      min={-10} max={10} step={1} unit="mm"
                      value={Number(form.print_left_offset_mm ?? 0)} disabled={disableInputs}
                      onChange={(v) => setField("print_left_offset_mm", clampMoveMm(v))} />
                    <CalibrationSlider id="cal-left-margin" label="Left margin"
                      hint="Empty space before the bill starts (2mm is built in)"
                      min={0} max={12} step={1} unit="mm"
                      value={Number(form.print_margin_left_mm ?? 0)} disabled={disableInputs}
                      onChange={(v) => setField("print_margin_left_mm", v)} />
                    <CalibrationSlider id="cal-right-gap" label="Right safety gap"
                      hint="Keeps Amount away from the right edge"
                      min={0} max={12} step={1} unit="mm"
                      value={Number(form.print_margin_right_mm ?? 0)} disabled={disableInputs}
                      onChange={(v) => setField("print_margin_right_mm", v)} />
                    <CalibrationSlider id="cal-font-scale" label="Print size (scale)"
                      hint="Smaller = more fits on the paper"
                      min={70} max={130} step={1} unit="%"
                      value={Number(form.print_font_scale ?? 100)} disabled={disableInputs}
                      onChange={(v) => setField("print_font_scale", v)} />
                    <label className="settings-field" style={{ maxWidth: 320 }}>
                      <span className="settings-label">Darkness</span>
                      <select disabled={disableInputs} aria-label="Print darkness"
                        value={form.print_contrast_mode || "normal"}
                        onChange={(e) => setField("print_contrast_mode", e.target.value)}>
                        <option value="normal">Normal</option>
                        <option value="high_contrast">High contrast (pure black)</option>
                        <option value="extra_bold">Extra dark &amp; bold</option>
                      </select>
                    </label>
                  </section>
                </>
              ) : (
                <section aria-labelledby="cal-a4-title" style={{ display: "grid", gap: 12 }}>
                  <div>
                    <h3 id="cal-a4-title" className="settings-block-title">A4 page width</h3>
                    <p className="settings-block-note">
                      A4 does not need the thermal roll steps. Auto (190mm) is safe for most A4 printers.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="A4 content width">
                    {CONTENT_WIDTH_PILLS_A4.map((p) => (
                      <button key={p.value} type="button" disabled={disableInputs}
                        onClick={() => setField("print_paper_width_mm", p.value)}
                        className={pill(currentWidthMm === p.value)}>{p.label}</button>
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="settings-field">
                      <span className="settings-label">Content width (mm)</span>
                      <input type="number" min={0} max={300} step={0.5} disabled={disableInputs}
                        aria-label="A4 content width in millimetres, 0 for Auto"
                        value={form.print_paper_width_mm ?? 0}
                        onChange={(e) => setField("print_paper_width_mm", Number(e.target.value) || 0)} />
                      <span className="settings-hint">0 = Auto safe.</span>
                    </label>
                    <label className="settings-field">
                      <span className="settings-label">Darkness</span>
                      <select disabled={disableInputs} aria-label="Print darkness"
                        value={form.print_contrast_mode || "normal"}
                        onChange={(e) => setField("print_contrast_mode", e.target.value)}>
                        <option value="normal">Normal</option>
                        <option value="high_contrast">High contrast (pure black)</option>
                        <option value="extra_bold">Extra dark &amp; bold</option>
                      </select>
                    </label>
                  </div>
                </section>
              )}

              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={handleSaveCalibration}
                  disabled={disableInputs || savingCalibration}
                  className="products-action products-action-primary theme-btn-primary">
                  {savingCalibration ? "Saving…" : "Save calibration"}
                </button>
                {isThermal && (
                  <button type="button" onClick={handleResetAuto} disabled={disableInputs}
                    className="products-action theme-btn-secondary">
                    Reset to auto
                  </button>
                )}
                <span className="settings-hint" style={{ alignSelf: "center" }}>
                  Saved per printer. Every bill then prints exactly like the preview.
                </span>
              </div>
            </div>

            {/* Live preview with ruler + safe area */}
            <aside aria-label="Live print preview" style={{ minWidth: 0, position: "sticky", top: 12 }}>
              <h3 className="settings-block-title">Live preview — exact paper</h3>
              <p className="settings-block-note" style={{ marginBottom: 10 }}>
                {isThermal
                  ? <>White = your {summary.paperMm}mm paper. Blue dashed lines = safe print area.</>
                  : "Your A4 invoice at the width set on the left."}
              </p>
              {isThermal && (
                <div aria-hidden="true" style={{ position: "relative", height: 22, marginBottom: 2, width: summary.paperMm * 96 / 25.4, marginInline: "auto" }}>
                  {Array.from({ length: Math.floor(summary.paperMm / 10) + 1 }, (_, i) => i * 10).map((mm) => (
                    <span key={mm} style={{
                      position: "absolute", left: `${(mm / summary.paperMm) * 100}%`,
                      transform: "translateX(-50%)", fontSize: 10, opacity: 0.65, textAlign: "center",
                    }}>
                      {mm % 20 === 0 ? mm : ""}
                      <span style={{ display: "block", width: 1, height: mm % 20 === 0 ? 8 : 5, background: "currentColor", margin: "1px auto 0", opacity: 0.6 }} />
                    </span>
                  ))}
                </div>
              )}
              {/* Exact paper width (mm at 96dpi) so ruler/safe lines align with the print HTML body margin/width — preview = print. */}
              <div style={{ position: "relative", background: "#fff", border: "1px solid var(--workspace-border, #cbd5e1)", borderRadius: 8, overflow: "hidden", width: isThermal ? summary.paperMm * 96 / 25.4 : "100%", marginInline: "auto" }}>
                <SignedPrintPreviewFrame
                  path={debouncedPreviewPath}
                  sandbox="allow-same-origin allow-scripts" className="border-0"
                  style={{ width: "100%", height: 460, border: 0, display: "block", background: "#fff" }}
                  title="Live calibration preview" />
                {isThermal && (
                  <>
                    <span aria-hidden="true" style={{
                      position: "absolute", top: 0, bottom: 0,
                      left: `${(summary.leftMm / summary.paperMm) * 100}%`,
                      borderLeft: "2px dashed #0e7490", pointerEvents: "none",
                    }} />
                    <span aria-hidden="true" style={{
                      position: "absolute", top: 0, bottom: 0,
                      left: `${(summary.rightEdgeMm / summary.paperMm) * 100}%`,
                      borderLeft: "2px dashed #0e7490", pointerEvents: "none",
                    }} />
                    <span aria-hidden="true" style={{
                      position: "absolute", top: 6, right: 6, background: "#0e7490", color: "#fff",
                      fontSize: 10, fontWeight: 700, padding: "2px 7px", borderRadius: 4, pointerEvents: "none",
                    }}>SAFE AREA</span>
                  </>
                )}
              </div>
              {isThermal && (
                <div role="status" style={{ marginTop: 10, display: "grid", gap: 4 }}>
                  <p style={{ fontSize: 13, fontWeight: 600, color: summary.amountInside ? "#15803d" : "#b45309" }}>
                    {summary.amountInside
                      ? "✓ Amount column is fully inside — nothing cut."
                      : "⚠ Amount may cut off — tap “Fix my cut-off print” or add right safety gap."}
                  </p>
                  <p className="settings-hint">
                    Paper {summary.paperMm}mm · Print width {summary.printWidthMm}mm · Bill width{" "}
                    {summary.contentMm}mm · Left space {summary.leftMm}mm · Right gap{" "}
                    {summary.rightGapMm}mm · Right edge {summary.rightEdgeMm}mm
                  </p>
                  {summary.warnings.map((w) => (
                    <p key={w} className="settings-hint" style={{ color: "#b45309" }}>{w}</p>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap gap-2" style={{ marginTop: 12 }}>
                <button type="button" onClick={handleRulerSlip} disabled={disableInputs}
                  title="Print a ruler slip to measure the real printable width"
                  className="products-action products-action-primary theme-btn-primary">
                  <ScaleIcon className="w-4 h-4" /> Print test slip
                </button>
                <button type="button" onClick={handleTestPrint} disabled={disableInputs}
                  className="products-action theme-btn-secondary">
                  <PrinterIcon className="w-4 h-4" /> Test print
                </button>
              </div>
            </aside>
          </div>
        </div>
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
