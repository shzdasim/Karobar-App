import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { MoreIcon } from "@/components/ActionIcons.jsx";


/**
 * RowActionsMenu — table-row action declutter.
 *
 * Renders the `primary` actions inline (always visible) and folds every
 * secondary/tertiary action into a single "More actions" menu, so a row
 * shows at most primary + ⋮ instead of a strip of 5-7 icon buttons.
 *
 *   <RowActionsMenu
 *     label="More actions for invoice SI-000001"
 *     primary={<>…visible icon buttons/links…</>}
 *     actions={[
 *       { key: "edit", label: "Edit", icon: <EditIcon … />, href: `/…/edit` },
 *       { key: "history", label: "Audit history", icon: …, onClick: … },
 *       { key: "delete", label: "Delete", icon: …, danger: true, onClick: … },
 *       false, // falsy entries are dropped (permission/status gates)
 *     ]}
 *   />
 *
 * Action shape: { key, label, icon?, href?, onClick?, danger?, disabled?,
 * title?, ariaLabel? }. `href` renders a router Link, otherwise a button.
 * Disabled actions stay visible (with their `title` explaining why) but are
 * skipped by keyboard navigation and cannot be activated.
 *
 * Keyboard (WAI-ARIA menu-button pattern): Enter/Space/↓ on the trigger
 * opens and focuses the first item, ↑ focuses the last; ↑/↓/Home/End move,
 * letter keys type-ahead, Escape closes and refocuses the trigger, Tab
 * closes. The menu is portalled to <body> with fixed positioning so table
 * scroll containers (overflow:auto) and sticky columns never clip it; it
 * flips above the trigger near the viewport bottom and closes on scroll,
 * resize, or an outside pointer-down.
 */
export default function RowActionsMenu({ primary = null, actions = [], label = "More actions", className = "" }) {
  const items = (actions || []).filter(Boolean);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const focusOnOpenRef = useRef(null); // "first" | "last" | null
  const menuId = useId();

  const enabledIndexes = items.map((a, i) => (a.disabled ? -1 : i)).filter((i) => i >= 0);

  const place = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const menuWidth = 224;
    const itemHeight = 40;
    const menuHeight = items.length * itemHeight + 12;
    const below = window.innerHeight - rect.bottom;
    const flipUp = below < menuHeight + 8 && rect.top > menuHeight + 8;
    setPos({
      top: flipUp ? Math.max(8, rect.top - menuHeight - 6) : rect.bottom + 6,
      left: Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8)),
      width: menuWidth,
    });
  }, [items.length]);

  const openMenu = useCallback(
    (focus = "first") => {
      focusOnOpenRef.current = focus;
      place();
      setOpen(true);
    },
    [place]
  );

  const closeMenu = useCallback((refocus = false) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  }, []);

  // Focus the requested item once the portalled menu is in the DOM.
  useEffect(() => {
    if (!open || !focusOnOpenRef.current) return;
    const target = focusOnOpenRef.current === "last" ? enabledIndexes[enabledIndexes.length - 1] : enabledIndexes[0];
    focusOnOpenRef.current = null;
    if (target != null) menuRef.current?.querySelector(`[data-row-action-index="${target}"]`)?.focus();
    // enabledIndexes is derived from items each render; open is the trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return;
      closeMenu(false);
    };
    const onScrollOrResize = () => closeMenu(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, closeMenu]);

  const focusItem = (index) => {
    menuRef.current?.querySelector(`[data-row-action-index="${index}"]`)?.focus();
  };

  const onTriggerKeyDown = (event) => {
    if (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open ? closeMenu(false) : openMenu("first");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openMenu("last");
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      closeMenu(true);
    }
  };

  const onMenuKeyDown = (event) => {
    const current = Number(document.activeElement?.dataset?.rowActionIndex ?? -1);
    const posInEnabled = enabledIndexes.indexOf(current);
    const move = (nextPos) => {
      event.preventDefault();
      const wrapped = (nextPos + enabledIndexes.length) % enabledIndexes.length;
      focusItem(enabledIndexes[wrapped]);
    };
    switch (event.key) {
      case "ArrowDown":
        move(posInEnabled + 1);
        break;
      case "ArrowUp":
        move(posInEnabled - 1);
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move(enabledIndexes.length - 1);
        break;
      case "Escape":
        event.preventDefault();
        closeMenu(true);
        break;
      case "Tab":
        closeMenu(false);
        break;
      default: {
        // Type-ahead: jump to the next enabled item starting with the letter.
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const letter = event.key.toLowerCase();
          const ordered = [...enabledIndexes.slice(posInEnabled + 1), ...enabledIndexes.slice(0, posInEnabled + 1)];
          const hit = ordered.find((i) => String(items[i].label || "").toLowerCase().startsWith(letter));
          if (hit != null) {
            event.preventDefault();
            focusItem(hit);
          }
        }
      }
    }
  };

  return (
    <div className={`row-actions ${className}`.trim()}>
      {primary}
      {items.length > 0 && (
        <button
          ref={triggerRef}
          type="button"
          className="products-row-action row-actions-trigger"
          title={label}
          aria-label={label}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          onClick={() => (open ? closeMenu(false) : openMenu("first"))}
          onKeyDown={onTriggerKeyDown}
        >
          <MoreIcon className="w-4 h-4" aria-hidden="true" />
        </button>
      )}
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label={label}
            className="row-actions-menu"
            style={{ top: pos.top, left: pos.left, width: pos.width }}
            onKeyDown={onMenuKeyDown}
          >
            {items.map((action, index) => {
              const itemClass = `row-actions-item${action.danger ? " row-actions-item-danger" : ""}${
                action.disabled ? " row-actions-item-disabled" : ""
              }`;
              const content = (
                <>
                  {action.icon ? <span className="row-actions-item-icon" aria-hidden="true">{action.icon}</span> : null}
                  <span className="row-actions-item-label">{action.label}</span>
                </>
              );
              if (action.href && !action.disabled) {
                return (
                  <Link
                    key={action.key || action.label}
                    to={action.href}
                    role="menuitem"
                    data-row-action-index={index}
                    className={itemClass}
                    title={action.title}
                    aria-label={action.ariaLabel}
                    onClick={() => closeMenu(false)}
                  >
                    {content}
                  </Link>
                );
              }
              return (
                <button
                  key={action.key || action.label}
                  type="button"
                  role="menuitem"
                  data-row-action-index={index}
                  className={itemClass}
                  title={action.title}
                  aria-label={action.ariaLabel}
                  aria-disabled={action.disabled || undefined}
                  disabled={action.disabled || undefined}
                  onClick={() => {
                    if (action.disabled) return;
                    closeMenu(false);
                    action.onClick?.();
                  }}
                >
                  {content}
                </button>
              );
            })}
          </div>,
          document.body
        )}
    </div>
  );
}
