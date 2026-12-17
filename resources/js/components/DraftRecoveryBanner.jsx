// DraftRecoveryBanner — "you left a draft here" strip shown at the top
// of a form when useDirtyFormGuard found a saved draft for it.
// Usage: <DraftRecoveryBanner guard={guard} />
import React from "react";

export default function DraftRecoveryBanner({ guard }) {
  const draft = guard?.recoverableDraft;
  if (!draft) return null;
  const when = draft.savedAt ? new Date(draft.savedAt).toLocaleString() : "";
  return (
    <div
      data-testid="draft-recovery-banner"
      className="mb-4 flex flex-wrap items-center gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
      role="status"
    >
      <span className="font-medium">
        Unsaved draft found{draft.label ? ` for ${draft.label}` : ""}
        {when ? ` (saved ${when})` : ""}.
      </span>
      <span className="opacity-80">Restore it, or discard it and start fresh.</span>
      <span className="ms-auto flex gap-2">
        <button
          type="button"
          data-testid="draft-recovery-restore"
          className="theme-btn theme-btn-primary px-3 py-1.5 rounded-lg text-sm font-medium"
          onClick={guard.restoreDraft}
        >
          Restore draft
        </button>
        <button
          type="button"
          data-testid="draft-recovery-discard"
          className="theme-btn theme-btn-secondary px-3 py-1.5 rounded-lg text-sm font-medium"
          onClick={guard.discardDraft}
        >
          Discard draft
        </button>
      </span>
    </div>
  );
}
