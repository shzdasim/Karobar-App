// Map a desk order request (as returned by GET /api/booker/desk/order-requests/:id)
// to the wholesale-invoice form's `fromOrderRequest` shape.
//
// This mirrors the Purchase Order receive flow: the server-shaped lines travel
// in `location.state` to the invoice form, which normalizes them. The desk API
// returns the lines as `lines` (see bookerOrders.js serializeOrder) — never
// `items` — so the mapping reads `lines` here, in exactly one place.
export function mapOrderLinesToInvoiceItems(lines) {
  return (lines || []).map((it) => {
    const packSize = Number(it.pack_size || 1);
    const packQty = Number(it.pack_quantity || 0);
    const unitQty = Number(it.unit_quantity || 0);
    const packPrice = Number(it.pack_price || 0);
    return {
      product_id: it.product_id,
      product_name: it.product_name || "",
      pack_size: packSize,
      pack_quantity: packQty,
      unit_quantity: unitQty,
      // Total base units — the form's normalizeFormLoaded recomputes this from
      // unit_quantity / pack_quantity x pack_size when it is missing, but the
      // order lines carry no `total_units` field, so compute it explicitly.
      quantity: packQty * packSize + unitQty,
      pack_price: packPrice,
      price: packSize > 0 ? packPrice / packSize : packPrice,
      is_custom_price: Boolean(it.is_custom_price),
    };
  });
}

export function mapDeskOrderToInvoiceRequest(order) {
  return {
    order_request_id: order.id,
    reference: order.reference,
    customer_id: order.shop?.id || order.customer_id,
    customer: order.shop || null,
    // The server field is `delivery_note` (not `notes`).
    notes: order.delivery_note || "",
    items: mapOrderLinesToInvoiceItems(order.lines),
  };
}
