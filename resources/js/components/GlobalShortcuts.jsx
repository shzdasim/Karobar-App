// Global shortcut host (audit 2026-12-17).
//
// Mounted once at the app root so global shortcuts work EVERYWHERE,
// including the fullscreen Barcode POS which has no Topbar/sidebar.
// The registry (utils/shortcutRegistry.js) decides which combo owns
// which action; this component is the single handler for the
// scope:"global" entries. Topbar/POS buttons dispatch the open-*
// events below instead of owning their own copies of these modals.
import React, { Suspense, lazy, useEffect, useState } from "react";
import { useAuth } from "@/context/AuthContext.jsx";
import { usePermissions } from "@/api/usePermissions.js";
import { resolveGlobalShortcut } from "@/utils/shortcutRegistry.js";
import {
  useGuideBotOpenState,
  useBottomMascotEnabledState,
} from "./GuideBotTrigger.jsx";
import RoamingCubeCompanion from "./GuideBotCompanion.jsx";

const ProductSearchModal = lazy(() => import("@/components/ProductSearchModal.jsx"));
const PageSearchModal = lazy(() => import("@/components/PageSearchModal.jsx"));
const KeyboardShortcutsModal = lazy(() => import("@/components/KeyboardShortcutsModal.jsx"));
const FeatureGuideBot = lazy(() => import("@/components/FeatureGuideBot.jsx"));
const CashDrawerModal = lazy(() => import("./CashDrawerModal.jsx"));
const AccountsModal = lazy(() => import("./AccountsModal.jsx"));

export const GLOBAL_SHORTCUT_EVENTS = {
  productSearch: "open-product-search",
  pageSearch: "open-page-search",
  shortcuts: "open-shortcuts-modal",
  guideBot: "open-guide-bot",
  toggleGuideBot: "toggle-guide-bot",
  cashDrawer: "open-cash-drawer",
  accounts: "open-accounts-register",
  sidebarFilter: "focus-sidebar-filter",
  drawerUpdated: "cash-drawer-changed",
  accountsUpdated: "accounts-changed",
};

export function dispatchGlobalShortcut(name) {
  window.dispatchEvent(new CustomEvent(name));
}

