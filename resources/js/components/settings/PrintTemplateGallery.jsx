// Settings > Printer template gallery: built-in + custom template
// cards with live mini previews. Selecting a card saves it as the
// default (thermal_template / a4_template via the parent). Customs are
// managed through /api/print-templates (clone a built-in, edit its
// options, duplicate, delete).
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { SignedPrintPreviewFrame } from "@/components/SignedPrintPreview.jsx";
import {
  BUILTIN_TEMPLATES,
  TEMPLATE_OPTION_SELECTS,
  defaultOptionsForBase,
  normalizeCustomTemplates,
  sanitizeTemplateOptions,
} from "@/utils/printTemplates.js";

const TOGGLES = [
  ["showLogo", "Show logo"],
  ["showStoreInfo", "Show store info"],
  ["showCustomer", "Show customer"],
  ["showCode", "Show item code"],
  ["showBatch", "Show batch"],
  ["showExpiry", "Show expiry"],
  ["showDiscount", "Show discount"],
  ["showTax", "Show tax"],
];
// Dropdown values come from TEMPLATE_OPTION_SELECTS (utils) — the
// canonical backend enums. No local copy: a drifted value 422s on save.

function MiniPreview({ template }) {
  const o = template.options || {};
  const bar = (w, h = 5, dark = false) => (
    <div style={{ width: w, height: h, borderRadius: 2, background: dark ? "#111827" : "#cbd5e1", margin: "3px auto" }} />
  );
  return (
    <div aria-hidden="true" style={{ padding: "10px 14px", background: "#fff", height: "100%", boxSizing: "border-box" }}>
      {o.showLogo !== false && bar("30%", 12, true)}
      {o.showStoreInfo !== false && bar("52%")}
      {bar("68%", 4)}
      <div style={{ borderTop: "1px dashed #94a3b8", margin: "7px 0" }} />
      {bar("92%", 4)}{bar("84%", 4)}{bar("90%", 4)}
      <div style={{ borderTop: "1px dashed #94a3b8", margin: "7px 0" }} />
      {bar("42%", 9, true)}
      {o.footerNote ? <div style={{ textAlign: "center", fontSize: 10, color: "#475569", marginTop: 4 }}>{o.footerNote}</div> : null}
    </div>
  );
}

