// Single source of truth for keyboard shortcuts (audit 2026-12-17).
//
// Rules enforced here:
//  * Every Alt shortcut also works with Ctrl (Cmd on macOS), and the
//    guide shows both — EXCEPT where Ctrl+key is reserved by the
//    browser/OS or already means something destructive (ctrlVariant:
//    "reserved"): Ctrl+W close tab, Ctrl+T new tab, Ctrl+1/2 switch
//    tab, Ctrl+P print (Alt+P is product search). Those keep their
//    native meaning; in the Electron shell close/reload/back are
//    dirty-guarded instead (see DirtyFormGuardContext + main.cjs).
//    Ctrl+N / Ctrl+H work in the Electron shell; a plain browser
//    reserves them (new window / history) and never delivers them.
//  * Ctrl+A / Ctrl+C variants only fire when NOT typing (ctrlVariant:
//    "not-typing") so select-all and copy keep working in fields.
//  * One owner per combo per scope. Contextual scopes (invoice form,
//    list page, POS, drafts modal) may reuse a combo only with the
//    same meaning family (Alt+S = save, Alt+N = new) and must stop
//    propagation so a global handler never double-fires.
//  * The shortcuts guide is GENERATED from this registry — if a key
//    is not listed here with a real handler, it is not in the guide.
//
// Entry shape: { id, keys: [display…], combo, scope, category, label,
// description, badge?, whileTyping? }
// combo: { alt?, ctrlOrMeta?, shift?, key } — key is matched against
// e.key (lower-cased) or e.code for digits/slash.

export const SHORTCUT_CATEGORIES = [
  { id: "global", name: "Global & Navigation", description: "Available from anywhere in the application, including the fullscreen POS" },
  { id: "invoicing", name: "Invoicing & Fast Billing", description: "On sale/purchase invoice screens and the POS" },
  { id: "forms", name: "Forms, Lists & Dialogs", description: "Plain forms, list pages, grids and modals" },
];

