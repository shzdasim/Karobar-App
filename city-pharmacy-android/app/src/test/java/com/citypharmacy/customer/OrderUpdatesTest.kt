package com.citypharmacy.customer

import com.citypharmacy.customer.model.CustomerReceived
import com.citypharmacy.customer.model.DeliveryPricing
import com.citypharmacy.customer.model.Fulfilment
import com.citypharmacy.customer.model.OrderNotifications
import com.citypharmacy.customer.model.OrderStage
import com.citypharmacy.customer.model.OrderStages
import com.citypharmacy.customer.model.OrderStatus
import com.citypharmacy.customer.model.OrderStatusParser
import com.citypharmacy.customer.model.ShopProfile
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OrderUpdatesTest {

    private fun status(
        raw: String,
        fulfilment: String = "delivery",
        customerReceivedAt: String = "",
    ) = OrderStatus(
        idempotencyKey = "k",
        status = raw,
        fulfilment = fulfilment,
        customerReceivedAt = customerReceivedAt,
    )

    // ---------------------------------------------------------- parsing

    @Test
    fun parsesLiveInvoiceSnapshotExactFields() {
        val parsed = OrderStatusParser.parse(
            "key1",
            mapOf(
                "status" to "invoiced",
                "reference" to "CP-1",
                "fulfilment" to "delivery",
                "confirmed_total" to 900,
                "invoice_no" to "INV-42",
                "invoice_total" to 1050,
                "discount_amount" to 100,
                "delivery_fee" to 150,
                "coupon_code" to "CITY10",
                "coupon_discount" to 100,
                "invoice_items" to listOf(
                    mapOf(
                        "name" to "Paracetamol",
                        "qty" to 2,
                        "unit_price" to 500,
                        "line_total" to 1000,
                        "is_free" to false,
                    ),
                    mapOf(
                        "name" to "Vitamin C",
                        "qty" to 1,
                        "unit_price" to 300,
                        "line_total" to 0,
                        "is_free" to true,
                    ),
                ),
            ),
        )
        assertEquals("INV-42", parsed.invoiceNumber)
        assertEquals(1050.0, parsed.invoiceTotal!!, 0.0)
        assertEquals(100.0, parsed.discountAmount!!, 0.0)
        assertEquals(150.0, parsed.deliveryFee!!, 0.0)
        assertEquals(2, parsed.invoiceItems.size)
        assertEquals("Paracetamol", parsed.invoiceItems[0].name)
        assertEquals(2.0, parsed.invoiceItems[0].qty, 0.0)
        assertEquals(500.0, parsed.invoiceItems[0].unitPrice!!, 0.0)
        assertEquals(1000.0, parsed.invoiceItems[0].lineTotal!!, 0.0)
        assertFalse(parsed.invoiceItems[0].isFree)
        assertTrue(parsed.invoiceItems[1].isFree)
        assertTrue(parsed.hasInvoice)
        // Invoice total/discount override confirmed/order values.
        assertEquals(1050.0, parsed.displayTotal(900.0), 0.0)
        assertEquals(100.0, parsed.effectiveDiscount!!, 0.0)
    }

    @Test
    fun legacyFieldsStillParseAndInvoiceWins() {
        val legacy = OrderStatusParser.parse(
            "k",
            mapOf(
                "status" to "packed",
                "confirmed_total" to "800",
                "sale_invoice_number" to 77,
                "coupon_discount" to 50,
            ),
        )
        assertEquals("77", legacy.invoiceNumber)
        assertEquals(800.0, legacy.displayTotal(999.0), 0.0)
        assertEquals(50.0, legacy.effectiveDiscount!!, 0.0)
        assertTrue(legacy.invoiceItems.isEmpty())
    }

    @Test
    fun malformedInvoiceDataIsDroppedNotGuessed() {
        val parsed = OrderStatusParser.parse(
            "k",
            mapOf(
                "status" to "dispatched",
                "invoice_total" to -5,
                "discount_amount" to "abc",
                "delivery_fee" to -1,
                "invoice_items" to listOf(
                    mapOf("name" to "", "qty" to 1),
                    mapOf("name" to "No qty"),
                    mapOf("name" to "Zero qty", "qty" to 0),
                    "not-a-map",
                    mapOf(
                        "name" to "Derived line total",
                        "qty" to "3",
                        "unit_price" to "100",
                    ),
                    mapOf(
                        "name" to "Free without line total",
                        "qty" to 1,
                        "is_free" to "true",
                    ),
                ),
            ),
        )
        assertNull(parsed.invoiceTotal)
        assertNull(parsed.discountAmount)
        assertNull(parsed.deliveryFee)
        assertEquals(2, parsed.invoiceItems.size)
        assertEquals(300.0, parsed.invoiceItems[0].lineTotal!!, 0.0)
        assertEquals(0.0, parsed.invoiceItems[1].lineTotal!!, 0.0)
        assertTrue(parsed.invoiceItems[1].isFree)
    }

    @Test
    fun customerReceivedAtShapesParse() {
        fun received(value: Any?) = OrderStatusParser.parse(
            "k",
            mapOf("status" to "delivered", "customer_received_at" to value),
        ).customerReceivedAt
        assertEquals("2026-12-19T10:00:00Z", received("2026-12-19T10:00:00Z"))
        assertTrue(received(1_767_000_000L).isNotBlank()) // epoch seconds
        assertTrue(received(1_767_000_000_000L).isNotBlank()) // epoch millis
        assertTrue(received(mapOf("seconds" to 1_767_000_000L)).isNotBlank())
        assertEquals("", received(null))
        assertEquals("", received("null"))
        assertEquals("", received(0))
    }

    // ----------------------------------------------------- notifications

    @Test
    fun stageMappingCoversDeskAliases() {
        assertEquals(OrderStage.RECEIVED, OrderStages.of(status("received")))
        assertEquals(OrderStage.RECEIVED, OrderStages.of(status("pending")))
        assertEquals(OrderStage.ACCEPTED, OrderStages.of(status("accepted")))
        assertEquals(OrderStage.ACCEPTED, OrderStages.of(status("confirmed")))
        assertEquals(OrderStage.PACKED, OrderStages.of(status("packed")))
        assertEquals(OrderStage.PACKED, OrderStages.of(status("invoiced")))
        assertEquals(
            OrderStage.PACKED,
            OrderStages.of(status("ready_for_pickup", "pickup")),
        )
        assertEquals(OrderStage.DISPATCHED, OrderStages.of(status("dispatched")))
        assertEquals(OrderStage.DISPATCHED, OrderStages.of(status("on_the_way")))
        assertEquals(OrderStage.DELIVERED, OrderStages.of(status("delivered")))
        assertEquals(
            OrderStage.COLLECTED,
            OrderStages.of(status("delivered", "pickup")),
        )
        assertEquals(OrderStage.COLLECTED, OrderStages.of(status("collected")))
        assertEquals(OrderStage.UNKNOWN, OrderStages.of(status("placed")))
    }

    @Test
    fun everyStageChangeNotifiesOnce() {
        var previous: String? = OrderStages.PLACED_BASELINE
        val sequence = listOf(
            "received", "accepted", "invoiced", "dispatched", "delivered",
        )
        for (raw in sequence) {
            val decision = OrderNotifications.decide(previous, status(raw))
            assertTrue("expected notify for $raw", decision.shouldNotify)
            assertTrue(decision.title.isNotBlank())
            previous = decision.persistStageKey
            // Same snapshot again (listener replay / refresh): silent.
            val replay = OrderNotifications.decide(previous, status(raw))
            assertFalse("expected no re-notify for $raw", replay.shouldNotify)
        }
        // Pickup ending: collected notifies with its own title.
        val collected = OrderNotifications.decide(
            OrderStage.PACKED.key,
            status("delivered", fulfilment = "pickup"),
        )
        assertTrue(collected.shouldNotify)
        assertEquals("Order collected", collected.title)
        assertEquals(OrderStage.COLLECTED.key, collected.persistStageKey)
    }

    @Test
    fun aliasRewritesAndInvoiceOnlyUpdatesDoNotRenotify() {
        val accepted = OrderNotifications.decide(
            OrderStage.ACCEPTED.key, status("confirmed"),
        )
        assertFalse(accepted.shouldNotify)
        val packed = OrderNotifications.decide(
            OrderStage.PACKED.key,
            status("packed").copy(invoiceTotal = 500.0),
        )
        assertFalse(packed.shouldNotify)
    }

    @Test
    fun firstObservationSeedsSilentlyAndPlacedBaselineNotifies() {
        // Pre-feature order first seen already delivered: no backlog spam.
        val seeded = OrderNotifications.decide(null, status("delivered"))
        assertFalse(seeded.shouldNotify)
        assertEquals(OrderStage.DELIVERED.key, seeded.persistStageKey)
        // Order placed on this phone: first desk stage notifies.
        val received = OrderNotifications.decide(
            OrderStages.PLACED_BASELINE, status("received"),
        )
        assertTrue(received.shouldNotify)
        assertEquals("Order received", received.title)
        // Synthetic placed (no status doc yet) keeps the baseline.
        val placed = OrderNotifications.decide(
            OrderStages.PLACED_BASELINE, status("placed"),
        )
        assertFalse(placed.shouldNotify)
        assertEquals(OrderStages.PLACED_BASELINE, placed.persistStageKey)
        // Unknown status never overwrites a known stage.
        val unknown = OrderNotifications.decide(
            OrderStage.DISPATCHED.key, status("some_new_status"),
        )
        assertFalse(unknown.shouldNotify)
        assertEquals(OrderStage.DISPATCHED.key, unknown.persistStageKey)
    }

    // ------------------------------------------------- received button

    @Test
    fun markAsReceivedEligibility() {
        assertFalse(CustomerReceived.canMarkReceived(null))
        assertFalse(CustomerReceived.canMarkReceived(status("received")))
        assertFalse(CustomerReceived.canMarkReceived(status("accepted")))
        assertFalse(CustomerReceived.canMarkReceived(status("invoiced")))
        assertFalse(CustomerReceived.canMarkReceived(status("cancelled")))
        // Dispatched: rider may have handed it over already.
        assertTrue(CustomerReceived.canMarkReceived(status("dispatched")))
        assertTrue(CustomerReceived.canMarkReceived(status("on_the_way")))
        assertTrue(CustomerReceived.canMarkReceived(status("delivered")))
        assertTrue(
            CustomerReceived.canMarkReceived(
                status("delivered", fulfilment = "pickup")
            )
        )
        assertTrue(CustomerReceived.canMarkReceived(status("collected")))
        // Already confirmed: button gone, confirmed state shows instead.
        val confirmed = status(
            "delivered", customerReceivedAt = "2026-12-19T10:00:00Z",
        )
        assertFalse(CustomerReceived.canMarkReceived(confirmed))
        assertTrue(confirmed.isReceivedConfirmed)
    }

    // ------------------------------------------------ delivery defaults

    @Test
    fun absentDeliverySettingsMeanNoneNotHardcoded() {
        val quote = DeliveryPricing.quote(1000.0, Fulfilment.DELIVERY, ShopProfile())
        assertNull(quote.fee) // unknown, never claimed FREE/Rs 0
        assertNull(quote.freeAbove)
        assertNull(quote.amountToFree)
        assertNull(quote.minimumOrder)
        assertTrue(quote.meetsMinimum)
        assertTrue(quote.feeLabel.contains("confirmed by the pharmacy"))
    }

    @Test
    fun publishedZeroFeeIsFreeAndZeroThresholdsAreNone() {
        val free = DeliveryPricing.quote(
            100.0, Fulfilment.DELIVERY,
            ShopProfile(deliveryFee = 0.0, freeDeliveryAbove = 0.0, minimumOrder = 0.0),
        )
        assertEquals(0.0, free.fee!!, 0.0)
        assertTrue(free.isFree)
        assertNull(free.freeAbove)
        assertNull(free.minimumOrder)
        // Invalid published values are ignored, not charged.
        val invalid = DeliveryPricing.quote(
            100.0, Fulfilment.DELIVERY,
            ShopProfile(deliveryFee = -50.0, freeDeliveryAbove = -1.0, minimumOrder = -1.0),
        )
        assertNull(invalid.fee)
        assertNull(invalid.freeAbove)
        assertNull(invalid.minimumOrder)
    }

    @Test
    fun prescriptionRejectionNotifiesOnceWithReason() {
        val rejected = status("received").copy(
            prescriptionStatus = "rejected",
            prescriptionRejectReason = "blurry photo",
            prescriptionReviewedAt = "2026-12-19T09:50:00Z",
        )
        val d = OrderNotifications.decide("received", rejected)
        assertTrue(d.shouldNotify)
        assertEquals("Prescription rejected", d.title)
        assertTrue(d.body.contains("genuine / new prescription"))
        assertTrue(d.body.contains("blurry photo"))
        // Same review stamp again: no re-notify.
        assertFalse(OrderNotifications.decide(d.persistStageKey, rejected).shouldNotify)
        // Parser carries the fields.
        val parsed = OrderStatusParser.parse("k", mapOf(
            "status" to "received",
            "prescription_status" to "rejected",
            "prescription_reject_reason" to "blurry photo",
            "prescription_reviewed_at" to "2026-12-19T09:50:00Z",
        ))
        assertTrue(parsed.isPrescriptionRejected)
        assertEquals("blurry photo", parsed.prescriptionRejectReason)
    }

    @Test
    fun prescriptionDoctorPatientNamesParseFromStatusDoc() {
        val parsed = OrderStatusParser.parse("k", mapOf(
            "status" to "received",
            "prescription_status" to "pending_review",
            "prescription_doctor_name" to "Dr. Ahmed Khan",
            "prescription_patient_name" to "Ali Ahmed",
        ))
        assertEquals("Dr. Ahmed Khan", parsed.prescriptionDoctorName)
        assertEquals("Ali Ahmed", parsed.prescriptionPatientName)
        // Legacy status docs without the fields parse blank, never crash.
        val legacy = OrderStatusParser.parse("k", mapOf("status" to "received"))
        assertEquals("", legacy.prescriptionDoctorName)
        assertEquals("", legacy.prescriptionPatientName)
    }
}
