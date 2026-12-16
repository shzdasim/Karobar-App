package com.citypharmacy.customer.model

/**
 * Quantity-popup rules (Malik, 2026-12-16): tapping Add asks for the
 * quantity first, and the default is the UNIT quantity — not pack —
 * whenever the product sells by unit. Pack is a toggle away.
 */
object QuantitySelection {
    const val MAX_QTY = 999

    /** Unit first; pack only when the product has no unit option. */
    fun defaultOption(product: Product): SellOption? =
        product.sellOptions.firstOrNull { it.kind == "unit" }
            ?: product.sellOptions.firstOrNull()

    fun clampQty(qty: Int): Int = qty.coerceIn(1, MAX_QTY)

    fun lineTotal(option: SellOption, qty: Int): Double =
        option.price * clampQty(qty)

    /** Existing cart line for this product, unit line preferred. */
    fun existingLine(cart: List<CartLine>, product: Product): CartLine? =
        cart.firstOrNull { it.product.id == product.id && it.option.kind == "unit" }
            ?: cart.firstOrNull { it.product.id == product.id }

    /**
     * What the popup opens with: the existing line's kind + qty when
     * the product is already in the cart (edit), otherwise the unit
     * option (or only option) at qty 1.
     */
    fun initial(cart: List<CartLine>, product: Product): Pair<SellOption, Int>? {
        val existing = existingLine(cart, product)
        if (existing != null) return existing.option to clampQty(existing.qty)
        return defaultOption(product)?.let { it to 1 }
    }

    /**
     * Confirm from the popup: set (not increment) the quantity for the
     * chosen kind. When editing and the kind was switched unit<->pack,
     * the old-kind line is removed so the product is not duplicated.
     * qty <= 0 removes the line (popup Remove).
     */
    fun apply(
        cart: List<CartLine>,
        product: Product,
        option: SellOption,
        qty: Int,
        editingKind: String? = null,
    ): List<CartLine> {
        if (!product.available) return cart
        var next = cart
        if (editingKind != null && editingKind != option.kind) {
            next = next.filterNot {
                it.product.id == product.id && it.option.kind == editingKind
            }
        }
        if (qty <= 0) {
            return next.filterNot {
                it.product.id == product.id && it.option.kind == option.kind
            }
        }
        val clamped = clampQty(qty)
        val exists = next.any {
            it.product.id == product.id && it.option.kind == option.kind
        }
        return if (exists) {
            next.map {
                if (it.product.id == product.id && it.option.kind == option.kind) {
                    it.copy(product = product, option = option, qty = clamped)
                } else it
            }
        } else {
            next + CartLine(product, option, clamped)
        }
    }
}