export const SHORTCUTS = [
  // ---- Global (owner: components/GlobalShortcuts.jsx) ----
  { id: "page-search", keys: ["Alt", "K"], combo: { alt: true, key: "k" }, scope: "global", category: "global", label: "Go to Page (Quick Navigation)", description: "Search available pages and jump between modules with arrow keys and Enter", badge: "Everywhere", whileTyping: true },
  { id: "product-search", ctrlVariant: "reserved", ctrlNote: "Ctrl+P prints — product search is Alt+P only",  keys: ["Alt", "P"], combo: { alt: true, key: "p" }, scope: "global", category: "global", label: "Product Catalog Search", description: "Instant product lookup by name across the entire software. Alt+P never prints — printing is Ctrl+P / Cmd+P", badge: "Everywhere", whileTyping: true },
  { id: "guide-bot", keys: ["Alt", "G"], combo: { alt: true, key: "g" }, scope: "global", category: "global", label: "Karobar Screen Guide Bot (EN / اردو)", description: "Open the screen-aware bilingual assistant that explains the active page in English and Urdu", badge: "Everywhere", whileTyping: true },
  { id: "shortcuts-guide", keys: ["?"], combo: { key: "?" }, scope: "global", category: "global", label: "Keyboard Shortcuts Guide", description: "Open this keyboard shortcuts quick reference (when not typing)", badge: "Everywhere" },
  { id: "sidebar-filter", keys: ["/"], altKeys: ["Alt", "/"], combo: { key: "/" }, modifierVariant: true, scope: "global", category: "global", label: "Filter Sidebar Menu", description: "Reveal the navigation dock if needed and focus the menu filter (when not typing)", badge: "Everywhere" },
  { id: "new-purchase", ctrlVariant: "reserved", ctrlNote: "Ctrl+1 switches tabs in the browser/Electron shell",  keys: ["Alt", "1"], combo: { alt: true, key: "1" }, scope: "global", category: "global", label: "New Purchase Invoice", description: "Open a new purchase invoice creation screen in a new tab", whileTyping: true },
  { id: "new-retail-sale", ctrlVariant: "reserved", ctrlNote: "Ctrl+2 switches tabs in the browser/Electron shell",  keys: ["Alt", "2"], combo: { alt: true, key: "2" }, scope: "global", category: "global", label: "New Retail Sale Invoice", description: "Open high-speed Retail POS sale invoice in a new tab", whileTyping: true },
  { id: "new-wholesale-sale", ctrlVariant: "reserved", ctrlNote: "Ctrl+W closes the tab/window (dirty-guarded in Electron)",  keys: ["Alt", "W"], combo: { alt: true, key: "w" }, scope: "global", category: "global", label: "New Wholesale Sale Invoice", description: "Open B2B wholesale sale invoice in a new tab. This is Alt+W — Ctrl+W still closes the tab", whileTyping: true },
  { id: "cash-drawer", keys: ["Alt", "D"], combo: { alt: true, key: "d" }, scope: "global", category: "global", label: "Cash Drawer Shift Register", description: "Open cash drawer shift status, cash in/out, and float reconciliation. Alt+D is only the drawer — held drafts are Alt+H", whileTyping: true },
  { id: "accounts", ctrlVariant: "not-typing", ctrlNote: "Ctrl+A only when not typing (select-all in fields)",  keys: ["Alt", "A"], combo: { alt: true, key: "a" }, scope: "global", category: "global", label: "Financial Accounts Register", description: "View liquid balances across all Pakistani banks, wallets, and cash in drawer", whileTyping: true },
  { id: "upload-inbox", keys: ["Alt", "I"], combo: { alt: true, key: "i" }, scope: "global", category: "global", label: "Upload Inbox (Phone Upload)", description: "Open the Upload Inbox in a new tab to approve documents sent from a connected phone (Alt+I or Ctrl+I, when not typing)" },
  { id: "print", ctrlNote: "Alt+P is product search, so print is Ctrl+P / Cmd+P only",  keys: ["Ctrl", "P"], altKeys: ["Cmd", "P"], combo: { ctrlOrMeta: true, key: "p" }, scope: "global", category: "global", label: "Print Current Document", description: "Open the print preview popup for the document on screen; Enter there prints directly, Esc closes", badge: "Everywhere", whileTyping: true },

  // ---- Invoicing (owners: invoice forms / useInvoiceDraft / POS) ----
  { id: "save-invoice", keys: ["Alt", "S"], combo: { alt: true, key: "s" }, scope: "invoice-form", category: "invoicing", label: "Save / Finalize Invoice", description: "Submit and complete the current sale/purchase invoice. Alt+S saves — it does not focus the supplier/customer search", badge: "Fast Checkout", whileTyping: true },
  { id: "hold-invoice", ctrlNote: "Ctrl+H works in the desktop app; browsers reserve it for History",  keys: ["Alt", "H"], combo: { alt: true, key: "h" }, scope: "invoice-form", category: "invoicing", label: "Hold Invoice / Held Drafts", description: "Hold the current invoice for the next customer; on invoice lists Alt+H opens the held drafts", whileTyping: true },
  { id: "invoice-type-toggle", ctrlVariant: "reserved", ctrlNote: "Ctrl+T opens a new tab",  keys: ["Alt", "T"], combo: { alt: true, key: "t" }, scope: "purchase-form", category: "invoicing", label: "Toggle Debit / Credit (Purchase)", description: "Switch the purchase invoice between Debit (cash) and Credit (udhar)", whileTyping: true },
  { id: "invoice-credit", ctrlVariant: "not-typing", ctrlNote: "Ctrl+C only when not typing (copy in fields)",  keys: ["Alt", "C"], combo: { alt: true, key: "c" }, scope: "purchase-form", category: "invoicing", label: "Credit / Udhar (Purchase)", description: "Set the purchase invoice to Credit so it posts to the supplier ledger", whileTyping: true },
  { id: "pos-complete", keys: ["F4"], altKeys: ["Alt", "S"], combo: { key: "f4" }, scope: "pos", category: "invoicing", label: "Complete Sale (POS)", description: "Finalize the POS cart (F4 or Alt+S on the Barcode POS)", whileTyping: true },
  { id: "pos-exact-cash", ctrlVariant: "not-typing", ctrlNote: "Ctrl+C only when not typing (copy in fields)",  keys: ["Alt", "C"], combo: { alt: true, key: "c" }, scope: "pos", category: "invoicing", label: "Exact Cash (POS)", description: "Fill the exact cash amount on the Barcode POS", whileTyping: true },
  { id: "pos-barcode", keys: ["F2"], combo: { key: "f2" }, scope: "pos", category: "invoicing", label: "Manual Barcode Entry (POS)", description: "Focus the manual barcode field on the Barcode POS", whileTyping: true },
  { id: "pos-product-search", keys: ["F3"], combo: { key: "f3" }, scope: "pos", category: "invoicing", label: "Product Search (POS)", description: "Open the POS product search picker", whileTyping: true },
  { id: "pos-park", keys: ["F8"], combo: { key: "f8" }, scope: "pos", category: "invoicing", label: "Park Cart (POS)", description: "Park the current POS cart and start a fresh one", whileTyping: true },
  { id: "drafts-new-blank", ctrlNote: "Ctrl+N works in the desktop app (dirty-guarded); browsers reserve it for a new window",  keys: ["Alt", "N"], combo: { alt: true, key: "n" }, scope: "drafts-modal", category: "invoicing", label: "New Blank Invoice (Held Drafts)", description: "Inside the Held Drafts dialog only: start a fresh blank invoice. Alt+N never adds a row and never blanks a bill from the form", whileTyping: true },

  // ---- Forms & lists ----
  { id: "save-form", keys: ["Alt", "S"], combo: { alt: true, key: "s" }, scope: "plain-form", category: "forms", label: "Save Form", description: "Save the current form (Settings, Product, Customer, ledger entry and similar plain forms)", whileTyping: true },
  { id: "settings-search", keys: ["Alt", "F"], altKeys: ["Ctrl", "F"], combo: { alt: true, key: "f" }, scope: "plain-form", category: "forms", label: "Search Settings", description: "On the Settings page, Alt+F or Ctrl+F jumps to the search bar and finds any setting by name (printer, tax, WhatsApp, backup…); arrows + Enter open it", whileTyping: true },
  { id: "new-record", ctrlNote: "Ctrl+N works in the desktop app (dirty-guarded); browsers reserve it for a new window",  keys: ["Alt", "N"], combo: { alt: true, key: "n" }, scope: "list", category: "forms", label: "New Record (List Pages)", description: "On a list page, open the create screen for that module (products, customers, invoices…)", whileTyping: false },
  { id: "form-arrows", keys: ["↑", "↓"], combo: { key: "arrowdown" }, scope: "plain-form", category: "forms", label: "Move Between Form Fields", description: "In plain forms and invoice headers, ↑/↓ move to the previous/next field. Textareas, selects and search pickers keep their own arrow behaviour" },
  { id: "grid-arrows", keys: ["↑", "↓"], combo: { key: "arrowup" }, scope: "grid", category: "forms", label: "Navigate Rows & Dropdowns", description: "Move selection highlight up or down in product search, invoice grids and menus" },
  { id: "tab-arrows", keys: ["←", "→"], combo: { key: "arrowleft" }, scope: "tablist", category: "forms", label: "Move Between Tabs", description: "In a tab bar, ←/→ (and Home/End) move between tabs; the tab bar is one Tab stop" },
  { id: "sidebar-arrows", keys: ["↑", "↓"], combo: { key: "arrowdown" }, scope: "sidebar", category: "forms", label: "Navigate Sidebar Menu", description: "The sidebar menu is one Tab stop; ↑/↓ move through sections and pages, → reaches the star/quick-create actions, ← returns" },
  { id: "confirm", keys: ["Enter"], combo: { key: "enter" }, scope: "grid", category: "forms", label: "Confirm / Next Field", description: "Pick the highlighted search result or advance to the next entry field" },
  { id: "close", keys: ["Esc"], combo: { key: "escape" }, scope: "modal", category: "forms", label: "Close Modal / Cancel", description: "Dismiss the open modal or dropdown; focus returns to where you were", badge: "Dismiss" },
  { id: "cycle", keys: ["Tab"], altKeys: ["Shift", "Tab"], combo: { key: "tab" }, scope: "modal", category: "forms", label: "Cycle Fields", description: "Move keyboard focus sequentially; inside a modal Tab stays inside the modal" },
];

