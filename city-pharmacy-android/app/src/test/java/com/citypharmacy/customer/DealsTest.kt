package com.citypharmacy.customer

import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.Deal
import com.citypharmacy.customer.model.DealSide
import com.citypharmacy.customer.model.DealText
import com.citypharmacy.customer.model.DealsEngine
import com.citypharmacy.customer.model.DealsParser
import com.citypharmacy.customer.model.MerchandisingParser
import com.citypharmacy.customer.model.MrpText
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.SellOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Deals + MRP rules (Malik 2026-12-18): buy2get1, buy-A-get-B-free,
 * bundle % off, expiry, unit/pack totals, tolerant parsing of the
 * shared snapshot contract, and MRP pack+unit listing.
 */
class DealsTest {

    private val now = 1_800_000_000_000L // fixed "now" for every test

    private fun product(
        id: String,
        name: String,
        unit: Double? = null,
        pack: Double? = null,
        mrpUnit: Double? = null,
        mrpPack: Double? = null,
    ) = Product(
        id = id,
        name = name,
        sellOptions = listOfNotNull(
            unit?.let { SellOption("unit", "per unit", it) },
            pack?.let { SellOption("pack", "per pack", it) },
        ),
        mrpUnitPrice = mrpUnit,
        mrpPackPrice = mrpPack,
    )

    private val panadol = product("1", "Panadol Extra", unit = 45.0, pack = 450.0)
    private val brufen = product("2", "Brufen 400mg", unit = 30.0, pack = 300.0)
    private val calpol = product("3", "Calpol Syrup", unit = 150.0)
    private val augmentin = product("4", "Augmentin 625mg", unit = 40.0, pack = 400.0)
    private val byId = listOf(panadol, brufen, calpol, augmentin).associateBy { it.id }

    private fun line(product: Product, kind: String, qty: Int) = CartLine(
        product,
        product.sellOptions.first { it.kind == kind },
        qty,
    )

    private fun buy2get1(
        startsAt: Long? = null,
        endsAt: Long? = null,
    ) = Deal(
        id = "d1", title = "Buy 2 Get 1 Free", type = "buy2get1",
        startsAtMillis = startsAt, endsAtMillis = endsAt,
        buy = DealSide("1", "Panadol Extra", 2, "pack"),
        get = DealSide("1", "Panadol Extra", 1, "pack"),
    )

    private fun buyAgetB() = Deal(
        id = "d2", title = "Brufen + free Calpol", type = "buy_a_get_b",
        buy = DealSide("2", "Brufen 400mg", 1, "pack"),
        get = DealSide("3", "Calpol Syrup", 1, "unit"),
    )

    private fun bundle3() = Deal(
        id = "d3", title = "Family bundle", type = "bundle",
        bundleProductIds = listOf("1", "2", "4"),
        bundlePercent = 10.0,
    )

    // ---- buy 2 get 1 free (same product, packs) ----

    @Test fun buy2get1EarnsOneFreePack() {
        val pricing = DealsEngine.price(
            listOf(line(panadol, "pack", 2)), listOf(buy2get1()), byId, now,
        )
        assertEquals(900.0, pricing.subtotal, 0.001)
        assertEquals(1, pricing.freeLines.size)
        assertEquals(1, pricing.freeLines[0].qty)
        assertEquals("pack", pricing.freeLines[0].kind)
        assertEquals(450.0, pricing.freeLines[0].value, 0.001)
        // Free line is Rs 0: the customer still pays the 2 paid packs.
        assertEquals(900.0, pricing.total, 0.001)
        assertEquals(450.0, pricing.totalSaving, 0.001)
    }

    @Test fun buy2get1ScalesPerCompleteSetOnly() {
        val three = DealsEngine.price(
            listOf(line(panadol, "pack", 3)), listOf(buy2get1()), byId, now,
        )
        assertEquals(1, three.freeLines[0].qty)
        val four = DealsEngine.price(
            listOf(line(panadol, "pack", 4)), listOf(buy2get1()), byId, now,
        )
        assertEquals(2, four.freeLines[0].qty)
        assertEquals(1800.0, four.total, 0.001)
        val one = DealsEngine.price(
            listOf(line(panadol, "pack", 1)), listOf(buy2get1()), byId, now,
        )
        assertTrue(one.freeLines.isEmpty())
        assertEquals(450.0, one.total, 0.001)
    }

    @Test fun buy2get1PackDealIgnoresUnitQuantity() {
        // 2 units in the cart do not earn a free pack.
        val pricing = DealsEngine.price(
            listOf(line(panadol, "unit", 2)), listOf(buy2get1()), byId, now,
        )
        assertTrue(pricing.freeLines.isEmpty())
        assertEquals(90.0, pricing.total, 0.001)
    }

    // ---- buy A get B free ----

