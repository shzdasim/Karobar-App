package com.citypharmacy.customer.model

import java.time.Instant
import java.util.Date

/**
 * Pure order-status logic: Firestore status-doc parsing (including the
 * live invoice snapshot), the canonical stage used for local
 * notifications, and customer-received eligibility. Android-free and
 * unit-tested; the ViewModel persists the last stage seen per order so
 * a change is notified once, even if it is first observed on relaunch.
 *
 * There is no FCM in this app: notifications are listener-driven, so
 * they can only fire while the app process/listener is alive, or when
 * the app is next opened and the listener observes a newer stage than
 * the one persisted on this phone.
 */

enum class OrderStage(val key: String, val label: String) {
    RECEIVED("received", "Received"),
    ACCEPTED("accepted", "Accepted"),
    PACKING("packing", "Being packed"),
    PACKED("packed", "Packed"),
    DISPATCHED("dispatched", "Dispatched"),
    DELIVERED("delivered", "Delivered"),
    COLLECTED("collected", "Collected"),
    CANCELLED("cancelled", "Cancelled"),
    UNKNOWN("unknown", "Updated"),
}

object OrderStages {
    /** Persisted baseline written when the order is placed on this phone. */
    const val PLACED_BASELINE = "placed"

    fun of(status: OrderStatus): OrderStage = of(status.status, status.isPickup)

    fun of(rawStatus: String, isPickup: Boolean = false): OrderStage =
        when (rawStatus.trim().lowercase()) {
            // The relay/desk has the order. "pending" is the status doc
            // existing before the desk accepts; the placed baseline in
            // the decision below is what separates that from the local
            // pre-submit state.
            "pending", "received", "under_review" -> OrderStage.RECEIVED
            "accepted", "confirmed" -> OrderStage.ACCEPTED
            "packing" -> OrderStage.PACKING
            "packed", "invoiced", "ready_for_pickup" -> OrderStage.PACKED
            "dispatched", "on_the_way" -> OrderStage.DISPATCHED
            "delivered" -> if (isPickup) OrderStage.COLLECTED else OrderStage.DELIVERED
            "collected" -> OrderStage.COLLECTED
            "cancelled", "rejected", "failed" -> OrderStage.CANCELLED
            else -> OrderStage.UNKNOWN
        }
}

data class OrderNotificationDecision(
    val shouldNotify: Boolean,
    /** Stage key to persist for this order after handling the snapshot. */
    val persistStageKey: String,
    val title: String = "",
    val body: String = "",
)

