import { useEffect } from "react";

// Page title that survives DashboardLayout's title effect
// (2026-12-17 audit): the layout maps known routes to titles and
// falls back to "Dashboard" for unmapped ones, and its effect runs
// AFTER the page's own document.title effect (parent effects run
// last), so pages like Home / Personal Use, Add Doctor and Customer
// Details showed a stale "Dashboard" title. This hook sets the title
// and re-asserts it while mounted if the layout overwrites it
// (route change / async app-name load); cleanup disconnects, so the
// next page's title is never fought.
export function usePageTitle(title) {
  useEffect(() => {
    if (!title || typeof document === "undefined") return undefined;
    document.title = title;
    const titleEl = document.querySelector("title");
    if (!titleEl || typeof MutationObserver === "undefined") return undefined;
    const observer = new MutationObserver(() => {
      if (document.title !== title) document.title = title;
    });
    observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [title]);
}
