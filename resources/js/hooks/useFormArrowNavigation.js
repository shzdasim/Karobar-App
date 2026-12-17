import { useCallback, useEffect, useRef } from "react";
import { handleFormArrowKey } from "@/utils/keyboardNav.js";

// Attach the returned ref to a plain form / form-header container:
// ↑/↓ then move field-to-field (see utils/keyboardNav.js for what is
// deliberately not hijacked: textareas, selects, pickers, radios).
export default function useFormArrowNavigation() {
  const nodeRef = useRef(null);
  const handlerRef = useRef(null);

  const ref = useCallback((node) => {
    if (nodeRef.current && handlerRef.current) {
      nodeRef.current.removeEventListener("keydown", handlerRef.current);
    }
    nodeRef.current = node;
    handlerRef.current = null;
    if (node) {
      const handler = (e) => handleFormArrowKey(e, node);
      handlerRef.current = handler;
      node.addEventListener("keydown", handler);
    }
  }, []);

  useEffect(
    () => () => {
      if (nodeRef.current && handlerRef.current) {
        nodeRef.current.removeEventListener("keydown", handlerRef.current);
      }
    },
    []
  );

  return ref;
}
