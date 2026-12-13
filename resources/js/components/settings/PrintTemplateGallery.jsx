// Settings > Printer template gallery: built-in + custom template
// cards with live mini previews. Selecting a card saves it as the
// default (thermal_template / a4_template via the parent). Customs are
// managed through /api/print-templates (clone a built-in, edit its
// options, duplicate, delete).
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { ScaledPagePreviewFrame, SignedPrintPreviewFrame } from "@/components/SignedPrintPreview.jsx";
import PrintTemplateBuilder from "@/components/settings/PrintTemplateBuilder.jsx";
import {
  builtinTemplatesForType,
  defaultOptionsForBase,
  defaultTemplateForType,
  isLegacyTemplateId,
  normalizeCustomTemplates,
  sanitizeTemplateOptions,
  templateById,
  templateKindForBase,
} from "@/utils/printTemplates.js";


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

  // 8 thermal / 6 A4 built-ins for this gallery; customs join the
  // gallery their base belongs to (legacy-base customs show in both).
  const builtins = builtinTemplatesForType(type);
  const visibleCustoms = customs.filter((t) => {
    const kind = templateKindForBase(t.base);
    return kind === "legacy" || kind === type;
  });
  // A stored legacy (standard/minimal/detailed/bold) or otherwise
  // unlisted builtin selection still resolves: show it as a selected
  // alias card instead of silently highlighting nothing. Customs are
  // excluded — they may simply not have loaded yet.
  const selectedUnlisted = selectedId
    && !String(selectedId).startsWith("custom:")
    && !builtins.some((t) => t.id === selectedId)
    ? (templateById(selectedId) || {
        id: selectedId, name: String(selectedId),
        description: "Currently selected layout",
      })
    : null;
  const templates = [
    ...(selectedUnlisted ? [{ ...selectedUnlisted, legacy: isLegacyTemplateId(selectedUnlisted.id) }] : []),
    ...builtins,
    ...visibleCustoms,
  ];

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
      const base = t.base || defaultTemplateForType(type);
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
      if (selectedId === t.id) onSelect(t.base || defaultTemplateForType(type));
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Could not delete the template.");
    }
  };

  // Create/clone starts from the base design's own defaults. Clone
  // passes the card's id explicitly (any built-in, incl. legacy); the
  // bare Create button clones the current selection when it belongs
  // to this gallery, else the gallery's default built-in.
  const openCreate = (base) => {
    const fallback = selectedId && !String(selectedId).startsWith("custom:")
      && (builtins.some((t) => t.id === selectedId) || isLegacyTemplateId(selectedId))
      ? selectedId
      : defaultTemplateForType(type);
    const chosen = base || fallback;
    setEditor({ name: "", base: chosen, options: defaultOptionsForBase(chosen) });
  };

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
              <span className="settings-template-preview" style={type === "a4" ? { height: "auto" } : undefined}>
                {type === "a4" ? (
                  <ScaledPagePreviewFrame
                    path={`/print/a4-preview/${template.id}`}
                    title={`${template.name} Thumbnail`}
                  />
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
                  {template.name}{template.custom ? " · Custom" : template.legacy ? " · Legacy" : ""}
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
        <PrintTemplateBuilder editor={editor} setEditor={setEditor}
          onSave={saveEditor} onClose={() => setEditor(null)}
          saving={saving} type={type} />
      )}
    </div>
  );
}
