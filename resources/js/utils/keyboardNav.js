// Pure keyboard-navigation primitives shared by forms, tablists,
// the sidebar and modals (audit 2026-12-17). Kept DOM-light and
// dependency-free so behavioural tests can drive them with fake
// elements — no jsdom in this repo's harness.

export const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]';

function isVisible(el) {
  if (!el) return false;
  if (el.hidden) return false;
  if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") return false;
  if (typeof el.closest === "function" && el.closest("[inert]")) return false;
  // offsetParent is null for display:none (and position:fixed in some
  // browsers — only trust it when layout info exists at all).
  if (typeof el.getBoundingClientRect === "function") {
    const r = el.getBoundingClientRect();
    if (r && r.width === 0 && r.height === 0) return false;
  }
  return true;
}

export function focusableWithin(container) {
  if (!container || typeof container.querySelectorAll !== "function") return [];
  return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter(isVisible);
}

export function focusElement(el) {
  if (!el || typeof el.focus !== "function") return false;
  el.focus({ preventScroll: false });
  if (typeof el.scrollIntoView === "function") {
    el.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return true;
}

// ---- Plain-form arrow navigation -------------------------------------
// ↑/↓ move between fields. Deliberately NOT hijacked:
//  * textarea (multi-line caret movement) and contenteditable
//  * native select (arrows change the value)
//  * search pickers / comboboxes / react-select (arrows move the
//    highlighted option) — detected via role/aria-expanded/classes
//  * radio groups (native arrow behaviour), range/number spinners
//    keep ↑/↓ for value stepping? Number inputs: counter staff expect
//    field-to-field movement more than stepping; but stepping is the
//    native meaning, so leave number/range alone too.
const ARROW_OWNING_TYPES = new Set(["textarea", "select", "radio", "range", "file", "color"]);

export function targetOwnsArrows(el) {
  if (!el || !el.tagName) return false;
  const tag = String(el.tagName).toLowerCase();
  if (tag === "textarea" || tag === "select") return true;
  if (el.isContentEditable) return true;
  const type = String(el.type || "").toLowerCase();
  if (ARROW_OWNING_TYPES.has(type)) return true;
  if (typeof el.getAttribute === "function") {
    const role = el.getAttribute("role");
    if (role === "combobox" || role === "listbox" || role === "searchbox" && el.getAttribute("aria-expanded") !== null) return true;
    if (el.getAttribute("aria-expanded") === "true") return true;
    if (el.getAttribute("data-picker") !== null && el.getAttribute("data-picker") !== undefined) return true;
  }
  if (typeof el.closest === "function") {
    // react-select and our picker popovers own ↑/↓ while open/focused.
    if (el.closest(".react-select__control, [data-picker], [role='listbox'], [role='combobox']")) return true;
  }
  return false;
}

export function formFieldsWithin(container) {
  return focusableWithin(container).filter((el) => {
    const tag = String(el.tagName || "").toLowerCase();
    // Buttons are reachable by Tab/Enter; arrows step field-to-field
    // and land on the submit button at the end only if it is the
    // container's primary action marked data-form-arrow-stop.
    if (tag === "button" || tag === "a") {
      return typeof el.getAttribute === "function" && el.getAttribute("data-form-arrow-stop") !== null;
    }
    return true;
  });
}

// Returns true when the key was handled (caller preventDefaults via us).
export function handleFormArrowKey(e, container) {
  if (!e || e.defaultPrevented) return false; // grid/picker already handled it
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return false;
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
  if (!container || !e.target) return false;
  if (typeof container.contains === "function" && !container.contains(e.target)) return false;
  if (targetOwnsArrows(e.target)) return false;
  // Inside a modal, arrows stay inside that modal.
  const dialog = typeof e.target.closest === "function"
    ? e.target.closest('[role="dialog"][aria-modal="true"]')
    : null;
  const fields = formFieldsWithin(dialog || container);
  const idx = fields.indexOf(e.target);
  if (idx === -1) return false;
  const next = fields[idx + (e.key === "ArrowDown" ? 1 : -1)];
  if (!next) return false; // at the edge: let the key do its native thing
  e.preventDefault();
  focusElement(next);
  if (typeof next.select === "function" && String(next.tagName).toLowerCase() === "input") {
    try { next.select(); } catch { /* date/number inputs may throw */ }
  }
  return true;
}

// ---- Roving tabindex (tabs / sidebar / dock) --------------------------
export function rovingNextIndex(key, index, length, orientation = "horizontal") {
  if (!length) return -1;
  const forward = orientation === "vertical" ? "ArrowDown" : "ArrowRight";
  const backward = orientation === "vertical" ? "ArrowUp" : "ArrowLeft";
  if (key === "Home") return 0;
  if (key === "End") return length - 1;
  if (key === forward) return index < 0 ? 0 : (index + 1) % length;
  if (key === backward) return index < 0 ? length - 1 : (index - 1 + length) % length;
  return -1;
}

// items: element-like array. Activates (clicks) the newly focused tab
// when activate=true (tab pattern: selection follows focus).
export function handleRovingKey(e, items, { orientation = "horizontal", activate = false } = {}) {
  if (!e || e.defaultPrevented || !items?.length) return false;
  if (e.altKey || e.ctrlKey || e.metaKey) return false;
  const index = items.indexOf(e.target);
  const next = rovingNextIndex(e.key, index, items.length, orientation);
  if (next === -1) return false;
  e.preventDefault();
  const el = items[next];
  focusElement(el);
  if (activate && typeof el.click === "function") el.click();
  return true;
}

// ---- Modal focus trap --------------------------------------------------
// Tab/Shift+Tab cycle inside the dialog; Esc closes via onClose.
// Returns true when handled.
export function handleModalKey(e, container, { onClose, handleEscape = true } = {}) {
  if (!e || !container) return false;
  if (e.key === "Escape" && handleEscape) {
    // An open picker/combobox inside the modal owns Esc first
    // (closes its dropdown, not the whole dialog).
    if (typeof e.target?.getAttribute === "function" && e.target.getAttribute("aria-expanded") === "true") return false;
    e.preventDefault();
    e.stopPropagation?.();
    onClose?.();
    return true;
  }
  if (e.key !== "Tab") return false;
  const items = focusableWithin(container);
  if (!items.length) {
    e.preventDefault();
    return true;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const active = e.target;
  const inside = items.includes(active) ||
    (typeof container.contains === "function" && active && container.contains(active));
  if (!inside) {
    e.preventDefault();
    focusElement(e.shiftKey ? last : first);
    return true;
  }
  if (e.shiftKey && active === first) {
    e.preventDefault();
    focusElement(last);
    return true;
  }
  if (!e.shiftKey && active === last) {
    e.preventDefault();
    focusElement(first);
    return true;
  }
  return false; // natural Tab inside the dialog
}

export function initialModalFocus(container) {
  if (!container) return false;
  const marked = typeof container.querySelector === "function"
    ? container.querySelector("[data-autofocus], [autofocus]")
    : null;
  if (marked && isVisible(marked)) return focusElement(marked);
  const items = focusableWithin(container);
  // Prefer the first field over a close (×) button.
  const field = items.find((el) => ["input", "select", "textarea"].includes(String(el.tagName).toLowerCase()));
  return focusElement(field || items[0] || container);
}