    @Test fun buyAgetBFreeDifferentProduct() {
        val pricing = DealsEngine.price(
            listOf(line(brufen, "pack", 2)), listOf(buyAgetB()), byId, now,
        )
        assertEquals(600.0, pricing.subtotal, 0.001)
        assertEquals(1, pricing.freeLines.size)
        assertEquals("3", pricing.freeLines[0].productId)
        assertEquals(2, pricing.freeLines[0].qty) // 1 free per paid pack
        assertEquals(300.0, pricing.freeLines[0].value, 0.001)
        assertEquals(600.0, pricing.total, 0.001)
    }

    @Test fun freeProductMissingFromCatalogueStillShowsAtRs0() {
        val deal = buyAgetB().copy(get = DealSide("99", "Mystery Syrup", 1, "unit"))
        val pricing = DealsEngine.price(
            listOf(line(brufen, "pack", 1)), listOf(deal), byId, now,
        )
        assertEquals(1, pricing.freeLines.size)
        assertEquals("Mystery Syrup", pricing.freeLines[0].name)
        assertEquals(0.0, pricing.freeLines[0].value, 0.001)
        assertEquals(300.0, pricing.total, 0.001)
    }

    // ---- bundle of 3, 10% off ----

    @Test fun bundle3TenPercentOff() {
        val cart = listOf(
            line(panadol, "unit", 1),
            line(brufen, "unit", 1),
            line(augmentin, "unit", 1),
        )
        val pricing = DealsEngine.price(cart, listOf(bundle3()), byId, now)
        assertEquals(115.0, pricing.subtotal, 0.001) // 45 + 30 + 40
        assertEquals(1, pricing.bundleDiscounts.size)
        assertEquals(11.5, pricing.bundleDiscounts[0].amount, 0.001)
        assertEquals(103.5, pricing.total, 0.001)
    }

    @Test fun bundleNeedsEveryMemberAndCountsCompleteSets() {
        val missing = DealsEngine.price(
            listOf(line(panadol, "unit", 1), line(brufen, "unit", 1)),
            listOf(bundle3()), byId, now,
        )
        assertTrue(missing.bundleDiscounts.isEmpty())
        assertEquals(75.0, missing.total, 0.001)

        val bigger = DealsEngine.price(
            listOf(
                line(panadol, "pack", 2),
                line(brufen, "pack", 2),
                line(augmentin, "pack", 3),
            ),
            listOf(bundle3()), byId, now,
        )
        // Server rule: 10% off the bundle products' paid lines:
        // (900 + 600 + 1200) = 2700, 10% = 270.
        assertEquals(270.0, bigger.bundleDiscounts[0].amount, 0.001)
        assertEquals(2700.0 - 270.0, bigger.total, 0.001)
    }

    // ---- expiry / not yet started ----

    @Test fun expiredAndUpcomingDealsAreIgnored() {
        val cart = listOf(line(panadol, "pack", 2))
        val expired = DealsEngine.price(
            cart, listOf(buy2get1(endsAt = now - 1)), byId, now,
        )
        assertTrue(expired.freeLines.isEmpty())
        assertEquals(900.0, expired.total, 0.001)

        val upcoming = DealsEngine.price(
            cart, listOf(buy2get1(startsAt = now + 60_000)), byId, now,
        )
        assertTrue(upcoming.freeLines.isEmpty())

        val live = DealsEngine.price(
            cart,
            listOf(buy2get1(startsAt = now - 60_000, endsAt = now + 60_000)),
            byId, now,
        )
        assertEquals(1, live.freeLines.size)
        assertTrue(DealsEngine.activeDeals(listOf(buy2get1(endsAt = now - 1)), now).isEmpty())
    }

    // ---- multiple deals, mixed unit/pack totals ----

    @Test fun multipleDealsApplyTogether() {
        val cart = listOf(
            line(panadol, "pack", 2),   // buy2get1 -> 1 free pack
            line(brufen, "pack", 1),    // buyAgetB -> 1 free Calpol
            line(augmentin, "unit", 1), // completes the bundle
        )
        val pricing = DealsEngine.price(
            cart, listOf(buy2get1(), buyAgetB(), bundle3()), byId, now,
        )
        assertEquals(1240.0, pricing.subtotal, 0.001) // 900 + 300 + 40
        assertEquals(2, pricing.freeLines.size)
        // Bundle: 10% off the bundle products' paid lines (all of
        // the subtotal here) = 124.
        assertEquals(124.0, pricing.discountTotal, 0.001)
        assertEquals(1240.0 - 124.0, pricing.total, 0.001)
        assertEquals(450.0 + 150.0 + 124.0, pricing.totalSaving, 0.001)
    }

    @Test fun noDealsMeansPlainTotal() {
        val pricing = DealsEngine.price(
            listOf(line(panadol, "unit", 3), line(brufen, "pack", 1)),
            emptyList(), byId, now,
        )
        assertEquals(435.0, pricing.total, 0.001)
        assertTrue(!pricing.hasDeals)
    }

