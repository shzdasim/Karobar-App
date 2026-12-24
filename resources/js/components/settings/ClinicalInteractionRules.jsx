// Editable drug-interaction rules for Clinical Checks (gap #6).
// CRUD against /api/clinical/interaction-rules[/:id]; each rule pairs two
// drug names / salts / classes with a severity and a staff-facing note.
// Rules save immediately (unlike the surrounding settings form, which
// saves on the page Save button) so the list always matches the server.
import { useCallback, useEffect, useState } from "react";
import axios from "axios";
import toast from "react-hot-toast";
import { IconPlus as PlusIcon, IconPencil as PencilSquareIcon, IconTrash as TrashIcon } from "@tabler/icons-react";
import { ClinicalToggle } from "./PharmacyClinicalSetting.jsx";
import {
  INTERACTION_SEVERITIES,
  buildInteractionRulePayload,
  clinicalSeverityMeta,
  interactionRulesFromResponse,
  normalizeInteractionRule,
} from "@/utils/clinicalChecks.js";

const EMPTY_RULE = {
  id: null,
  drug_a: "",
  drug_b: "",
  drug_a_type: "drug",
  drug_b_type: "drug",
  severity: "moderate",
  description: "",
  is_active: true,
};

const inputCls =
  "w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-50";

export default function ClinicalInteractionRules({ disableInputs = false }) {
  const [rules, setRules] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [draft, setDraft] = useState(null); // null = form closed
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const { data } = await axios.get("/api/clinical/interaction-rules");
      setRules(interactionRulesFromResponse(data));
    } catch (err) {
      setLoadError(
        err?.response?.data?.message ||
          "Could not load interaction rules. The clinical checks backend may not be available yet."
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const saveDraft = async () => {
    const rule = normalizeInteractionRule(draft);
    if (!rule.drug_a || !rule.drug_b) {
      toast.error("Enter both medicines / classes for the interaction rule.");
      return;
    }
    if (rule.drug_a.toLowerCase() === rule.drug_b.toLowerCase()) {
      toast.error("The two sides of an interaction rule must be different.");
      return;
    }
    setSaving(true);
    try {
      const payload = buildInteractionRulePayload(rule);
      if (rule.id != null) {
        await axios.put(`/api/clinical/interaction-rules/${rule.id}`, payload);
        toast.success("Interaction rule updated");
      } else {
        await axios.post("/api/clinical/interaction-rules", payload);
        toast.success("Interaction rule added");
      }
      setDraft(null);
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to save interaction rule");
    } finally {
      setSaving(false);
    }
  };

  const toggleRule = async (rule, nextActive) => {
    setBusyId(rule.id);
    // Optimistic: flip locally, roll back if the server refuses.
    setRules((prev) =>
      prev.map((r) => (r.id === rule.id ? { ...r, is_active: nextActive } : r))
    );
    try {
      await axios.put(
        `/api/clinical/interaction-rules/${rule.id}`,
        buildInteractionRulePayload({ ...rule, is_active: nextActive })
      );
    } catch (err) {
      setRules((prev) =>
        prev.map((r) => (r.id === rule.id ? { ...r, is_active: rule.is_active } : r))
      );
      toast.error(err?.response?.data?.message || "Failed to update interaction rule");
    } finally {
      setBusyId(null);
    }
  };

  const deleteRule = async (rule) => {
    if (
      typeof window !== "undefined" &&
      !window.confirm(`Delete the interaction rule "${rule.drug_a} + ${rule.drug_b}"?`)
    ) {
      return;
    }
    setBusyId(rule.id);
    try {
      await axios.delete(`/api/clinical/interaction-rules/${rule.id}`);
      toast.success("Interaction rule deleted");
      if (draft?.id === rule.id) setDraft(null);
      await load();
    } catch (err) {
      toast.error(err?.response?.data?.message || "Failed to delete interaction rule");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div data-settings-section="clinical-interaction-rules" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-bold text-slate-800 dark:text-slate-100">
            Drug Interaction Rules ({rules.length})
          </div>
          <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Pair two medicine names, salts or drug classes (matching the
            product Drug Class). Rules save immediately.
          </div>
        </div>
        <button
          type="button"
          disabled={disableInputs || loading}
          onClick={() => setDraft({ ...EMPTY_RULE })}
          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 cursor-pointer"
        >
          <PlusIcon className="w-3.5 h-3.5" />
          Add Rule
        </button>
      </div>

      <p className="text-[11px] leading-relaxed rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 px-3 py-2">
        Limited coverage — read before relying on this: clinical checks only
        know the rules, drug classes, allergy profiles, ages and pregnancy
        flags entered in this app. This is <strong>not</strong> a complete
        drug-interaction database, and no warning does <strong>not</strong>{" "}
        mean a combination is safe. Keep using your clinical judgement and a
        proper reference.
      </p>

      {loading ? (
        <p className="text-xs text-slate-500 dark:text-slate-400 py-2">
          Loading interaction rules…
        </p>
      ) : loadError ? (
        <div className="flex flex-wrap items-center gap-2 py-1">
          <p className="text-xs text-red-600 dark:text-red-400">{loadError}</p>
          <button
            type="button"
            onClick={load}
            className="px-2.5 py-1 rounded-lg text-xs font-semibold border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 cursor-pointer"
          >
            Retry
          </button>
        </div>
      ) : rules.length === 0 && !draft ? (
        <p className="text-xs text-slate-500 dark:text-slate-400 py-1">
          No interaction rules yet. Add the pairs your pharmacy wants checked
          at sale time — for example Warfarin + NSAID.
        </p>
      ) : (
        <ul className="divide-y divide-slate-200 dark:divide-slate-700/70 rounded-xl border border-slate-200 dark:border-slate-700/80 overflow-hidden">
          {rules.map((rule) => {
            const meta = clinicalSeverityMeta(rule.severity);
            return (
              <li
                key={rule.id ?? `${rule.drug_a}-${rule.drug_b}`}
                className={`px-3 py-2 flex items-center gap-2 bg-white/60 dark:bg-slate-900/40 ${
                  rule.is_active ? "" : "opacity-55"
                }`}
              >
                <span
                  className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-extrabold tracking-wide ${meta.badgeClass}`}
                >
                  {meta.label}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">
                    {rule.drug_a} <span className="text-slate-400 font-semibold">+</span>{" "}
                    {rule.drug_b}
                    {!rule.is_active && (
                      <span className="ml-2 text-[10px] font-bold uppercase text-slate-500">
                        Off
                      </span>
                    )}
                  </div>
                  {rule.description && (
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                      {rule.description}
                    </div>
                  )}
                </div>
                <ClinicalToggle
                  label={`Enable rule ${rule.drug_a} + ${rule.drug_b}`}
                  checked={rule.is_active}
                  disabled={disableInputs || busyId === rule.id}
                  onChange={(val) => toggleRule(rule, Boolean(val))}
                />
                <button
                  type="button"
                  disabled={disableInputs || busyId === rule.id}
                  onClick={() => setDraft({ ...rule })}
                  aria-label={`Edit rule ${rule.drug_a} + ${rule.drug_b}`}
                  className="p-1.5 rounded-lg text-slate-500 hover:text-blue-600 dark:text-slate-400 dark:hover:text-blue-300 disabled:opacity-50 cursor-pointer"
                >
                  <PencilSquareIcon className="w-4 h-4" />
                </button>
                <button
                  type="button"
                  disabled={disableInputs || busyId === rule.id}
                  onClick={() => deleteRule(rule)}
                  aria-label={`Delete rule ${rule.drug_a} + ${rule.drug_b}`}
                  className="p-1.5 rounded-lg text-slate-500 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-300 disabled:opacity-50 cursor-pointer"
                >
                  <TrashIcon className="w-4 h-4" />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {draft && (
        <div className="rounded-xl border border-blue-300 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-950/30 p-3 space-y-2">
          <div className="text-xs font-bold text-slate-800 dark:text-slate-100">
            {draft.id != null ? "Edit interaction rule" : "New interaction rule"}
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] gap-2 items-center">
            <div className="flex gap-1">
              <input
                value={draft.drug_a}
                disabled={disableInputs || saving}
                onChange={(e) => setDraft((d) => ({ ...d, drug_a: e.target.value }))}
                placeholder="Medicine / salt / class A (e.g. Warfarin)"
                aria-label="Interaction rule side A"
                className={inputCls}
              />
              <select value={draft.drug_a_type || "drug"} disabled={disableInputs || saving}
                onChange={(e) => setDraft((d) => ({ ...d, drug_a_type: e.target.value }))}
                aria-label="Interaction rule side A type" className={`${inputCls} w-24 shrink-0`}>
                <option value="drug">Drug</option><option value="class">Class</option>
              </select>
            </div>
            <span className="hidden sm:block text-xs font-bold text-slate-400">+</span>
            <div className="flex gap-1">
              <input
                value={draft.drug_b}
                disabled={disableInputs || saving}
                onChange={(e) => setDraft((d) => ({ ...d, drug_b: e.target.value }))}
                placeholder="Medicine / salt / class B (e.g. NSAID)"
                aria-label="Interaction rule side B"
                className={inputCls}
              />
              <select value={draft.drug_b_type || "drug"} disabled={disableInputs || saving}
                onChange={(e) => setDraft((d) => ({ ...d, drug_b_type: e.target.value }))}
                aria-label="Interaction rule side B type" className={`${inputCls} w-24 shrink-0`}>
                <option value="drug">Drug</option><option value="class">Class</option>
              </select>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-2">
            <select
              value={draft.severity}
              disabled={disableInputs || saving}
              onChange={(e) => setDraft((d) => ({ ...d, severity: e.target.value }))}
              aria-label="Interaction rule severity"
              className={inputCls}
            >
              {INTERACTION_SEVERITIES.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            <input
              value={draft.description}
              disabled={disableInputs || saving}
              onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
              placeholder="What staff should know / do (e.g. Bleeding risk — refer to prescriber)"
              aria-label="Interaction rule description"
              className={inputCls}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              <ClinicalToggle
                label="Rule enabled"
                checked={draft.is_active !== false}
                disabled={disableInputs || saving}
                onChange={(val) => setDraft((d) => ({ ...d, is_active: Boolean(val) }))}
              />
              Rule enabled
            </label>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => setDraft(null)}
                className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-300 dark:border-slate-600 text-slate-700 dark:text-slate-200 disabled:opacity-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={disableInputs || saving}
                onClick={saveDraft}
                className="px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-600 hover:bg-blue-500 text-white disabled:opacity-50 cursor-pointer"
              >
                {saving ? "Saving…" : draft.id != null ? "Save Rule" : "Add Rule"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
