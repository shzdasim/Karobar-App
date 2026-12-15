// Per-user Glass bottom-dock customization.
//
// The dock holds at most MAX_DOCK_ITEMS sections (plus the fixed More
// button). Adding beyond the cap returns the last *unpinned* item to
// More ("overflow"); pinned items are never auto-removed, and a pinned
// item cannot be dragged/buttoned back to More until it is unpinned.
export const MAX_DOCK_ITEMS = 10;

export function dockStorageKey(user) {
  const identity = user?.id ?? user?.email ?? "anon";
  return `karobar_glass_dock_custom_v1_${identity}`;
}

const uniqueValid = (values, valid) => {
  const seen = new Set();
  const out = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== "string" || seen.has(value)) continue;
    if (valid && !valid.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
};

function trimOverflow(order, pinned) {
  const next = [...order];
  const pinnedSet = new Set(pinned);
  while (next.length > MAX_DOCK_ITEMS) {
    let index = -1;
    for (let i = next.length - 1; i >= 0; i -= 1) {
      if (!pinnedSet.has(next[i])) { index = i; break; }
    }
    // Everything is pinned: the cap still wins, drop from the end.
    next.splice(index === -1 ? next.length - 1 : index, 1);
  }
  return next;
}

export function sanitizeDockConfig(raw, allPaths, defaultPaths) {
  const valid = new Set(allPaths || []);
  const fallback = uniqueValid(defaultPaths, valid);
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.order)) {
    return { order: fallback, pinned: [] };
  }
  const pinned = uniqueValid(raw.pinned, valid);
  const order = trimOverflow(uniqueValid(raw.order, valid), pinned);
  return {
    order,
    pinned: pinned.filter((path) => order.includes(path)),
  };
}

export function addToDock(config, path, index = Number.POSITIVE_INFINITY) {
  const order = config.order.filter((p) => p !== path);
  const at = Math.max(0, Math.min(Number.isFinite(index) ? index : order.length, order.length));
  order.splice(at, 0, path);
  let overflowed = null;
  if (order.length > MAX_DOCK_ITEMS) {
    const pinned = new Set(config.pinned);
    let removeAt = -1;
    for (let i = order.length - 1; i >= 0; i -= 1) {
      if (order[i] !== path && !pinned.has(order[i])) { removeAt = i; break; }
    }
    if (removeAt === -1) {
      return { ok: false, reason: "full-pinned", config, overflowed: null };
    }
    [overflowed] = order.splice(removeAt, 1);
  }
  return {
    ok: true,
    config: { order, pinned: config.pinned.filter((p) => order.includes(p)) },
    overflowed,
  };
}

export function removeFromDock(config, path) {
  if (config.pinned.includes(path)) {
    return { ok: false, reason: "pinned", config };
  }
  return {
    ok: true,
    config: {
      order: config.order.filter((p) => p !== path),
      pinned: config.pinned.filter((p) => p !== path),
    },
  };
}

export function moveDockItem(config, path, index) {
  const from = config.order.indexOf(path);
  if (from === -1) return { ok: false, reason: "missing", config };
  const order = config.order.filter((p) => p !== path);
  // `index` is measured against the list *with* the item still in it
  // (drop position between rendered items), so adjust when moving right.
  let at = Math.max(0, Math.min(index, config.order.length));
  if (at > from) at -= 1;
  order.splice(at, 0, path);
  return { ok: true, config: { ...config, order } };
}

export function toggleDockPin(config, path) {
  if (!config.order.includes(path)) return { ok: false, reason: "missing", config, pinned: false };
  const pinned = config.pinned.includes(path)
    ? config.pinned.filter((p) => p !== path)
    : [...config.pinned, path];
  return { ok: true, config: { ...config, pinned }, pinned: pinned.includes(path) };
}