export default function GlobalShortcuts() {
  const { user } = useAuth();
  const { has } = usePermissions();
  const [productSearchOpen, setProductSearchOpen] = useState(false);
  const [pageSearchOpen, setPageSearchOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [guideBotOpen, setGuideBotOpen] = useGuideBotOpenState();
  const [bottomMascotEnabled] = useBottomMascotEnabledState();
  // Perf Batch 1: the 696 KB FeatureGuideBot chunk loads only on first
  // open; before that only the roaming companion mascot is mounted.
  // Once opened it stays mounted so close animation + spotlight tours
  // behave exactly as before.
  const [guideBotEverOpened, setGuideBotEverOpened] = useState(guideBotOpen);
  useEffect(() => {
    if (guideBotOpen) setGuideBotEverOpened(true);
  }, [guideBotOpen]);

  const canOpenDrawer =
    has("cash-drawer.open") || has("cash-drawer.close") || has("cash-drawer.transaction");

  useEffect(() => {
    if (!user) return undefined;
    const openInNewTab = (path) => window.open(path, "_blank", "noopener,noreferrer");
    const actions = {
      // Alt+K blooms inside the Focus Panel sidebar when the shell
      // is on screen (DashboardLayout opens the dock/drawer and the
      // sidebar captures exact return focus for Esc). Fullscreen
      // screens without a sidebar (Barcode POS) keep the modal.
      "page-search": () => {
        const detail = { handled: false, returnFocus: document.activeElement };
        window.dispatchEvent(new CustomEvent("open-sidebar-bloom", { detail }));
        if (!detail.handled) setPageSearchOpen((v) => !v);
      },
      "product-search": () => setProductSearchOpen((v) => !v),
      "guide-bot": () => setGuideBotOpen((v) => !v),
      "shortcuts-guide": () => setShortcutsOpen(true),
      "sidebar-filter": () =>
        window.dispatchEvent(
          new CustomEvent(GLOBAL_SHORTCUT_EVENTS.sidebarFilter, {
            detail: { returnFocus: document.activeElement },
          })
        ),
      "new-purchase": () => openInNewTab("/purchase-invoices/create"),
      "new-retail-sale": () => openInNewTab("/sale-invoices/create/retail"),
      "new-wholesale-sale": () => openInNewTab("/sale-invoices/create/wholesale"),
      "cash-drawer": () => {
        if (canOpenDrawer) setDrawerOpen((v) => !v);
      },
      accounts: () => setAccountsOpen((v) => !v),
      "upload-inbox": () => openInNewTab("/phone-upload/inbox"),
    };
    const onKeyDown = (e) => {
      const entry = resolveGlobalShortcut(e);
      if (!entry || !actions[entry.id]) return;
      e.preventDefault();
      actions[entry.id]();
    };
    const listeners = [
      [GLOBAL_SHORTCUT_EVENTS.productSearch, () => setProductSearchOpen(true)],
      [GLOBAL_SHORTCUT_EVENTS.pageSearch, () => {
        const detail = { handled: false, returnFocus: document.activeElement };
        window.dispatchEvent(new CustomEvent("open-sidebar-bloom", { detail }));
        if (!detail.handled) setPageSearchOpen(true);
      }],
      [GLOBAL_SHORTCUT_EVENTS.shortcuts, () => setShortcutsOpen(true)],
      [GLOBAL_SHORTCUT_EVENTS.guideBot, () => setGuideBotOpen(true)],
      [GLOBAL_SHORTCUT_EVENTS.toggleGuideBot, () => setGuideBotOpen((v) => !v)],
      [GLOBAL_SHORTCUT_EVENTS.cashDrawer, () => canOpenDrawer && setDrawerOpen(true)],
      [GLOBAL_SHORTCUT_EVENTS.accounts, () => setAccountsOpen(true)],
    ];
    window.addEventListener("keydown", onKeyDown);
    listeners.forEach(([name, fn]) => window.addEventListener(name, fn));
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      listeners.forEach(([name, fn]) => window.removeEventListener(name, fn));
    };
  }, [user, canOpenDrawer, setGuideBotOpen]);

  if (!user) return null;

  return (
    <>
      <Suspense fallback={null}>
        {canOpenDrawer && drawerOpen && (
          <CashDrawerModal
            isOpen={drawerOpen}
            onClose={() => setDrawerOpen(false)}
            onSessionUpdated={() => dispatchGlobalShortcut(GLOBAL_SHORTCUT_EVENTS.drawerUpdated)}
          />
        )}
        {accountsOpen && (
          <AccountsModal
            isOpen={accountsOpen}
            onClose={() => setAccountsOpen(false)}
            onAccountUpdated={() => {
              dispatchGlobalShortcut(GLOBAL_SHORTCUT_EVENTS.accountsUpdated);
              dispatchGlobalShortcut(GLOBAL_SHORTCUT_EVENTS.drawerUpdated);
            }}
            onOpenCashDrawer={() => {
              if (canOpenDrawer) setDrawerOpen(true);
            }}
          />
        )}
        {productSearchOpen && (
          <ProductSearchModal isOpen={productSearchOpen} onClose={() => setProductSearchOpen(false)} />
        )}
        {pageSearchOpen && (
          <PageSearchModal isOpen={pageSearchOpen} onClose={() => setPageSearchOpen(false)} />
        )}
        {shortcutsOpen && (
          <KeyboardShortcutsModal isOpen={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        )}
      </Suspense>
      {!guideBotOpen && bottomMascotEnabled && (
        <RoamingCubeCompanion onOpen={() => setGuideBotOpen(true)} />
      )}
      {(guideBotOpen || guideBotEverOpened) && (
        <Suspense fallback={null}>
          <FeatureGuideBot isOpen={guideBotOpen} onClose={() => setGuideBotOpen(false)} />
        </Suspense>
      )}
    </>
  );
}