object OrderNotifications {
    /**
     * Decide for one observed snapshot.
     *
     * [previousStageKey] is the persisted stage for this order:
     *  - null: first observation ever on this phone (e.g. orders placed
     *    before this feature existed) — seed silently, never spam a
     *    backlog of old stages on update/reinstall.
     *  - [OrderStages.PLACED_BASELINE]: this phone placed the order and
     *    no desk stage has been observed yet — the first real stage
     *    (Received onwards) notifies.
     *  - a stage key: notify only when the canonical stage changed, so
     *    alias rewrites (accepted -> confirmed, invoiced -> packed) and
     *    invoice-only updates do not re-notify.
     */
    fun decide(previousStageKey: String?, status: OrderStatus): OrderNotificationDecision {
        val stage = OrderStages.of(status)
        // Prescription rejection (Malik 2026-12-19): notify once per
        // review stamp, even though the order stage itself is unchanged.
        val rxKey = if (status.isPrescriptionRejected) {
            "rx-rejected:" + status.prescriptionReviewedAt.ifBlank {
                status.prescriptionRejectReason
            }
        } else ""
        val persistKey = stage.key + if (rxKey.isNotBlank()) "|$rxKey" else ""
        if (rxKey.isNotBlank() && previousStageKey != null &&
            previousStageKey != persistKey &&
            !previousStageKey.endsWith(rxKey)
        ) {
            val reason = status.prescriptionRejectReason
            return OrderNotificationDecision(
                shouldNotify = true,
                persistStageKey = persistKey,
                title = "Prescription rejected",
                body = "Please upload a genuine / new prescription" +
                    (if (reason.isNotBlank()) " — $reason" else "") +
                    (if (status.reference.isNotBlank()) " · Order no: ${status.reference}" else ""),
            )
        }
        if (stage == OrderStage.UNKNOWN) {
            // Never overwrite a known stage with an unrecognised one.
            return OrderNotificationDecision(
                shouldNotify = false,
                persistStageKey = previousStageKey ?: persistKey,
            )
        }
        val shouldNotify = previousStageKey != null &&
            previousStageKey.substringBefore("|") != stage.key
        if (!shouldNotify) {
            return OrderNotificationDecision(
                shouldNotify = false,
                persistStageKey = persistKey,
            )
        }
        val title = when (stage) {
            OrderStage.RECEIVED -> "Order received"
            OrderStage.ACCEPTED -> "Order accepted"
            OrderStage.PACKING -> "Your order is being packed"
            OrderStage.PACKED ->
                if (status.isPickup) "Ready for pickup" else "Order packed"
            OrderStage.DISPATCHED -> "Order dispatched"
            OrderStage.DELIVERED -> "Order delivered"
            OrderStage.COLLECTED -> "Order collected"
            OrderStage.CANCELLED -> "Order update"
            OrderStage.UNKNOWN -> "Order update"
        }
        val details = mutableListOf(status.friendlyStatus)
        if (status.reference.isNotBlank()) {
            details += "Order no: ${status.reference}"
        }
        if (status.invoiceNumber.isNotBlank()) {
            details += "Invoice no: ${status.invoiceNumber}"
        }
        status.invoiceTotal?.let { details += "Invoice total: ${formatRs(it)}" }
        return OrderNotificationDecision(
            shouldNotify = true,
            persistStageKey = persistKey,
            title = title,
            body = details.joinToString(" · "),
        )
    }
}

object CustomerReceived {
    /**
     * The customer may confirm receipt once the order is on its way
     * (Dispatched — the rider may have handed it over before the desk
     * marks Delivered) or after Delivered/Collected, and only until
     * they have already confirmed.
     */
    fun canMarkReceived(status: OrderStatus?): Boolean {
        if (status == null || status.isReceivedConfirmed) return false
        return OrderStages.of(status) in setOf(
            OrderStage.DISPATCHED,
            OrderStage.DELIVERED,
            OrderStage.COLLECTED,
        )
    }
}

/**
 * Parses customer_order_status/<idempotency_key>. Exact published
 * invoice field names win: invoice_total, discount_amount,
 * delivery_fee, invoice_no, invoice_items
 * [{name, qty, unit_price, line_total, is_free}] and
 * customer_received_at. Legacy confirmed_total / sale_invoice_number /
 * coupon_discount remain fallbacks so older status docs still render.
 * Malformed money/quantities are dropped (null), never guessed.
 */
object OrderStatusParser {