export default function PrintTemplateGallery({
  type = "thermal",
  selectedId,
  onSelect,
  onPreview,
  disableInputs = false,
}) {
  const [customs, setCustoms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [editor, setEditor] = useState(null); // {id?, name, base, options}
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const { data } = await axios.get("/api/print-templates");
      setCustoms(normalizeCustomTemplates(data));
    } catch {
      setCustoms([]);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const templates = [...BUILTIN_TEMPLATES, ...customs];

  const saveEditor = async () => {
    if (!editor?.name?.trim()) { toast.error("Give the template a name."); return; }
    setSaving(true);
    try {
      const payload = {
        name: editor.name.trim(), base: editor.base,
        options: sanitizeTemplateOptions(editor.base, editor.options),
      };
      if (editor.id) {
        await axios.put(`/api/print-templates/${encodeURIComponent(editor.id)}`, payload);
        toast.success(`Saved "${payload.name}"`);
      } else {
        const { data } = await axios.post("/api/print-templates", payload);
        toast.success(`Created "${payload.name}"`);
        const created = normalizeCustomTemplates([data?.template || data])[0];
        if (created?.id) onSelect(created.id);
      }
      setEditor(null);
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not save the template.");
    } finally {
      setSaving(false);
    }
  };

  const duplicate = async (t) => {
    try {
      const base = t.base || "standard";
      await axios.post("/api/print-templates", {
        name: `${t.name} copy`, base,
        options: sanitizeTemplateOptions(base, t.options),
      });
      toast.success(`Duplicated "${t.name}"`);
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not duplicate the template.");
    }
  };

  const remove = async (t) => {
    if (!window.confirm(`Delete custom template "${t.name}"?`)) return;
    try {
      await axios.delete(`/api/print-templates/${encodeURIComponent(t.id)}`);
      toast.success(`Deleted "${t.name}"`);
      if (selectedId === t.id) onSelect(t.base || "standard");
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not delete the template.");
    }
  };

  // Create/clone starts from the base design's own defaults.
  const openCreate = (base = selectedId && !String(selectedId).startsWith("custom:") ? selectedId : "standard") =>
    setEditor({ name: "", base, options: defaultOptionsForBase(base) });

  return (
    <div data-testid="print-template-gallery">
      <div className="settings-template-grid">
        {templates.map((template) => {
          const isSelected = selectedId === template.id;
          return (
            <div
              key={template.id}
              role="button"
              tabIndex={0}
              aria-pressed={isSelected}
              className={`settings-template ${isSelected ? "is-active" : ""}`}
              onClick={() => !disableInputs && onSelect(template.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (!disableInputs) onSelect(template.id); }
              }}
            >
              {isSelected && (
                <span className="settings-template-badge" aria-hidden="true">
                  <svg fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="3" d="M5 13l4 4L19 7" />
                  </svg>
                </span>
              )}
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onPreview?.(template, type); }}
                className="settings-template-preview-btn"
                title="Preview template"
                aria-label={`Preview ${template.name} template`}
              >
                <svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
                </svg>
              </button>
              <span className="settings-template-preview">
                {template.custom ? (
                  <MiniPreview template={template} />
                ) : (
                  <SignedPrintPreviewFrame
                    path={`/print/${type}-preview/${template.id}`}
                    sandbox="allow-same-origin allow-scripts"
                    scrolling="no"
                    className="border-0 pointer-events-none"
                    title={`${template.name} Thumbnail`}
                  />
                )}
              </span>
              <span className="min-w-0">
                <span className="settings-option-title block">
                  {template.name}{template.custom ? " · Custom" : ""}
                </span>
                <span className="settings-option-tagline block">{template.description}</span>
              </span>
              <div className="flex flex-wrap gap-1.5" onClick={(e) => e.stopPropagation()}>
                <button
                  type="button"
                  disabled={disableInputs}
                  onClick={() => onSelect(template.id)}
                  className={`products-action flex-1 ${isSelected ? "products-action-primary theme-btn-primary" : "theme-btn-secondary"}`}
                >
                  {isSelected ? "Default ✓" : "Set as default"}
                </button>
                {template.custom ? (
                  <>
                    <button type="button" disabled={disableInputs} className="products-action theme-btn-secondary"
                      onClick={() => setEditor({ id: template.id, name: template.name, base: template.base, options: sanitizeTemplateOptions(template.base, template.options) })}>
                      Edit
                    </button>
                    <button type="button" disabled={disableInputs} className="products-action theme-btn-secondary"
                      onClick={() => duplicate(template)}>Duplicate</button>
                    <button type="button" disabled={disableInputs} className="products-action theme-btn-secondary"
                      onClick={() => remove(template)}>Delete</button>
                  </>
                ) : (
                  <button type="button" disabled={disableInputs} className="products-action theme-btn-secondary"
                    title={`Create a custom template based on ${template.name}`}
                    onClick={() => openCreate(template.id)}>
                    Clone
                  </button>
                )}
              </div>
            </div>
          );
        })}

        <button
          type="button"
          disabled={disableInputs}
          onClick={() => openCreate()}
          className="settings-template"
          style={{ placeItems: "center", textAlign: "center", minHeight: 220 }}
        >
          <span style={{ fontSize: 34, lineHeight: 1 }} aria-hidden="true">+</span>
          <span className="settings-option-title block">Create New Template</span>
          <span className="settings-option-tagline block">
            Clone a built-in layout and tune logo, columns, density and footer.
          </span>
        </button>
      </div>
      {loading && <p className="settings-hint">Loading custom templates…</p>}

      {editor && (
        <div className="settings-modal" role="dialog" aria-modal="true" aria-label="Custom print template editor"
          onClick={(e) => { if (e.target === e.currentTarget) setEditor(null); }}>
          <div className="settings-modal-card settings-modal-card-lg">
            <div className="settings-modal-heading">
              <div className="min-w-0">
                <h3 className="settings-block-title">{editor.id ? "Edit" : "Create"} Custom Template</h3>
                <p className="settings-block-note">Based on a built-in layout; options apply on top of it.</p>
              </div>
              <button type="button" onClick={() => setEditor(null)} className="products-action"
                style={{ marginLeft: "auto" }} aria-label="Close template editor">✕</button>
            </div>
            <div className="settings-body" style={{ display: "grid", gap: 14 }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 220px", gap: 16, alignItems: "start" }}>
                <div style={{ display: "grid", gap: 12 }}>
                  <label className="settings-field">
                    <span className="settings-label">Template name</span>
                    <input value={editor.name} autoFocus maxLength={60} placeholder="e.g. City Pharmacy Compact"
                      onChange={(e) => setEditor({ ...editor, name: e.target.value })} />
                  </label>
                  <label className="settings-field">
                    <span className="settings-label">Base layout</span>
                    <select value={editor.base} onChange={(e) => setEditor({ ...editor, base: e.target.value, options: sanitizeTemplateOptions(e.target.value, editor.options) })}>
                      {BUILTIN_TEMPLATES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                    </select>
                  </label>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                    {TEMPLATE_OPTION_SELECTS.map(([key, label, values]) => (
                      <label key={key} className="settings-field">
                        <span className="settings-label">{label}</span>
                        <select value={editor.options[key]}
                          onChange={(e) => setEditor({ ...editor, options: { ...editor.options, [key]: e.target.value } })}>
                          {values.map(([v, friendly]) => <option key={v} value={v}>{friendly}</option>)}
                        </select>
                      </label>
                    ))}
                  </div>
                  <label className="settings-field">
                    <span className="settings-label">Footer note</span>
                    <input value={editor.options.footerNote || ""} maxLength={200} placeholder="Thank you for shopping with us"
                      onChange={(e) => setEditor({ ...editor, options: { ...editor.options, footerNote: e.target.value } })} />
                  </label>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    {TOGGLES.map(([key, label]) => (
                      <label key={key} className="flex items-center gap-2.5 cursor-pointer text-sm">
                        <input type="checkbox" className="w-4 h-4 rounded accent-blue-600"
                          checked={Boolean(editor.options[key])}
                          onChange={(e) => setEditor({ ...editor, options: { ...editor.options, [key]: e.target.checked } })} />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div style={{ border: "1px solid var(--workspace-border, #e2e8f0)", borderRadius: 14, overflow: "hidden", height: 300 }}>
                  <MiniPreview template={editor} />
                </div>
              </div>
            </div>
            <div className="settings-modal-footer">
              <span />
              <div className="flex flex-wrap gap-2">
                <button type="button" className="products-action theme-btn-tertiary" onClick={() => setEditor(null)}>Cancel</button>
                <button type="button" disabled={saving} onClick={saveEditor}
                  className="products-action products-action-primary theme-btn-primary">
                  {saving ? "Saving…" : editor.id ? "Save template" : "Create template"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
