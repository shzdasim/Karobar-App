import { useEffect, useRef } from "react";

// Ledger pages: pop the party search open by itself so the operator can
// start typing the customer/supplier name without clicking first.
// Opens on page load and when returning to the tab/window, but only while
// no party is selected yet. Never steals focus from another open dialog
// or from a field the operator is already typing in. Closing the search
// (Esc / click outside) does not reopen it until the next tab return.
export function shouldAutoOpenLedgerSearch({
  enabled,
  selectedId,
  searchOpen,
  otherModalOpen,
  editingField,
}) {
  return Boolean(
    enabled && !selectedId && !searchOpen && !otherModalOpen && !editingField
  );
}

function isEditingField() {
  if (typeof document === "undefined") return false;
  const el = document.activeElement;
  if (!el || el === document.body) return false;
  const tag = (el.tagName || "").toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable;
}

export default function useAutoOpenLedgerSearch({
  enabled,
  selectedId,
  searchOpen,
  otherModalOpen,
  openSearch,
}) {
  const stateRef = useRef({});
  stateRef.current = { enabled, selectedId, searchOpen, otherModalOpen, openSearch };
  const openedOnLoadRef = useRef(false);

  // Page load: open once as soon as permissions allow viewing the ledger.
  useEffect(() => {
    if (openedOnLoadRef.current || !enabled) return;
    openedOnLoadRef.current = true;
    if (
      shouldAutoOpenLedgerSearch({
        enabled,
        selectedId,
        searchOpen,
        otherModalOpen,
        editingField: isEditingField(),
      })
    ) {
      openSearch();
    }
    // Only the load/enabled transition matters here; closing the search
    // must not retrigger this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  // Tab/window return: if still no party selected, pop search again.
  useEffect(() => {
    const maybeOpen = () => {
      const s = stateRef.current;
      if (typeof document !== "undefined" && document.hidden) return;
      if (
        shouldAutoOpenLedgerSearch({
          enabled: s.enabled,
          selectedId: s.selectedId,
          searchOpen: s.searchOpen,
          otherModalOpen: s.otherModalOpen,
          editingField: isEditingField(),
        })
      ) {
        s.openSearch();
      }
    };
    const onVisibility = () => {
      if (!document.hidden) maybeOpen();
    };
    window.addEventListener("focus", maybeOpen);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", maybeOpen);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
}
