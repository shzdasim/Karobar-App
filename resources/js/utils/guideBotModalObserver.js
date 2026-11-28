/**
 * Detects whether a known topbar modal (CashDrawerModal or AccountsModal) is open
 * without triggering synchronous layout reflows (never reads document.body.innerText).
 */
export function detectActiveModalKey(doc = typeof document !== "undefined" ? document : null) {
  if (!doc) return null;

  if (doc.querySelector?.("[data-modal='cash-drawer']")) {
    return "cash_drawer";
  }
  if (doc.querySelector?.("[data-modal='accounts']")) {
    return "accounts";
  }

  // Fallback: inspect only open dialog elements' textContent (no layout reflow)
  const dialogs = doc.querySelectorAll?.(
    "[role='dialog']:not(.guide-bot-drawer), dialog[open]:not(.guide-bot-drawer)"
  );
  if (dialogs && dialogs.length > 0) {
    for (const dialog of dialogs) {
      const text = dialog.textContent || "";
      if (text.includes("Cash Register") && text.includes("Detailed Report")) {
        return "cash_drawer";
      }
      if (text.includes("Financial Accounts") && text.includes("Transfer Funds")) {
        return "accounts";
      }
    }
  }

  return null;
}

/**
 * Observes DOM mutations in document.body with debouncing and emits only when
 * the detected modal key actually changes.
 */
export function observeActiveModalContext({
  doc = typeof document !== "undefined" ? document : null,
  MutationObserverCtor = typeof MutationObserver !== "undefined" ? MutationObserver : null,
  debounceMs = 120,
  onChange,
}) {
  if (!doc || !onChange) return () => {};

  let lastKey;
  let hasEmitted = false;
  let debounceTimer = null;

  const evaluate = () => {
    const nextKey = detectActiveModalKey(doc);
    if (!hasEmitted || nextKey !== lastKey) {
      hasEmitted = true;
      lastKey = nextKey;
      onChange(nextKey);
    }
  };

  evaluate();

  let observer = null;
  if (MutationObserverCtor && doc.body) {
    observer = new MutationObserverCtor(() => {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
      }
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        evaluate();
      }, debounceMs);
    });

    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-modal", "open"],
    });
  }

  return () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (observer) {
      observer.disconnect();
      observer = null;
    }
  };
}