    fun parse(key: String, map: Map<String, Any?>): OrderStatus = OrderStatus(
        idempotencyKey = key,
        status = cleanString(map["status"]) ?: "pending",
        reference = cleanString(map["reference"]) ?: "",
        message = cleanString(map["message"]) ?: cleanString(map["note"]) ?: "",
        confirmedTotal = money(map["confirmed_total"]),
        deliveryFee = money(map["delivery_fee"]),
        fulfilment = cleanString(map["fulfilment"]) ?: "",
        invoiceNumber = cleanString(map["invoice_no"])
            ?: cleanString(map["sale_invoice_number"])
            ?: cleanString(map["invoice_number"])
            ?: "",
        rejectedReason = cleanString(map["rejected_reason"]) ?: "",
        couponCode = cleanString(map["coupon_code"]) ?: "",
        couponDiscount = money(
            map["coupon_discount"] ?: map["coupon_discount_amount"]
        )?.takeIf { it > 0 },
        invoiceTotal = money(map["invoice_total"]),
        discountAmount = money(map["discount_amount"])?.takeIf { it > 0 },
        invoiceItems = parseInvoiceItems(map["invoice_items"]),
        customerReceivedAt = instantString(map["customer_received_at"]) ?: "",
        prescriptionStatus = cleanString(map["prescription_status"]) ?: "",
        prescriptionDoctorName = cleanString(map["prescription_doctor_name"]) ?: "",
        prescriptionPatientName = cleanString(map["prescription_patient_name"]) ?: "",
        prescriptionRejectReason = cleanString(map["prescription_reject_reason"]) ?: "",
        prescriptionReviewedAt = instantString(map["prescription_reviewed_at"]) ?: "",
    )

    fun parseInvoiceItems(raw: Any?): List<InvoiceItem> {
        val rows = raw as? List<*> ?: return emptyList()
        return rows.mapNotNull { entry ->
            @Suppress("UNCHECKED_CAST")
            val row = entry as? Map<String, Any?> ?: return@mapNotNull null
            val name = cleanString(row["name"]) ?: return@mapNotNull null
            val qty = number(row["qty"])?.takeIf { it > 0 } ?: return@mapNotNull null
            val isFree = boolean(row["is_free"]) ?: false
            val unitPrice = money(row["unit_price"])
            val lineTotal = money(row["line_total"])
                ?: if (isFree) 0.0 else unitPrice?.let { it * qty }
            InvoiceItem(
                name = name,
                qty = qty,
                unitPrice = unitPrice,
                lineTotal = lineTotal,
                isFree = isFree,
            )
        }
    }

    /** Non-negative finite money from a Number or numeric string. */
    internal fun money(value: Any?): Double? =
        number(value)?.takeIf { it >= 0 }

    internal fun number(value: Any?): Double? = when (value) {
        is Number -> value.toDouble()
        is String -> value.trim().replace(",", "").toDoubleOrNull()
        else -> null
    }?.takeIf { it.isFinite() }

    private fun boolean(value: Any?): Boolean? = when (value) {
        is Boolean -> value
        is Number -> value.toInt() != 0
        is String -> when (value.trim().lowercase()) {
            "true", "yes", "1" -> true
            "false", "no", "0" -> false
            else -> null
        }
        else -> null
    }

    private fun cleanString(value: Any?): String? =
        (value as? String)?.trim()?.takeIf { it.isNotEmpty() && it != "null" }
            ?: (value as? Number)?.let {
                // Invoice/reference numbers may be published numerically.
                if (it.toDouble() % 1.0 == 0.0) it.toLong().toString() else it.toString()
            }

    /**
     * customer_received_at may arrive as an ISO string (what a pending
     * local write looks like after our optimistic update), epoch
     * seconds/millis, a Date, or a Firestore Timestamp already
     * converted by the repository. A {seconds|_seconds} map is also
     * accepted defensively.
     */
    internal fun instantString(value: Any?): String? = when (value) {
        null -> null
        is String -> value.trim().takeIf { it.isNotEmpty() && it != "null" }
        is Date -> Instant.ofEpochMilli(value.time).toString()
        is Number -> {
            val raw = value.toLong()
            when {
                raw <= 0 -> null
                raw < 100_000_000_000L -> Instant.ofEpochSecond(raw).toString()
                else -> Instant.ofEpochMilli(raw).toString()
            }
        }
        is Map<*, *> -> {
            @Suppress("UNCHECKED_CAST")
            val map = value as Map<String, Any?>
            val seconds = number(map["seconds"] ?: map["_seconds"])?.toLong()
            seconds?.takeIf { it > 0 }?.let { Instant.ofEpochSecond(it).toString() }
        }
        else -> null
    }
}
