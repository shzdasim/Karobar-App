package com.citypharmacy.customer

import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.Catalogue
import com.citypharmacy.customer.model.CustomerAccount
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.PullRefreshLogic
import com.citypharmacy.customer.model.RefreshTarget
import com.citypharmacy.customer.model.SellOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Pull-to-refresh rules (Malik, 2026-12-19): every main screen
 * reloads live data on pull, the auth form never does, and a refresh
 * never loses the customer's cart, filters or account details.
 */
class PullRefreshTest {

    // ---- which screens refresh, and what they reload ----

    @Test fun everyMainScreenIsRefreshable() {
        val mainScreens = listOf(
            "HOME", "DEALS", "PRODUCTS", "PRODUCT_DETAIL", "CART",
            "CHECKOUT", "PRESCRIPTION", "STATUS", "ORDERS",
            "ADDRESSES", "ACCOUNT", "INFO", "FAVOURITES",
        )
        mainScreens.forEach { screen ->
            assertTrue("$screen must pull-to-refresh",
                PullRefreshLogic.isRefreshable(screen))
        }
        assertEquals(mainScreens.toSet(), PullRefreshLogic.REFRESHABLE_SCREENS)
    }

    @Test fun authFormNeverRefreshes() {
        // Login / WhatsApp OTP entry: nothing to reload, and a pull
        // must never disturb a half-typed code.
        assertFalse(PullRefreshLogic.isRefreshable("AUTH"))
        assertTrue(PullRefreshLogic.planFor("AUTH").isEmpty())
        assertTrue(PullRefreshLogic.planFor("NOPE").isEmpty())
    }

    @Test fun catalogueScreensReloadCatalogue() {
        listOf(
            "DEALS", "PRODUCTS", "PRODUCT_DETAIL", "CART",
            "CHECKOUT", "PRESCRIPTION", "INFO", "FAVOURITES",
            "ADDRESSES",
        ).forEach { screen ->
            assertEquals(
                screen,
                setOf(RefreshTarget.CATALOGUE),
                PullRefreshLogic.planFor(screen),
            )
        }
    }

    @Test fun orderScreensReloadOrdersAndCatalogue() {
        // HOME included: it shows the in-progress order card.
        listOf("HOME", "ORDERS", "STATUS").forEach { screen ->
            assertEquals(
                screen,
                setOf(RefreshTarget.CATALOGUE, RefreshTarget.ORDERS),
                PullRefreshLogic.planFor(screen),
            )
        }
    }

    @Test fun accountReloadsAccountOrdersAndCatalogue() {
        assertEquals(
            setOf(
                RefreshTarget.CATALOGUE,
                RefreshTarget.ORDERS,
                RefreshTarget.ACCOUNT,
            ),
            PullRefreshLogic.planFor("ACCOUNT"),
        )
    }

    // ---- cart survives a refresh, at fresh prices ----

    private fun product(
        id: String,
        unitPrice: Double,
        available: Boolean = true,
        kinds: List<String> = listOf("unit", "pack"),
    ) = Product(
        id = id,
        name = "Medicine $id",
        sellOptions = kinds.map { kind ->
            SellOption(kind, kind, if (kind == "unit") unitPrice else unitPrice * 10)
        },
        available = available,
    )

    private fun line(product: Product, kind: String, qty: Int) = CartLine(
        product,
        product.sellOptions.first { it.kind == kind },
        qty,
    )

    @Test fun cartKeepsQuantityAndKindAtFreshPrice() {
        val before = product("a", unitPrice = 100.0)
        val cart = listOf(line(before, "pack", qty = 3))
        val fresh = Catalogue(products = listOf(product("a", unitPrice = 120.0)))

        val reconciled = PullRefreshLogic.reconcileCart(cart, fresh)

        assertEquals(1, reconciled.size)
        assertEquals(3, reconciled[0].qty)
        assertEquals("pack", reconciled[0].option.kind)
        assertEquals(1200.0, reconciled[0].option.price, 0.001)
    }

    @Test fun cartLineWhoseProductVanishedIsKeptNotDeleted() {
        val cart = listOf(
            line(product("gone", 50.0), "unit", qty = 2),
            line(product("kept", 80.0), "unit", qty = 1),
        )
        val fresh = Catalogue(products = listOf(product("kept", 90.0)))

        val reconciled = PullRefreshLogic.reconcileCart(cart, fresh)

        // No silent data loss on refresh: both lines stay, the kept
        // one re-prices, the vanished one is exactly as chosen.
        assertEquals(2, reconciled.size)
        assertEquals(cart[0], reconciled[0])
        assertEquals(90.0, reconciled[1].option.price, 0.001)
    }