export function isEditableTarget(el) {
  if (!el || !el.tagName) return false;
  const tag = String(el.tagName).toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || Boolean(el.isContentEditable);
}

function comboKeyOf(e) {
  const key = String(e?.key || "").toLowerCase();
  if (key) return key;
  return "";
}

// True when the event carries exactly one shortcut modifier: Alt, or
// Ctrl/Cmd. Contextual handlers (invoice forms, list pages, modals)
// use this so every Alt+key also works as Ctrl+key. Pass
// { notTyping: true } for Ctrl+A/C-style keys that must keep their
// native meaning inside fields (the Alt variant still fires).
export function hasShortcutModifier(e, { notTyping = false } = {}) {
  if (!e || e.shiftKey) return false;
  // Ctrl/Cmd+L is the browser address bar — never capture it.
  // (Alt+L still works as an app shortcut.)
  if ((e.ctrlKey || e.metaKey) && !e.altKey
    && (String(e.key || "").toLowerCase() === "l" || e.code === "KeyL")) return false;
  if (e.altKey && !e.ctrlKey && !e.metaKey) return true;
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (notTyping && isEditableTarget(e.target)) return false;
    return true;
  }
  return false;
}

export function isAltOrCtrlKey(e, key, opts) {
  return (
    hasShortcutModifier(e, opts) &&
    (String(e.key || "").toLowerCase() === String(key).toLowerCase() ||
      (String(key).length === 1 && e.code === `Key${String(key).toUpperCase()}`))
  );
}

