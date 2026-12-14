// Retail / wholesale channel helpers.
//
// Per-customer price memory is WHOLESALE ONLY (Malik, 2026-12-14): the
// channel-prices endpoint is only ever queried with channel=wholesale
// from the UI, and the retail sale form never fetches or applies it.

export function saleSystemFlags(saleSystem) {
  return {
    hasRetail: saleSystem !== "wholesale",
    hasWholesale: saleSystem === "retail_wholesale" || saleSystem === "wholesale",
    isRetailOnly: saleSystem === "retail",
    isWholesaleOnly: saleSystem === "wholesale",
  };
}

// GET /api/customers/:id/channel-prices?channel=wholesale
//   -> [{ product_id, price, pack_price, discount_percentage, source, updated_at }]
// Returns a map keyed by String(product_id). Tolerates a { data: [...] }
// envelope and skips rows without a usable price.
export function normalizeChannelPrices(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : [];
  const map = {};
  for (const item of list) {
    if (!item || item.product_id == null) continue;
    const price = Number(item.price || 0);
    const packPrice = Number(item.pack_price || 0);
    if (!(price > 0) && !(packPrice > 0)) continue;
    map[String(item.product_id)] = {
      product_id: item.product_id,
      price: price > 0 ? price : null,
      pack_price: packPrice > 0 ? packPrice : null,
      discount_percentage:
        item.discount_percentage == null || item.discount_percentage === ""
          ? null
          : Number(item.discount_percentage),
      source: item.source || "customer",
      updated_at: item.updated_at || null,
    };
  }
  return map;
}

// Resolve a remembered entry to pack + unit prices for a pack size.
// Returns null when the entry carries no usable price.
export function resolveChannelPrice(entry, packSize) {
  if (!entry) return null;
  const ps = Math.max(1, Number(packSize || 1));
  const packPrice = Number(entry.pack_price || 0);
  const unitPrice = Number(entry.price || 0);
  if (packPrice > 0) {
    return {
      pack_price: packPrice,
      price: unitPrice > 0 ? unitPrice : Number((packPrice / ps).toFixed(2)),
    };
  }
  if (unitPrice > 0) {
    return { pack_price: Number((unitPrice * ps).toFixed(2)), price: unitPrice };
  }
  return null;
}

export function hasWholesaleCatalogPrice(product) {
  return (
    Number(product?.whole_sale_pack_price || 0) > 0 ||
    Number(product?.whole_sale_unit_price || 0) > 0
  );
}

// Sale create/update may return channel_warnings:
// [{ product_id, product_name, message }] — flatten to display strings.
export function channelWarningMessages(data) {
  if (!Array.isArray(data?.channel_warnings)) return [];
  return data.channel_warnings
    .map((w) => {
      if (!w) return "";
      if (w.message) return String(w.message);
      return w.product_name ? `${w.product_name}: check the wholesale price.` : "";
    })
    .filter(Boolean);
}
