import { useEffect, useState } from "react";

// Debounce a fast-changing value (search boxes) so each keystroke does
// not refetch from the server (audit 2026-12-17: Refills/Insurance
// search refetch storms). The input itself stays bound to the raw
// value; only the fetch-driving value lags by `delay` ms.
export default function useDebouncedValue(value, delay = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(t);
  }, [value, delay]);
  return debounced;
}
