import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateStr(v) {
  if (!v || !DATE_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

export function readReportDateParam(searchParams, key) {
  const v = searchParams.get(key);
  return isValidDateStr(v) ? v : null;
}

/**
 * SQ7-BUG-04: report date range state synced with ?from= & ?to= URL params.
 *
 * - Initialises from the URL when valid params are present, else the page's
 *   existing defaults — so a link/bookmark reproduces the view.
 * - Writes changes back to the URL (replace, no history spam) whenever the
 *   user changes the dates.
 * - Invalid params (wrong shape or impossible calendar dates) are ignored
 *   and the defaults apply.
 *
 * Returns [from, setFrom, to, setTo, hadUrlParams]. Button-driven pages
 * should auto-fetch on mount when hadUrlParams is true, so a shared link
 * loads its data without an extra click.
 */
export function useReportDateParams(defaultFrom, defaultTo) {
  const [searchParams, setSearchParams] = useSearchParams();
  const [from, setFrom] = useState(() => readReportDateParam(searchParams, "from") ?? defaultFrom);
  const [to, setTo] = useState(() => readReportDateParam(searchParams, "to") ?? defaultTo);
  const [hadUrlParams] = useState(
    () =>
      readReportDateParam(searchParams, "from") !== null ||
      readReportDateParam(searchParams, "to") !== null
  );

  useEffect(() => {
    const next = new URLSearchParams(searchParams);
    if (from) next.set("from", from);
    else next.delete("from");
    if (to) next.set("to", to);
    else next.delete("to");
    if (next.toString() !== searchParams.toString()) {
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from, to]);

  return [from, setFrom, to, setTo, hadUrlParams];
}
