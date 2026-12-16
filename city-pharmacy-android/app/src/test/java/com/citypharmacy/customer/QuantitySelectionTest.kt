package com.citypharmacy.customer

import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.QuantitySelection
import com.citypharmacy.customer.model.SellOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class QuantitySelectionTest {
    private val unit = SellOption("unit", "1 tablet", 12.0)
    private val pack = SellOption("pack", "Pack of 10", 100.0)
    private val product = Product(
        id = "p1", name = "Panadol Extra", sellOptions = listOf(pack, unit),
    )

    @Test fun defaultIsUnitNotPack() {
        assertEquals("unit", QuantitySelection.defaultOption(product)?.kind)
        val (option, qty) = QuantitySelection.initial(emptyList(), product)!!
        assertEquals("unit", option.kind)
        assertEquals(1, qty)
    }

    @Test fun packOnlyProductDefaultsToPack() {
        val p = product.copy(sellOptions = listOf(pack))
        assertEquals("pack", QuantitySelection.defaultOption(p)?.kind)
    }

    @Test fun noOptionsNoPopupSelection() {
        assertNull(QuantitySelection.initial(emptyList(), product.copy(sellOptions = emptyList())))
    }

    @Test fun totalUsesChosenKindPrice() {
        assertEquals(36.0, QuantitySelection.lineTotal(unit, 3), 0.001)
        assertEquals(200.0, QuantitySelection.lineTotal(pack, 2), 0.001)
    }

    @Test fun confirmSetsQtyNotIncrements() {
        val cart = listOf(CartLine(product, unit, 2))
        val next = QuantitySelection.apply(cart, product, unit, 5, editingKind = "unit")
        assertEquals(1, next.size)
        assertEquals(5, next[0].qty)
        assertEquals(60.0, next[0].lineTotal, 0.001)
    }

    @Test fun editingExistingOpensWithItsKindAndQty() {
        val cart = listOf(CartLine(product, pack, 3))
        val (option, qty) = QuantitySelection.initial(cart, product)!!
        assertEquals("pack", option.kind)
        assertEquals(3, qty)
    }

    @Test fun switchingKindWhileEditingMovesLine() {
        val cart = listOf(CartLine(product, unit, 4))
        val next = QuantitySelection.apply(cart, product, pack, 1, editingKind = "unit")
        assertEquals(1, next.size)
        assertEquals("pack", next[0].option.kind)
        assertEquals(1, next[0].qty)
    }

    @Test fun removeAndClamp() {
        val cart = listOf(CartLine(product, unit, 2))
        assertEquals(0, QuantitySelection.apply(cart, product, unit, 0, "unit").size)
        assertEquals(QuantitySelection.MAX_QTY,
            QuantitySelection.apply(emptyList(), product, unit, 5000)[0].qty)
        assertEquals(1, QuantitySelection.clampQty(0))
    }

    @Test fun unavailableProductNeverAdded() {
        val p = product.copy(available = false)
        assertEquals(0, QuantitySelection.apply(emptyList(), p, unit, 1).size)
    }
}
