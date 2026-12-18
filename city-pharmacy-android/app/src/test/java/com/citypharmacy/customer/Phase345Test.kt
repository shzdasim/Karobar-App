package com.citypharmacy.customer

import com.citypharmacy.customer.model.AddressBook
import com.citypharmacy.customer.model.CartLine
import com.citypharmacy.customer.model.CartPersistence
import com.citypharmacy.customer.model.Coupon
import com.citypharmacy.customer.model.Deal
import com.citypharmacy.customer.model.DealSide
import com.citypharmacy.customer.model.DealsEngine
import com.citypharmacy.customer.model.DeliveryPricing
import com.citypharmacy.customer.model.FeedbackMessage
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.GoogleReview
import com.citypharmacy.customer.model.OrderHistory
import com.citypharmacy.customer.model.OrderStatus
import com.citypharmacy.customer.model.PlacedOrder
import com.citypharmacy.customer.model.PlacedOrderLine
import com.citypharmacy.customer.model.PrescriptionGate
import com.citypharmacy.customer.model.Product
import com.citypharmacy.customer.model.RefillReminders
import com.citypharmacy.customer.model.SavedAddress
import com.citypharmacy.customer.model.SellOption
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Phase345Test {

    private fun product(
        id: String,
        price: Double = 100.0,
        available: Boolean = true,
        rx: Boolean = false,
    ) = Product(
        id = id,
        name = "Med $id",
        sellOptions = listOf(
            SellOption("unit", "Unit", price),
            SellOption("pack", "Pack", price * 10),
        ),
        available = available,
        requiresPrescription = rx,
    )

    private val profile = com.citypharmacy.customer.model.ShopProfile(
        deliveryFee = 150.0,
        freeDeliveryAbove = 2000.0,
        minimumOrder = 500.0,
    )

    // ------------------------------------------------------------ cart

    @Test
    fun cartSurvivesRestartAtCurrentPrices() {
        val cart = listOf(
            CartLine(product("1"), SellOption("unit", "Unit", 100.0), 2),
            CartLine(product("2"), SellOption("pack", "Pack", 1000.0), 1),
        )
        val restored = CartPersistence.restore(
            CartPersistence.encode(cart),
            // Price moved since the cart was saved: current price wins.
            mapOf("1" to product("1", price = 120.0), "2" to product("2")),
        )
        assertEquals(2, restored.size)
        assertEquals(120.0, restored[0].option.price, 0.0)
        assertEquals(2, restored[0].qty)
        assertEquals("pack", restored[1].option.kind)
    }

    @Test
    fun cartRestoreDropsUnavailableAndVanished() {
        val raw = CartPersistence.encode(
            listOf(
                CartLine(product("1"), SellOption("unit", "Unit", 100.0), 1),
                CartLine(product("2"), SellOption("unit", "Unit", 100.0), 1),
                CartLine(product("3"), SellOption("unit", "Unit", 100.0), 1),
            )
        )
        val restored = CartPersistence.restore(
            raw,
            mapOf("1" to product("1"), "2" to product("2", available = false)),
        )
        assertEquals(listOf("1"), restored.map { it.product.id })
        assertTrue(CartPersistence.restore(null, emptyMap()).isEmpty())
        assertTrue(CartPersistence.restore("garbage\trow", emptyMap()).isEmpty())
    }

    // --------------------------------------------------------- addresses

    @Test
    fun addressBookRoundTripAndDefaults() {
        val home = SavedAddress(
            "a", "Home", "House 1, Street 2", "Model Town",
            31.565682, 74.314183, isDefault = true,
        )
        val office = SavedAddress("b", "Office", "Plaza 9", "Gulberg")
        val decoded = AddressBook.decode(AddressBook.encode(listOf(home, office)))
        assertEquals(listOf(home, office), decoded)

        // First address becomes default; deleting it promotes the next.
        var book = AddressBook.upsert(emptyList(), office.copy(isDefault = false))
        assertTrue(book.single().isDefault)
        book = AddressBook.upsert(book, home.copy(isDefault = false))
        assertEquals("b", book.first { it.isDefault }.id)
        book = AddressBook.setDefault(book, "a")
        assertEquals("a", book.first { it.isDefault }.id)
        book = AddressBook.delete(book, "a")
        assertEquals("b", book.single().id)
        assertTrue(book.single().isDefault)
    }

    @Test
    fun pinValidationNeverInventsCoordinates() {
        assertEquals(31.5, AddressBook.parseLatitude("31.5")!!, 0.0)
        assertNull(AddressBook.parseLatitude("91"))
        assertNull(AddressBook.parseLatitude("abc"))
        assertNull(AddressBook.parseLongitude("-181"))
        assertNull(AddressBook.mapsUrl(null, null, ""))
        assertTrue(
            AddressBook.mapsUrl(31.5, 74.3, "")!!.contains("openstreetmap.org")
        )
    }

    // ---------------------------------------------------- delivery quote

    @Test
    fun deliveryQuoteHonestFeeProgressAndMinimum() {
        val below = DeliveryPricing.quote(400.0, Fulfilment.DELIVERY, profile)
        assertEquals(150.0, below.fee!!, 0.0)
        assertEquals(1600.0, below.amountToFree!!, 0.0)
        assertEquals(0.2f, below.freeProgress!!, 0.001f)
        assertEquals(100.0, below.minimumShortfall, 0.0)
        assertFalse(below.meetsMinimum)
        assertTrue(below.progressLabel!!.contains("FREE delivery"))

        val free = DeliveryPricing.quote(2500.0, Fulfilment.DELIVERY, profile)
        assertEquals(0.0, free.fee!!, 0.0)
        assertTrue(free.isFree)
        assertEquals(1f, free.freeProgress!!, 0.0f)
        assertTrue(free.meetsMinimum)

        val pickup = DeliveryPricing.quote(100.0, Fulfilment.PICKUP, profile)
        assertEquals(0.0, pickup.fee!!, 0.0)
        assertNull(pickup.freeProgress)
        assertTrue(pickup.meetsMinimum) // minimum is a delivery rule
    }

    @Test
    fun unpublishedFeeStaysUnknownNotZero() {
        val quote = DeliveryPricing.quote(
            1000.0, Fulfilment.DELIVERY,
            com.citypharmacy.customer.model.ShopProfile(),
        )
        assertNull(quote.fee)
        assertNull(quote.freeProgress)
        assertTrue(quote.feeLabel.contains("confirmed by the pharmacy"))
    }

    // ------------------------------------------------------------ coupon

    @Test
    fun couponNormalise() {
        assertEquals("CITY10", Coupon.normalize(" city10 "))
        assertEquals("", Coupon.normalize("  "))
        assertNull(Coupon.normalize("bad code!"))
        assertNull(Coupon.normalize("ab"))
    }

    // ------------------------------------------------------------ Rx gate

    @Test
    fun freeNarcoticDealStillNeedsPrescription() {
        val paid = product("1")
        val narcotic = product("2", rx = true)
        val deal = Deal(
            id = "d1", title = "Buy 1 get narcotic free",
            buy = DealSide("1", qty = 1, kind = "unit"),
            get = DealSide("2", qty = 1, kind = "unit"),
        )
        val cart = listOf(CartLine(paid, paid.sellOptions[0], 1))
        val pricing = DealsEngine.price(
            cart, listOf(deal), mapOf("1" to paid, "2" to narcotic),
            System.currentTimeMillis(),
        )
        assertEquals(1, pricing.freeLines.size)
        assertFalse(cart.any { it.product.requiresPrescription })
        assertTrue(PrescriptionGate.requiresPrescription(cart, pricing))
        assertTrue(PrescriptionGate.warning(cart, pricing)!!.contains("FREE"))
    }

    @Test
    fun plainCartNeedsNoPrescription() {
        val paid = product("1")
        val cart = listOf(CartLine(paid, paid.sellOptions[0], 1))
        val pricing = DealsEngine.price(
            cart, emptyList(), mapOf("1" to paid), System.currentTimeMillis(),
        )
        assertFalse(PrescriptionGate.requiresPrescription(cart, pricing))
        assertNull(PrescriptionGate.warning(cart, pricing))
    }

    // ------------------------------------------------------ order history

    private fun placedOrder() = PlacedOrder(
        key = "key-1",
        placedAtMillis = 1_700_000_000_000,
        fulfilment = "delivery",
        medicinesTotal = 300.0,
        lines = listOf(
            PlacedOrderLine("1", "Med 1", "unit", "Unit", 2, 100.0),
            PlacedOrderLine("2", "Med 2", "pack", "Pack", 1, 100.0, true),
        ),
        couponCode = "CITY10",
        orderNote = "Call first",
        addressLabel = "Home",
    )

    @Test
    fun orderHistoryRoundTripAndDedupe() {
        val order = placedOrder()
        val decoded = OrderHistory.decode(OrderHistory.encode(listOf(order)))
        assertEquals(listOf(order), decoded)
        val added = OrderHistory.add(listOf(order), order)
        assertEquals(1, added.size)
    }

    @Test
    fun reorderUsesTodayPricesAndReportsSkipped() {
        val result = OrderHistory.reorder(
            placedOrder(),
            cart = emptyList(),
            productsById = mapOf(
                "1" to product("1", price = 130.0),
                "2" to product("2", available = false),
            ),
        )
        assertEquals(1, result.addedLines)
        assertEquals(listOf("Med 2"), result.skippedNames)
        assertEquals(130.0, result.cart.single().option.price, 0.0)
        assertEquals(2, result.cart.single().qty)
    }

    // ------------------------------------------------------------ refill

    @Test
    fun refillReminderDueAndRoundTrip() {
        val now = 1_700_000_000_000
        val reminder = RefillReminders.create(placedOrder(), 14, now)
        assertEquals(now + 14 * 86_400_000L, reminder.dueAtMillis)
        assertFalse(reminder.isDue(now))
        assertTrue(reminder.isDue(reminder.dueAtMillis))
        val decoded = RefillReminders.decode(RefillReminders.encode(listOf(reminder)))
        assertEquals(listOf(reminder), decoded)
        // Setting again replaces, never duplicates.
        val replaced = RefillReminders.upsert(
            listOf(reminder), RefillReminders.create(placedOrder(), 7, now),
        )
        assertEquals(1, replaced.size)
        assertEquals(7, replaced.single().days)
    }

    // ------------------------------------------------------ google review

    @Test
    fun reviewPromptOnlyDeliveredWithPublishedLinkOnce() {
        val withLink = profile.copy(
            googleReviewUrl = "https://g.page/r/example/review",
        )
        val delivered = OrderStatus("k1", status = "delivered")
        assertTrue(GoogleReview.shouldPrompt(delivered, withLink, emptySet()))
        assertFalse(
            GoogleReview.shouldPrompt(delivered, withLink, setOf("k1"))
        )
        assertFalse(
            GoogleReview.shouldPrompt(
                OrderStatus("k1", status = "dispatched"), withLink, emptySet(),
            )
        )
        // No published link = no prompt, never an invented URL.
        assertFalse(GoogleReview.shouldPrompt(delivered, profile, emptySet()))
        assertNull(GoogleReview.validUrl("http://insecure.example"))
        assertNull(GoogleReview.validUrl(""))
    }

    // ----------------------------------------------------------- feedback

    @Test
    fun feedbackMessageCarriesNameAndPhone() {
        val text = FeedbackMessage.build(
            isComplaint = true,
            shopName = "City Pharmacy",
            name = "Ali",
            phone = "03001234567",
            message = "Late delivery",
        )
        assertTrue(text.startsWith("Complaint for City Pharmacy from Ali"))
        assertTrue(text.contains("03001234567"))
        assertTrue(text.contains("Late delivery"))
    }
}
