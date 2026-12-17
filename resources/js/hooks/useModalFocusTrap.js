import { useEffect, useRef } from "react";
import { handleModalKey, initialModalFocus } from "@/utils/keyboardNav.js";

// Shared modal behaviour: focus moves into the dialog on open, Tab is
// trapped inside, Esc closes (unless the modal owns a richer Esc, pass
// handleEscape:false), and focus is restored to the opener on close.
//
// Usage: const modalRef = useModalFocusTrap({ isOpen, onClose });
//        <div ref={modalRef} role="dialog" aria-modal="true" tabIndex={-1}>
export default function useModalFocusTrap({ isOpen = true, onClose, handleEscape = true, autoFocus = true } = {}) {
  const ref = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return undefined;
    const previouslyFocused = document.activeElement;
    const node = ref.current;
    let raf = 0;
    if (autoFocus) {
      // Let the modal paint / its own autoFocus settle first; only move
      // focus if it is still outside the dialog.
      raf = requestAnimationFrame(() => {
        if (node && !node.contains(document.activeElement)) {
          initialModalFocus(node);
        }
      });
    }
    const onKeyDown = (e) => {
      // Only the topmost dialog traps: if focus is inside a different
      // (nested) dialog, that dialog's own trap owns the key.
      const activeDialog = document.activeElement?.closest?.('[role="dialog"][aria-modal="true"]');
      if (activeDialog && node && activeDialog !== node && !node.contains(activeDialog)) return;
      handleModalKey(e, node, {
        onClose: () => onCloseRef.current?.(),
        handleEscape,
      });
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKeyDown, true);
      if (
        previouslyFocused &&
        previouslyFocused !== document.body &&
        typeof previouslyFocused.focus === "function" &&
        document.contains(previouslyFocused)
      ) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [isOpen, handleEscape, autoFocus]);

  return ref;
}
