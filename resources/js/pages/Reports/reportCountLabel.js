// Truthful report count/subtitle label (2026-12-17 audit): reports load
// on demand, so before the first successful load a count of 0 is a lie,
// and a failed load must not read as an empty report either. Callers pass
// the real (server-total) label only once hasLoaded is true.
export function reportCountLabel({ loading, loadError, hasLoaded, label }) {
  if (loading && !hasLoaded) return "Loading…";
  if (hasLoaded) return label;
  if (loadError) return "Failed to load — click Load Report to retry";
  return "Not loaded yet — click Load Report";
}
