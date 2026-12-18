package com.citypharmacy.customer

import com.citypharmacy.customer.model.OrderStatus
import org.junit.Assert.assertEquals
import org.junit.Test

class OrderStatusTest {
    private fun status(s: String, fulfilment: String = "delivery") =
        OrderStatus(idempotencyKey = "k", status = s, fulfilment = fulfilment)

    @Test
    fun invoicedIsPacked() {
        assertEquals(
            "Invoice generated — your medicines are packed",
            status("invoiced").friendlyStatus,
        )
        assertEquals(
            "Invoice generated — ready for pickup",
            status("invoiced", "pickup").friendlyStatus,
        )
        assertEquals("Dispatched — on the way", status("dispatched").friendlyStatus)
    }

    @Test
    fun timelineStepsDelivery() {
        assertEquals(0, status("received").timelineStep)
        assertEquals(0, status("accepted").timelineStep)
        assertEquals(1, status("invoiced").timelineStep)
        assertEquals(2, status("dispatched").timelineStep)
        assertEquals(3, status("delivered").timelineStep)
        assertEquals(4, status("delivered").timelineLabels.size)
    }

    @Test
    fun timelineStepsPickupSkipsDispatch() {
        assertEquals(3, status("invoiced", "pickup").timelineLabels.size)
        assertEquals(1, status("invoiced", "pickup").timelineStep)
        assertEquals(2, status("delivered", "pickup").timelineStep)
        assertEquals("Collected", status("delivered", "pickup").friendlyStatus)
    }

    @Test
    fun rejectedShowsReason() {
        val s = OrderStatus(
            idempotencyKey = "k", status = "rejected",
            rejectedReason = "Out of stock",
        )
        assertEquals("Could not be accepted: Out of stock", s.friendlyStatus)
        assertEquals(true, s.isCancelledOrRejected)
    }
}