export function matchesCombo(e, combo, entry = null) {
  if (!e || !combo) return false;
  const key = comboKeyOf(e);
  const code = String(e.code || "");
  const keyMatches =
    key === combo.key ||
    (combo.key === "1" && (code === "Digit1" || code === "Numpad1")) ||
    (combo.key === "2" && (code === "Digit2" || code === "Numpad2")) ||
    (combo.key === "/" && code === "Slash" && !e.shiftKey) ||
    (combo.key === "?" && code === "Slash" && e.shiftKey) ||
    (combo.key.length === 1 && code === `Key${combo.key.toUpperCase()}`);
  if (!keyMatches) return false;
  if (combo.alt) {
    // Alt+key, plus Ctrl/Cmd+key unless reserved / typing-guarded.
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      // ok
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (combo.key === "l") return false; // Ctrl+L = address bar
      if (entry?.ctrlVariant === "reserved") return false;
      if (entry?.ctrlVariant === "not-typing" && isEditableTarget(e.target)) return false;
    } else {
      return false;
    }
  } else if (combo.ctrlOrMeta) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
  } else if (entry?.modifierVariant) {
    // Plain key that also accepts Alt/Ctrl (sidebar filter "/").
    if (e.shiftKey) return false;
  } else if (e.altKey || e.ctrlKey || e.metaKey) {
    return false;
  }
  if (combo.shift && !e.shiftKey) return false;
  return true;
}

export function shortcutById(id) {
  return SHORTCUTS.find((s) => s.id === id) || null;
}

export function matchesShortcut(e, id) {
  const entry = shortcutById(id);
  return entry ? matchesCombo(e, entry.combo, entry) : false;
}

// Resolve a keydown to the single GLOBAL shortcut that owns it, or null.
// Typing guard: plain-key globals (?, /) never fire while typing; Alt
// globals fire everywhere (they cannot be typed text). Ctrl/Cmd combos
// are never resolved here — Ctrl+P is owned by the print popup and
// Ctrl+W/1/2 keep their native tab meaning.
export function resolveGlobalShortcut(e) {
  if (!e || e.defaultPrevented) return null;
  const typing = isEditableTarget(e.target);
  for (const entry of SHORTCUTS) {
    if (entry.scope !== "global" || entry.id === "print") continue;
    if (typing && !entry.whileTyping) continue;
    if (matchesCombo(e, entry.combo, entry)) return entry;
  }
  return null;
}

// Guide data generated from the registry — the modal renders this, so
// the guide can never describe a key that has no registry entry.
// Every Alt shortcut lists its Ctrl twin ("or Ctrl+K"); reserved
// Ctrl combos list the reason instead of pretending they work.
export function guideCategories() {
  return SHORTCUT_CATEGORIES.map((cat) => ({
    ...cat,
    shortcuts: SHORTCUTS.filter((s) => s.category === cat.id).map((s) => {
      let altKeys = s.altKeys;
      if (!altKeys && s.combo.alt && s.ctrlVariant !== "reserved") {
        altKeys = ["Ctrl", ...s.keys.slice(1)];
      }
      const description = s.ctrlNote
        ? `${s.description} (${s.ctrlNote}.)`
        : s.description;
      return {
        id: s.id,
        keys: s.keys,
        altKeys,
        label: s.label,
        description,
        badge: s.badge,
      };
    }),
  })).filter((cat) => cat.shortcuts.length > 0);
}

// Collision check used by tests: within one scope a combo has one owner.
export function findShortcutCollisions(entries = SHORTCUTS) {
  const seen = new Map();
  const collisions = [];
  for (const entry of entries) {
    const sig = `${entry.scope}|${entry.combo.alt ? "alt+" : ""}${entry.combo.ctrlOrMeta ? "ctrl+" : ""}${entry.combo.key}`;
    if (seen.has(sig)) collisions.push({ sig, first: seen.get(sig), second: entry.id });
    else seen.set(sig, entry.id);
  }
  return collisions;
}