    @Test fun progressHintsArePlainLanguage() {
        val progress = DealsEngine.progress(
            buy2get1(), listOf(line(panadol, "pack", 1)), now,
        )
        assertEquals(1, progress.buyQtyShort)
        assertEquals(
            "Add 1 more to get 1 pack FREE.",
            DealText.progressHint(progress, byId),
        )
        val bundleProgress = DealsEngine.progress(
            bundle3(), listOf(line(panadol, "unit", 1)), now,
        )
        assertEquals(listOf("2", "4"), bundleProgress.missingProductIds)
        assertTrue(
            DealText.progressHint(bundleProgress, byId)
                .contains("10% off those items")
        )
        assertEquals(
            "Buy 2 packs of Panadol Extra, get 1 pack FREE.",
            DealText.terms(buy2get1(), byId),
        )
        assertEquals(
            "Buy 1 pack of Brufen 400mg, get 1 unit of Calpol Syrup FREE.",
            DealText.terms(buyAgetB(), byId),
        )
    }

    // ---- parsing the shared contract ----

    @Test fun parsesContractDealsFromProfileOrManifest() {
        val profile = mapOf<String, Any?>(
            "name" to "City Pharmacy",
            "deals" to listOf(
                mapOf(
                    "id" to "d1", "title" to "Buy 2 Get 1 Free",
                    "type" to "buy2get1",
                    "starts_at" to "2026-12-01T00:00:00Z",
                    "ends_at" to "2026-12-31",
                    "buy" to mapOf(
                        "product_id" to "1", "name" to "Panadol Extra",
                        "qty" to 2, "kind" to "pack",
                    ),
                    "get" to mapOf(
                        "product_id" to "1", "name" to "Panadol Extra",
                        "qty" to 1, "kind" to "pack",
                    ),
                ),
                mapOf(
                    "id" to 7, "title" to "Family bundle", "type" to "bundle",
                    "bundle" to mapOf(
                        "product_ids" to listOf("1", "2", "4"),
                        "percent" to 10,
                    ),
                ),
            ),
        )
        val deals = DealsParser.parse(profile)
        assertEquals(2, deals.size)
        assertEquals(2, deals[0].buy?.qty)
        assertEquals("pack", deals[0].get?.kind)
        assertTrue(deals[0].endsAtMillis != null)
        assertEquals("7", deals[1].id)
        assertEquals(10.0, deals[1].bundlePercent!!, 0.001)
        assertEquals(listOf("1", "2", "4"), deals[1].bundleProductIds)

        // Same list on the manifest instead of the profile.
        val manifest = mapOf<String, Any?>("deals" to profile["deals"])
        assertEquals(2, DealsParser.parse(emptyMap(), manifest).size)
    }

    @Test fun oldSnapshotWithoutDealsParsesEmpty() {
        assertTrue(DealsParser.parse(null, emptyMap(), mapOf("name" to "City")).isEmpty())
        // Malformed / banner-shaped rows are skipped, never crash.
        val junk = mapOf<String, Any?>(
            "deals" to listOf(
                mapOf("title" to "Sale!", "subtitle" to "Big savings"),
                mapOf("buy" to mapOf("qty" to 2)),
                "not a map",
                mapOf("bundle" to mapOf("product_ids" to listOf("1"))),
            ),
        )
        assertTrue(DealsParser.parse(junk).isEmpty())
    }

    @Test fun structuredDealsDoNotBecomePromoBanners() {
        val profile = mapOf<String, Any?>(
            "deals" to listOf(
                mapOf(
                    "id" to "d1", "title" to "Buy 2 Get 1 Free",
                    "buy" to mapOf("product_id" to "1", "qty" to 2, "kind" to "pack"),
                    "get" to mapOf("product_id" to "1", "qty" to 1, "kind" to "pack"),
                ),
            ),
        )
        val merchandising = MerchandisingParser.parse(profile)
        assertTrue(merchandising.banners.isEmpty())
    }

    // ---- MRP listing ----

    @Test fun mrpListsPackAndUnitBoth() {
        val withMrp = product(
            "9", "Test", unit = 45.0, pack = 450.0, mrpUnit = 45.0, mrpPack = 450.0,
        )
        assertEquals(
            listOf("MRP (Pack) Rs 450", "MRP (Unit) Rs 45"),
            MrpText.lines(withMrp),
        )
        // Old snapshot: no mrp fields, sell_options carry the same money.
        assertEquals(
            listOf("MRP (Pack) Rs 450", "MRP (Unit) Rs 45"),
            MrpText.lines(panadol),
        )
        // Unit-only product lists only the unit MRP; nothing invented.
        assertEquals(listOf("MRP (Unit) Rs 150"), MrpText.lines(calpol))
        assertTrue(MrpText.lines(product("10", "No price")).isEmpty())
    }
}
