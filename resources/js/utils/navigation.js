// navigation.js — shared nav-matching helpers for Karobar.
//
// The menu itself is defined inline in ClassicSidebar.jsx (and the
// Glass dock's More groups in GlassBottomDock.jsx); this module holds
// the matching rules both renderers share so they cannot drift:
//
//   aliases       — extra words the sidebar filter matches
//                   (udhar/khata → Customer Ledger, tankhwah → HR …)
//   activeTabs    — when the current pathname is this item's hub
//                   path, the item is active only for these ?tab=
//                   values (null = no tab, i.e. the hub default), so
//                   split entries on one hub (Prototype 1, Malik
//                   approved 2026-12-17) don't all light up.
//   match         — extra pathname prefixes that activate the item
//                   (legacy routes, create/detail pages).
//   exactExclude / exclude — pathname prefixes that never activate it.

// Pathname part of a nav path ("/finance?tab=accounts" → "/finance").
export function navBasePath(path) {
  return String(path || "").split("?")[0];
}

// Is this nav item the current page? Split hub entries share one
// pathname, so on the hub path itself the ?tab= decides (activeTabs);
// anywhere else the match prefixes (legacy/create/detail routes)
// decide. exactExclude/exclude always wins.
export function isNavItemActive(item, pathname, search = "") {
  if (!item || !pathname) return false;
  const excluded = item.exactExclude || item.exclude;
  if (Array.isArray(excluded) && excluded.some((ex) => pathname === ex || pathname.startsWith(`${ex}/`))) {
    return false;
  }
  const base = navBasePath(item.path);
  if (pathname === base && Array.isArray(item.activeTabs)) {
    const tab = new URLSearchParams(search || "").get("tab");
    return item.activeTabs.includes(tab);
  }
  const prefixes = Array.isArray(item.match) && item.match.length > 0 ? item.match : [base];
  return prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

// Sidebar filter match: name, section name, or any alias
// (udhar/khata/expiry/tankhwah/supplier/wholesale/forecast …).
export function navItemMatchesSearch(item, sectionName, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return true;
  if (item.name.toLowerCase().includes(q)) return true;
  if (sectionName && sectionName.toLowerCase().includes(q)) return true;
  return (item.aliases || []).some((a) => a.toLowerCase().includes(q));
}

// Starred/dock paths saved before the Prototype 1 split pointed at
// merged hub entries; map them to the split entry that now owns the
// hub's default tab so favourites and dock layouts survive.
export const NAV_LEGACY_PATH_ALIASES = {
  "/parties": "/parties?tab=customers",
  "/purchasing": "/purchasing?tab=user-demands",
  "/stock-operations": "/stock-operations?tab=stock-adjustments",
  "/finance": "/finance?tab=payments",
};

export function resolveNavPath(path) {
  return NAV_LEGACY_PATH_ALIASES[path] || path;
}