    @Test fun cartPicksUpAvailabilityFlip() {
        val cart = listOf(line(product("a", 100.0), "unit", qty = 1))
        val fresh = Catalogue(
            products = listOf(product("a", 100.0, available = false)),
        )
        val reconciled = PullRefreshLogic.reconcileCart(cart, fresh)
        assertFalse(reconciled[0].product.available)
        assertEquals(1, reconciled[0].qty)
    }

    @Test fun cartLineWhoseKindVanishedKeepsItsOption() {
        val cart = listOf(line(product("a", 100.0), "pack", qty = 2))
        val fresh = Catalogue(
            products = listOf(product("a", 110.0, kinds = listOf("unit"))),
        )
        val reconciled = PullRefreshLogic.reconcileCart(cart, fresh)
        assertEquals("pack", reconciled[0].option.kind)
        assertEquals(2, reconciled[0].qty)
    }

    @Test fun emptyCatalogueNeverTouchesCart() {
        val cart = listOf(line(product("a", 100.0), "unit", qty = 4))
        assertEquals(cart, PullRefreshLogic.reconcileCart(cart, Catalogue()))
        assertEquals(
            emptyList<CartLine>(),
            PullRefreshLogic.reconcileCart(emptyList(), Catalogue()),
        )
    }

    // ---- filters survive unless the pharmacy dropped them ----

    @Test fun categoryAndBrandSurviveWhileStillPublished() {
        assertEquals(
            "Pain relief",
            PullRefreshLogic.reconcileCategory(
                "Pain relief", listOf("All", "Pain relief", "Baby care"),
            ),
        )
        assertEquals(
            "All",
            PullRefreshLogic.reconcileCategory(
                "Discontinued", listOf("All", "Pain relief"),
            ),
        )
        assertEquals(
            "All",
            PullRefreshLogic.reconcileCategory("All", listOf("All")),
        )
        assertEquals(
            "GSK",
            PullRefreshLogic.reconcileBrand("GSK", listOf("GSK", "Abbott")),
        )
        assertEquals(
            "All",
            PullRefreshLogic.reconcileBrand("Gone", listOf("GSK")),
        )
    }

    // ---- order keys ----

    @Test fun orderKeysIncludeSelectedAndLastWithoutDuplicates() {
        assertEquals(
            listOf("o1", "o2", "o3"),
            PullRefreshLogic.orderKeysToRefresh(
                listOf("o1", "o2"), selectedOrderKey = "o2",
                lastOrderKey = "o3",
            ),
        )
        assertEquals(
            emptyList<String>(),
            PullRefreshLogic.orderKeysToRefresh(emptyList(), null, null),
        )
        assertEquals(
            listOf("o1"),
            PullRefreshLogic.orderKeysToRefresh(listOf("", "o1"), "", null),
        )
    }

    // ---- account merge ----

    @Test fun accountMergeNeverBlanksKnownDetails() {
        val current = CustomerAccount(
            uid = "u1", name = "Malik", phoneE164 = "+923001234567",
            email = "m@example.com", phoneVerified = true,
        )
        val fresh = CustomerAccount(uid = "u1", phoneVerified = false)
        val merged = PullRefreshLogic.mergeAccount(current, fresh)!!
        assertEquals("Malik", merged.name)
        assertEquals("+923001234567", merged.phoneE164)
        assertEquals("m@example.com", merged.email)
        // Verification never un-verifies on a stale claims read.
        assertTrue(merged.phoneVerified)
    }

    @Test fun accountMergeFreshValuesWinAndNullKeepsCurrent() {
        val current = CustomerAccount(uid = "u1", name = "Old")
        val fresh = CustomerAccount(uid = "u1", name = "New")
        assertEquals(
            "New", PullRefreshLogic.mergeAccount(current, fresh)!!.name,
        )
        assertEquals(current, PullRefreshLogic.mergeAccount(current, null))
        assertEquals(fresh, PullRefreshLogic.mergeAccount(null, fresh))
        assertNull(PullRefreshLogic.mergeAccount(null, null))
        // A different uid is a different account: fresh wins outright.
        val other = CustomerAccount(uid = "u2")
        assertEquals(other, PullRefreshLogic.mergeAccount(current, other))
    }

    // ---- honest failure wording ----

    @Test fun failureOnlyWhenNothingWasFetched() {
        assertNull(
            PullRefreshLogic.failureMessage(emptySet(), emptySet()),
        )
        assertNull(
            PullRefreshLogic.failureMessage(
                setOf(RefreshTarget.CATALOGUE, RefreshTarget.ORDERS),
                setOf(RefreshTarget.CATALOGUE),
            ),
        )
        val message = PullRefreshLogic.failureMessage(
            setOf(RefreshTarget.CATALOGUE), emptySet(),
        )
        assertTrue(message!!.contains("pull down again"))
        assertTrue(message.contains("last loaded"))
    }
}
