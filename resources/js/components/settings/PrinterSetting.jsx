// resources/js/components/settings/PrinterSetting.jsx
import { useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { printUrlViaIframe } from "@/utils/printHelper.js";
import { SignedPrintPreviewFrame, fetchSignedPrintUrl } from "@/components/SignedPrintPreview.jsx";
import {
  PrinterIcon,
  DocumentTextIcon,
  EyeIcon,
  DocumentIcon,
  ClipboardDocumentListIcon,
  ScaleIcon,
  BoltIcon,
  QrCodeIcon,
} from "@heroicons/react/24/solid";

// Print geometry contract (schema v2): print_paper_width_mm is the
// PRINTABLE/CONTENT width inside the physical paper — never the paper
// itself. 0 = Auto: 68mm content centred on 80mm paper (48mm on 58mm).
// print_paper_size_mm is the physical roll (0 Auto, 58, 80). 72mm is the
// nominal 80mm head span with zero slack: only after a ruler slip proves
// this printer really inks the full 72mm.
const CALIBRATION_PRESETS = [
  {
    id: "thermal_80_safe_68",
    label: "80mm Roll — Safe Default (68mm content)",
    tagline: "Recommended: 68mm printable content centred on 80mm paper, fixes clipped totals",
    printerType: "thermal",
    values: { print_paper_size_mm: 80, print_paper_width_mm: 68, print_left_offset_mm: 0, print_margin_left_mm: 0, print_margin_right_mm: 0, print_margin_top_mm: 0, print_margin_bottom_mm: 6, print_font_scale: 100, print_scale_mode: "noscale" },
  },
  {
    id: "thermal_80_wide_70",
    label: "80mm Roll — Wider (70mm content)",
    tagline: "Try after the safe default if the ruler slip shows room to spare",
    printerType: "thermal",
    values: { print_paper_size_mm: 80, print_paper_width_mm: 70, print_left_offset_mm: 0, print_margin_left_mm: 0, print_margin_right_mm: 0, print_margin_top_mm: 0, print_margin_bottom_mm: 6, print_font_scale: 100, print_scale_mode: "noscale" },
  },
  {
    id: "thermal_80_max_72",
    label: "80mm Roll — Maximum (72mm content, ruler-verified only)",
    tagline: "Full nominal head span, zero slack — only if a ruler slip proves 72mm inks cleanly",
    printerType: "thermal",
    values: { print_paper_size_mm: 80, print_paper_width_mm: 72, print_left_offset_mm: 0, print_margin_left_mm: 0, print_margin_right_mm: 0, print_margin_top_mm: 0, print_margin_bottom_mm: 6, print_font_scale: 100, print_scale_mode: "noscale" },
  },
  {
    id: "thermal_58_safe_48",
    label: "58mm Roll — Safe Default (48mm content)",
    tagline: "48mm printable content centred on 58mm paper, matches the 58mm printhead",
    printerType: "thermal",
    values: { print_paper_size_mm: 58, print_paper_width_mm: 48, print_left_offset_mm: 0, print_margin_left_mm: 0, print_margin_right_mm: 0, print_margin_top_mm: 0, print_margin_bottom_mm: 6, print_font_scale: 92, print_scale_mode: "noscale" },
  },
  {
    id: "cutter_feed_fix",
    label: "Fix Auto-Cutter Slicing Bottom (+12mm Feed)",
    tagline: "Adds bottom feed margin so the blade cuts below the footer",
    printerType: "any",
    values: { print_margin_bottom_mm: 12 },
  },
  {
    id: "faint_print_high_contrast",
    label: "Pure Black & Bold (High Contrast)",
    tagline: "Forces #000000 black ink for 203 DPI thermal heads",
    printerType: "any",
    values: { print_contrast_mode: "high_contrast" },
  },
  {
    id: "extra_dark_bold",
    label: "Extra Dark & Heavy Print",
    tagline: "Maximum darkness + 105% font scale for aging printheads",
    printerType: "any",
    values: { print_contrast_mode: "extra_bold", print_font_scale: 105 },
  },
  {
    id: "a4_safe_190",
    label: "A4 Page — Safe Content Width (190mm)",
    tagline: "A4 sheets only: 190mm content width on A4 paper — not a thermal roll width",
    printerType: "a4",
    values: { print_paper_size_mm: 0, print_paper_width_mm: 190, print_left_offset_mm: 0, print_margin_top_mm: 8, print_margin_bottom_mm: 8, print_margin_left_mm: 0, print_margin_right_mm: 0, print_scale_mode: "fit" },
  },
];

// Content (printable) width pills — inside the physical paper, so an
// 80mm roll tops out at 76mm here; there is no 80mm content pill.
const QUICK_WIDTH_PILLS_THERMAL = [
  { label: "Auto (68 safe)", value: 0 },
  { label: "44mm", value: 44 },
  { label: "48mm (58 roll)", value: 48 },
  { label: "52mm", value: 52 },
  { label: "58mm", value: 58 },
  { label: "64mm", value: 64 },
  { label: "68mm (safe default)", value: 68 },
  { label: "70mm", value: 70 },
  { label: "72mm (ruler only)", value: 72 },
  { label: "76mm", value: 76 },
];

const QUICK_WIDTH_PILLS_A4 = [
  { label: "Auto", value: 0 },
  { label: "180mm", value: 180 },
  { label: "190mm (Safe)", value: 190 },
  { label: "200mm", value: 200 },
  { label: "210mm (Full A4)", value: 210 },
];

// Physical paper (roll) size — distinct from content width above.
const PAPER_SIZE_PILLS = [
  { label: "Auto", value: 0 },
  { label: "58mm roll", value: 58 },
  { label: "80mm roll", value: 80 },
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

  // Thermal templates data
  const thermalTemplates = [
    {
      id: 'standard',
      name: 'Standard',
      description: 'Classic layout with logo support',
      icon: 'DocumentTextIcon',
      preview: 'Standard thermal layout with store branding'
    },
    {
      id: 'minimal',
      name: 'Minimal',
      description: 'Clean 58mm receipt with essential invoice details',
      icon: 'DocumentIcon',
      preview: 'Customer, invoice type, remarks and item count'
    },
    {
      id: 'detailed',
      name: 'Detailed',
      description: 'Roomy 80mm receipt with a complete customer header',
      icon: 'ClipboardDocumentListIcon',
      preview: 'Full invoice details, remarks and payment balance'
    },
    {
      id: 'compact',
      name: 'Compact',
      description: 'Space-saving 58mm receipt with a compact detail grid',
      icon: 'ScaleIcon',
      preview: 'All invoice header fields in a tight layout'
    },
    {
      id: 'bold',
      name: 'Bold',
      description: 'High-contrast 80mm receipt with bold invoice details',
      icon: 'BoltIcon',
      preview: 'Prominent invoice type, customer and total'
    },
    {
      id: 'barcode',
      name: 'Barcode',
      description: 'Verification-focused layout with product barcodes',
      icon: 'QrCodeIcon',
      preview: 'Invoice details, remarks, product barcodes and QR'
    },
  ];

  // A4 templates data - same as thermal templates
  const a4Templates = [
    {
      id: 'standard',
      name: 'Standard',
      description: 'Classic layout with logo support',
      icon: 'DocumentTextIcon',
      preview: 'Standard A4 layout with store branding'
    },
    {
      id: 'minimal',
      name: 'Minimal',
      description: 'Clean and simple design',
      icon: 'DocumentIcon',
      preview: 'Minimal A4 receipt'
    },
    {
      id: 'detailed',
      name: 'Detailed',
      description: 'Extended customer & payment info',
      icon: 'ClipboardDocumentListIcon',
      preview: 'Complete with customer balance details'
    },
    {
      id: 'compact',
      name: 'Compact',
      description: 'Space-efficient layout',
      icon: 'ScaleIcon',
      preview: 'Compact A4 format'
    },
    {
      id: 'bold',
      name: 'Bold',
      description: 'Large fonts, high emphasis',
      icon: 'BoltIcon',
      preview: 'Bold fonts with high contrast'
    },
    {
      id: 'barcode',
      name: 'Barcode',
      description: 'With barcodes & QR code',
      icon: 'QrCodeIcon',
      preview: 'Includes barcodes and verification QR'
    },
  ];

  const handleTemplateSelect = (templateId) => {
    if (!disableInputs) {
      setSelectedThermalTemplate(templateId);
      handleChange({ target: { name: 'thermal_template', value: templateId } });
    }
  };

  const handleA4TemplateSelect = (templateId) => {
    if (!disableInputs) {
      setSelectedA4Template(templateId);
      handleChange({ target: { name: 'a4_template', value: templateId } });
    }
  };

  const getIconComponent = (iconName) => {
    const icons = {
      DocumentTextIcon,
      DocumentIcon,
      ClipboardDocumentListIcon,
      ScaleIcon,
      BoltIcon,
      QrCodeIcon,
    };
    return icons[iconName] || DocumentTextIcon;
  };

  const isThermal = form.printer_type === "thermal";

  const renderTemplateGrid = ({ templates, selectedId, onSelect, type }) => (
    <div className="settings-template-grid">
      {templates.map((template) => {
        const IconComponent = getIconComponent(template.icon);
        const isSelected = selectedId === template.id;

        return (
          <div
            key={template.id}
            role="button"
            tabIndex={0}
            aria-pressed={isSelected}
            className={`settings-template ${isSelected ? "is-active" : ""}`}
            onClick={() => onSelect(template.id)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onSelect(template.id);
              }
            }}
          >
            {/* Selection indicator */}
            {isSelected && (
              <span className="settings-template-badge" aria-hidden="true">
                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 13l4 4L19 7" />
                </svg>
              </span>
            )}

            {/* Preview trigger */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setPreviewingTemplate(template);
                setPreviewingType(type);
                setShowPreviewModal(true);
              }}
              className="settings-template-preview-btn"
              title="Preview template"
              aria-label={`Preview ${template.name} template`}
            >
              <EyeIcon aria-hidden="true" />
            </button>

            {/* Thumbnail */}
            <span className="settings-template-preview">
              <SignedPrintPreviewFrame
                path={`/print/${type}-preview/${template.id}`}
                sandbox="allow-same-origin allow-scripts"
                className="border-0 pointer-events-none"
                title={`${template.name} Thumbnail`}
              />
            </span>

            {/* Name + description */}
            <span className="settings-template-head">
              <span className="settings-template-icon">
                <IconComponent aria-hidden="true" />
              </span>
              <span className="min-w-0">
                <span className="settings-option-title block">{template.name}</span>
                <span className="settings-option-tagline block">{template.description}</span>
              </span>
            </span>

            <span className="settings-template-note">{template.preview}</span>

            {/* Select action */}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                if (!disableInputs) {
                  onSelect(template.id);
                } else {
                  toast.error("You don't have permission to update settings.");
                }
              }}
              disabled={disableInputs}
              className={`products-action w-full ${isSelected ? "products-action-primary theme-btn-primary" : "theme-btn-secondary"}`}
            >
              {isSelected ? "Selected" : "Select template"}
            </button>
          </div>
        );
      })}
    </div>
  );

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

  const applyCalibrationPreset = (preset) => {
    if (preset.printerType && preset.printerType !== "any") {
      setFieldRaw("printer_type", preset.printerType);
    }
    Object.entries(preset.values || {}).forEach(([k, v]) => setField(k, v));
    toast.success(`Applied "${preset.label}" — test print, then Save Calibration to persist.`);
  };

  const activeTemplate = isThermal
    ? (form.thermal_template || "standard")
    : (form.a4_template || "standard");
  // Test print / preview always carry the unsaved form values.
  const previewPath = (type, tpl) => withCalibrationOverrides(`/print/${type}-preview/${tpl}`, form);

  const handleTestPrint = () => {
    fetchSignedPrintUrl(previewPath(isThermal ? "thermal" : "a4", activeTemplate))
      .then((u) => { if (u) printUrlViaIframe(u); })
      .catch(() => toast.error("Could not open the print preview."));
  };

  const handleRulerSlip = async () => {
    const path = withCalibrationOverrides("/print/ruler-slip", form, { template: activeTemplate });
    try {
      // Preferred: signed URL via the preview-url mint. The mint
      // allowlist currently covers *-preview paths only, so until the
      // server adds ruler-slip this throws and we fall back below.
      const u = await fetchSignedPrintUrl(path);
      if (u) { printUrlViaIframe(u); return; }
      throw new Error("mint returned no url");
    } catch (_) {
      window.open(path, "_blank", "noopener,noreferrer");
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

  const widthPills = isThermal ? QUICK_WIDTH_PILLS_THERMAL : QUICK_WIDTH_PILLS_A4;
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

  return (
    <>
      {/* ===== Invoice footer note ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <DocumentTextIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Invoice Footer Note</h2>
              <p className="settings-block-note">Custom message at the bottom of invoices</p>
            </div>
          </div>
        </div>

        <div className="settings-body">
          <div className="settings-field">
            <label className="settings-label" htmlFor="setting-invoice-note">Footer note</label>
            <textarea
              id="setting-invoice-note"
              name="note"
              value={form.note}
              onChange={handleChange}
              disabled={disableInputs}
              rows={3}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  if (!disableInputs) handleSave();
                }
              }}
              placeholder="This note will be printed at the bottom of the invoice..."
            />
            <p className="settings-hint">
              This note will appear at the bottom of all printed invoices and receipts. Ctrl/⌘ + Enter saves.
            </p>
          </div>
        </div>
      </div>

      {/* ===== Printer type ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <PrinterIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">Printer Type</h2>
              <p className="settings-block-note">Select your printer type</p>
            </div>
          </div>
        </div>

        <div className="settings-body">
          <div className="settings-options settings-options-2">
            <label className={`settings-option ${isThermal ? "is-active" : ""}`}>
              <input
                type="radio"
                name="printer_type"
                value="thermal"
                checked={isThermal}
                onChange={handleChange}
                disabled={disableInputs}
                className="sr-only"
              />
              <span className="settings-option-head">
                <PrinterIcon aria-hidden="true" />
                <span className="settings-option-title">Thermal Printer</span>
              </span>
              <span className="settings-option-tagline">
                58mm–80mm receipt paper with a compact thermal template.
              </span>
            </label>

            <label className={`settings-option ${!isThermal ? "is-active" : ""}`}>
              <input
                type="radio"
                name="printer_type"
                value="a4"
                checked={!isThermal}
                onChange={handleChange}
                disabled={disableInputs}
                className="sr-only"
              />
              <span className="settings-option-head">
                <DocumentTextIcon aria-hidden="true" />
                <span className="settings-option-title">A4 Printer</span>
              </span>
              <span className="settings-option-tagline">
                Standard letter-size paper with a full invoice template.
              </span>
            </label>
          </div>

          <p className="settings-hint">
            {isThermal
              ? "A thermal receipt template is used for every thermal invoice."
              : "An A4 invoice template is used for every A4 invoice."}
          </p>
        </div>
      </div>

      {/* ===== Template selection ===== */}
      <div className="settings-block">
        <div className="settings-block-heading">
          <div className="flex items-center gap-3 min-w-0">
            <div className="settings-block-icon">
              <DocumentTextIcon />
            </div>
            <div className="min-w-0">
              <h2 className="settings-block-title">
                {isThermal ? "Thermal Receipt Template" : "A4 Invoice Template"}
              </h2>
              <p className="settings-block-note">
                {isThermal ? "Choose your receipt layout" : "Choose your invoice layout"}
              </p>
            </div>
          </div>
        </div>

        <div className="settings-body">
          {isThermal
            ? renderTemplateGrid({
                templates: thermalTemplates,
                selectedId: selectedThermalTemplate,
                onSelect: handleTemplateSelect,
                type: 'thermal',
              })
            : renderTemplateGrid({
                templates: a4Templates,
                selectedId: selectedA4Template,
                onSelect: handleA4TemplateSelect,
                type: 'a4',
              })}

          <div className="settings-note">
            <DocumentTextIcon aria-hidden="true" />
            <div>
              <span className="settings-note-title">
                Selected: {isThermal
                  ? thermalTemplates.find(t => t.id === form.thermal_template)?.name
                  : a4Templates.find(t => t.id === form.a4_template)?.name} Template
              </span>
              This template will be used for all {isThermal ? "thermal printer" : "A4 printer"} sales invoices.
            </div>
          </div>
        </div>

        {/* ===== Calibration Studio ===== */}
        <div className="settings-section-card mt-5">
          <div className="settings-block-heading">
            <div className="settings-block-icon">
              <ScaleIcon />
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="settings-block-title">Printer Calibration Studio</h3>
              <p className="settings-block-note">
                Content width is the printable area inside the physical paper — Auto is
                68mm content on an 80mm roll (48mm on 58mm). Test prints use the values
                on screen, saved or not.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleRulerSlip}
                disabled={disableInputs}
                className="products-action theme-btn-secondary"
                title="Print a ruler slip to measure the true printable width and left offset"
              >
                <ScaleIcon className="w-4 h-4" />
                Ruler Slip
              </button>
              <button
                type="button"
                onClick={handleTestPrint}
                disabled={disableInputs}
                className="products-action theme-btn-secondary"
              >
                <PrinterIcon className="w-4 h-4" />
                Test Print
              </button>
              <button
                type="button"
                onClick={handleSaveCalibration}
                disabled={disableInputs || savingCalibration}
                className="products-action products-action-primary theme-btn-primary"
              >
                {savingCalibration ? "Saving…" : "Save Calibration"}
              </button>
            </div>
          </div>

          <div className="mt-4 space-y-4">
            {/* 1-Click Presets */}
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide opacity-70 mb-2">
                Quick Calibration Presets
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {CALIBRATION_PRESETS.filter((p) => p.printerType === "any" || p.printerType === (isThermal ? "thermal" : "a4")).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    disabled={disableInputs}
                    onClick={() => applyCalibrationPreset(preset)}
                    className="text-left rounded-lg border border-slate-200 dark:border-slate-700/80 px-3 py-2 hover:border-blue-500/60 hover:bg-blue-500/5 transition"
                  >
                    <div className="text-xs font-semibold">{preset.label}</div>
                    <div className="text-[11px] opacity-70 mt-0.5">{preset.tagline}</div>
                  </button>
                ))}
              </div>
            </div>

            {/* Physical paper size (thermal rolls only) */}
            {isThermal && (
              <div>
                <div className="text-xs font-semibold uppercase tracking-wide opacity-70 mb-2">
                  Physical Paper Size (roll in the printer)
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {PAPER_SIZE_PILLS.map((pill) => {
                    const active = currentPaperSizeMm === pill.value;
                    return (
                      <button
                        key={pill.value}
                        type="button"
                        disabled={disableInputs}
                        onClick={() => setField("print_paper_size_mm", pill.value)}
                        className={`px-2.5 py-1 rounded-md text-xs font-medium border transition ${
                          active
                            ? "bg-blue-600 text-white border-blue-600"
                            : "border-slate-300 dark:border-slate-700 hover:border-blue-500/60"
                        }`}
                      >
                        {pill.label}
                      </button>
                    );
                  })}
                </div>
                <p className="settings-hint">
                  Auto infers the roll from the template and content width. Set it
                  explicitly if receipts print off-centre or on the wrong roll.
                </p>
              </div>
            )}

            {/* Content width pills */}
            <div>
              <div className="text-xs font-semibold uppercase tracking-wide opacity-70 mb-2">
                Content Width — printable area inside the {isThermal ? "roll" : "A4 page"}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {widthPills.map((pill) => {
                  const active = currentWidthMm === pill.value;
                  return (
                    <button
                      key={pill.value}
                      type="button"
                      disabled={disableInputs}
                      onClick={() => setField("print_paper_width_mm", pill.value)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium border transition ${
                        active
                          ? "bg-blue-600 text-white border-blue-600"
                          : "border-slate-300 dark:border-slate-700 hover:border-blue-500/60"
                      }`}
                    >
                      {pill.label}
                    </button>
                  );
                })}
              </div>
              {isThermal && currentWidthMm >= 72 && (
                <p className="settings-hint">
                  {currentWidthMm}mm content leaves no slack on an 80mm roll — keep it
                  only if a ruler slip shows the full width inks cleanly on this printer.
                </p>
              )}
            </div>

            {/* Numeric dimension, offset & margin controls */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
              <div>
                <label className="block text-xs font-medium mb-1">Content width (mm, 0=Auto)</label>
                <input
                  type="number"
                  min={0}
                  max={300}
                  disabled={disableInputs}
                  value={form.print_paper_width_mm ?? 0}
                  onChange={(e) => setField("print_paper_width_mm", Number(e.target.value) || 0)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Left offset (mm, −10…+10)</label>
                <input
                  type="number"
                  min={-10}
                  max={10}
                  step={0.5}
                  disabled={disableInputs}
                  value={form.print_left_offset_mm ?? 0}
                  onChange={(e) => setField("print_left_offset_mm", e.target.value)}
                  onBlur={(e) => setField("print_left_offset_mm", clampLeftOffset(e.target.value))}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                />
                <p className="settings-hint">+ moves print right, − moves it left. Measure with the ruler slip.</p>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Margin Top (mm)</label>
                <input
                  type="number"
                  min={0}
                  max={40}
                  disabled={disableInputs}
                  value={form.print_margin_top_mm ?? 0}
                  onChange={(e) => setField("print_margin_top_mm", Number(e.target.value) || 0)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Margin Bottom (mm)</label>
                <input
                  type="number"
                  min={0}
                  max={50}
                  disabled={disableInputs}
                  value={form.print_margin_bottom_mm ?? 6}
                  onChange={(e) => setField("print_margin_bottom_mm", Number(e.target.value) || 0)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Margin Left (mm)</label>
                <input
                  type="number"
                  min={0}
                  max={40}
                  disabled={disableInputs}
                  value={form.print_margin_left_mm ?? 0}
                  onChange={(e) => setField("print_margin_left_mm", Number(e.target.value) || 0)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Margin Right (mm)</label>
                <input
                  type="number"
                  min={0}
                  max={40}
                  disabled={disableInputs}
                  value={form.print_margin_right_mm ?? 0}
                  onChange={(e) => setField("print_margin_right_mm", Number(e.target.value) || 0)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                />
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Font Scale (%)</label>
                <input
                  type="number"
                  min={70}
                  max={150}
                  disabled={disableInputs}
                  value={form.print_font_scale ?? 100}
                  onChange={(e) => setField("print_font_scale", Number(e.target.value) || 100)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                />
              </div>
            </div>

            {/* Contrast + scale mode + logo */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-center">
              <div>
                <label className="block text-xs font-medium mb-1">Print Contrast / Darkness</label>
                <select
                  disabled={disableInputs}
                  value={form.print_contrast_mode || "normal"}
                  onChange={(e) => setField("print_contrast_mode", e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                >
                  <option value="normal">Normal</option>
                  <option value="high_contrast">High Contrast (Pure Black #000)</option>
                  <option value="extra_bold">Extra Dark &amp; Bold (Thermal 203 DPI)</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium mb-1">Scale Mode</label>
                <select
                  disabled={disableInputs}
                  value={form.print_scale_mode || "noscale"}
                  onChange={(e) => setField("print_scale_mode", e.target.value)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
                >
                  <option value="noscale">No scale (exact mm, recommended)</option>
                  <option value="fit">Fit to page</option>
                </select>
              </div>
              <label className="flex items-center gap-2.5 pt-4 cursor-pointer text-sm">
                <input
                  type="checkbox"
                  disabled={disableInputs}
                  checked={form.print_show_logo !== false}
                  onChange={(e) => setField("print_show_logo", e.target.checked)}
                  className="w-4 h-4 rounded accent-blue-600"
                />
                <span>Show Store Logo on Printed Receipts &amp; Invoices</span>
              </label>
            </div>

            {/* Preferred printer + per-printer calibration */}
            <div>
              <label className="block text-xs font-medium mb-1" htmlFor="setting-print-printer-device">
                Preferred Printer (device name, optional)
              </label>
              <input
                id="setting-print-printer-device"
                type="text"
                disabled={disableInputs}
                value={form.print_printer_device ?? ""}
                onChange={(e) => setField("print_printer_device", e.target.value)}
                placeholder="e.g. POS-80"
                className="w-full sm:max-w-sm rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-1.5 text-sm"
              />
              <p className="settings-hint">
                When a printer name is set, Save Calibration stores this content width
                and left offset under that printer, so each printer keeps its own
                calibration. Leave blank to use one calibration for every printer.
              </p>
              {knownPrinters.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 mt-2">
                  <span className="text-xs opacity-70">Saved printers:</span>
                  {knownPrinters.map((device) => (
                    <button
                      key={device}
                      type="button"
                      disabled={disableInputs}
                      onClick={() => applyKnownPrinter(device)}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium border transition ${
                        String(form.print_printer_device || "").trim() === device
                          ? "bg-blue-600 text-white border-blue-600"
                          : "border-slate-300 dark:border-slate-700 hover:border-blue-500/60"
                      }`}
                    >
                      {device}
                      {Number(calibrationMap[device]?.printableWidthMm) > 0
                        ? ` · ${calibrationMap[device].printableWidthMm}mm`
                        : ""}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* ===== Template preview modal ===== */}
      {showPreviewModal && previewingTemplate && (
        <div
          className="settings-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="template-preview-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowPreviewModal(false);
              setPreviewingTemplate(null);
            }
          }}
        >
          <div className="settings-modal-card settings-modal-card-lg">
            {/* Header */}
            <div className="settings-modal-heading">
              <div className="settings-block-icon">
                <EyeIcon />
              </div>
              <div className="min-w-0">
                <h3 id="template-preview-title" className="settings-block-title">
                  {previewingTemplate.name} Template Preview
                </h3>
                <p className="settings-block-note">{previewingTemplate.description}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setShowPreviewModal(false);
                  setPreviewingTemplate(null);
                }}
                className="products-action"
                style={{ marginLeft: "auto" }}
                aria-label="Close preview"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Preview */}
            <div className="settings-modal-body-flush">
              <div
                className="settings-template-frame"
                style={{
                  maxWidth: previewingTemplate.id === 'minimal' || previewingTemplate.id === 'compact' ? '300px' : '400px',
                }}
              >
                <SignedPrintPreviewFrame
                  path={previewPath(previewingType, previewingTemplate.id)}
                  sandbox="allow-same-origin allow-scripts"
                  className="border-0"
                  style={{ minHeight: '400px', width: '100%' }}
                  title={`${previewingTemplate.name} Template Preview`}
                />
              </div>
            </div>

            {/* Footer */}
            <div className="settings-modal-footer">
              <a
                href="#"
                onClick={async (e) => {
                  e.preventDefault();
                  const u = await fetchSignedPrintUrl(previewPath(previewingType, previewingTemplate.id)).catch(() => null);
                  if (u) window.open(u, "_blank", "noopener,noreferrer");
                }}
                className="products-action theme-btn-secondary"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
                </svg>
                <span>Open in new tab</span>
              </a>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowPreviewModal(false);
                    setPreviewingTemplate(null);
                  }}
                  className="products-action theme-btn-tertiary"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!disableInputs) {
                      if (previewingType === 'a4') {
                        handleA4TemplateSelect(previewingTemplate.id);
                      } else {
                        handleTemplateSelect(previewingTemplate.id);
                      }
                      setShowPreviewModal(false);
                      setPreviewingTemplate(null);
                      toast.success(`Selected ${previewingTemplate.name} ${previewingType === 'a4' ? 'A4' : 'thermal'} template`);
                    } else {
                      toast.error("You don't have permission to update settings.");
                    }
                  }}
                  disabled={disableInputs}
                  className="products-action products-action-primary theme-btn-primary"
                >
                  {(previewingType === 'a4' ? form.a4_template : form.thermal_template) === previewingTemplate.id
                    ? "Already selected"
                    : `Select ${previewingTemplate.name}`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
