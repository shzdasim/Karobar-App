package com.citypharmacy.customer.model

/**
 * Firestore contract with desktop Karobar (same Firebase relay idea as Booker).
 *
 * Collections:
 *  - customer_catalogue_manifest / doc "manifest": { manifest: {...}, profile: {...} }
 *  - customer_catalogue_chunks   / chunk docs:     { products: [ <row>, ... ], ... }
 *  - customer_orders             / doc id = idempotency_key:
 *        { relay_status: "pending", uid: <anon uid>, payload: <order> }
 *  - customer_order_status       / doc id = idempotency_key (app reads its own)
 *  - customer_otp_requests       / doc id = requestId (app creates + listens
 *        to its own; shop sends the WhatsApp code and answers on the doc —
 *        see WhatsAppOtp.kt for the exact contract)
 *
 * Catalogue row:
 *  { id, name, formulation, pack_label, brand, category,
 *    sell_options: [{ kind: "unit"|"pack", label, price }],
 *    mrp_pack_price, mrp_unit_price, pack_units,
 *    availability: "available"|"not_available", image_url,
 *    requires_prescription: Boolean }   // narcotics only — every other
 *                                       // medicine is listed and orderable
 *                                       // without a prescription.
 *
 * Order payload:
 *  { idempotency_key, customer: { name, phone, address, area },
 *    fulfilment: "delivery"|"pickup",
 *    payment_method: "cod"|"pay_at_pickup",
 *    lines: [{ product_id, sell_kind: "unit"|"pack", qty }],
 *    prescription_refs: [String],
 *    prescription_files: [{ storage_path, file_name, content_type,
 *                           size_bytes, uploaded_at, relay, upload_id,
 *                           sha256, chunk_count }] }
 *
 * Prescription files (controlled/narcotic lines only) are uploaded
 * through a Firestore chunked-base64 relay
 * (customer_prescription_uploads/{uploadId} + chunks subcollection —
 * no Firebase Storage / Blaze plan needed; images compressed
 * on-device, PDFs up to 3 MB). storage_path is the logical
 * prescriptions/{uid}/{orderDraftId}/{uploadId}-{file_name} identifier
 * binding the upload to this draft (orderDraftId IS the
 * idempotency_key); relay/upload_id/sha256/chunk_count say where the
 * bytes are and how the desktop verifies them. The order doc carries
 * the metadata above only — never a public/download URL. Desktop
 * Karobar reassembles the chunks with the Admin SDK, verifies
 * size+sha256, stores the file locally and deletes the cloud copy.
 *
 * Stock quantity is NEVER sent or shown — availability only.
 */

data class SellOption(
    val kind: String,          // "unit" | "pack"
    val label: String,
    val price: Double,
)

data class Product(
    val id: String,
    val name: String,
    val formulation: String = "",
    val packLabel: String = "",
    val brand: String = "",
    val category: String = "",
    val sellOptions: List<SellOption> = emptyList(),
    val available: Boolean = true,
    val imageUrl: String = "",
    /** MRP = our sale price (Malik); pack and unit both listed. */
    val mrpPackPrice: Double? = null,
    val mrpUnitPrice: Double? = null,
    /** Units inside one pack, when published. */
    val packUnits: Int? = null,
    val requiresPrescription: Boolean = false, // narcotic only
) {
    val displayPrice: Double? get() = sellOptions.minOfOrNull { it.price }
}

data class ShopProfile(
    val name: String = "City Pharmacy",
    val tagline: String = "",
    val phone: String = "",
    val whatsappPhone: String = "",
    val address: String = "",
    val licenseNumber: String = "",
    val openTime: String = "",
    val closeTime: String = "",
    /** Null = not published; never guess open/closed. */
    val openNow: Boolean? = null,
    val deliveryFee: Double? = null,
    val freeDeliveryAbove: Double? = null,
    val minimumOrder: Double? = null,
    val deliveryAreasNote: String = "",
    // Fail-safe defaults (2026-12-21 strict parser): ordering paths
    // stay closed until the published profile explicitly opens them
    // with Boolean true — the publisher always sends these fields,
    // so a missing/garbage value means a damaged snapshot, not an
    // older shop that should keep taking orders.
    val pickupEnabled: Boolean = false,
    val deliveryEnabled: Boolean = false,
    val orderingEnabled: Boolean = false,
    /** Phase 4: published pharmacist hours; "" = not published. */
    val pharmacistHours: String = "",
    /** Phase 5: published Google review link; "" = prompt stays hidden. */
    val googleReviewUrl: String = "",
    /** Published shop pin, when the desktop sends one. */
    val latitude: Double? = null,
    val longitude: Double? = null,
    val merchandising: Merchandising = Merchandising(),
) {
    /** Best number for WhatsApp (published WhatsApp number wins). */
    val contactPhone: String get() = whatsappPhone.ifBlank { phone }

    val hoursLabel: String
        get() = if (openTime.isNotBlank() && closeTime.isNotBlank()) {
            "$openTime – $closeTime"
        } else {
            ""
        }
}

data class Catalogue(
    val version: String = "",
    val profile: ShopProfile = ShopProfile(),
    val products: List<Product> = emptyList(),
    /** Real deals from profile/manifest `deals` (see Deals.kt). */
    val deals: List<Deal> = emptyList(),
) {
    val productsById: Map<String, Product> get() = products.associateBy { it.id }
}

data class CartLine(
    val product: Product,
    val option: SellOption,
    val qty: Int,
) {
    val key: String get() = "${product.id}:${option.kind}"
    val lineTotal: Double get() = option.price * qty
}

enum class Fulfilment(val wire: String, val paymentMethod: String, val label: String) {
    DELIVERY("delivery", "cod", "Home delivery"),
    PICKUP("pickup", "pay_at_pickup", "Pickup from shop"),
}

/** One uploaded prescription file, as carried in the order payload. */
data class PrescriptionFileMetadata(
    val storagePath: String,   // logical: prescriptions/{uid}/{orderDraftId}/{uploadId}-{file_name}
    val fileName: String,      // sanitised name, canonical extension (.jpg if recompressed)
    val contentType: String,   // image/jpeg | image/png | image/webp | application/pdf
    val sizeBytes: Long,       // relayed bytes (after compression)
    val uploadedAt: String,    // ISO-8601 UTC instant, e.g. 2026-12-16T07:51:28Z
    val relay: String = "firestore",
    val uploadId: String = "", // customer_prescription_uploads doc id (= attachment id)
    val sha256: String = "",   // hex SHA-256 of the relayed bytes
    val chunkCount: Int = 0,
)

enum class PrescriptionUploadState { UPLOADING, UPLOADED, FAILED, CANCELLED }

/**
 * A prescription file attached at checkout. [uri] is the local
 * content:// (gallery/PDF picker) or FileProvider uri (camera capture)
 * used for the preview thumbnail and for retry — it is never sent to
 * Firestore; only [metadata] (once uploaded) goes into the order.
 */
data class PrescriptionAttachment(
    val id: String,                    // fileId (UUID), part of the storage path
    val uri: String,
    val fileName: String,
    val contentType: String,
    val sizeBytes: Long,
    val state: PrescriptionUploadState = PrescriptionUploadState.UPLOADING,
    val progressPercent: Int = 0,      // 0..100 while UPLOADING
    val error: String? = null,         // user-readable, when FAILED
    val metadata: PrescriptionFileMetadata? = null, // set when UPLOADED
    val localPath: String? = null,     // camera capture file to clean up, if any
) {
    val isPdf: Boolean get() = contentType == "application/pdf"
}

data class CustomerDetails(
    val name: String,
    val phone: String,
    val address: String,
    val area: String,
    /** Phase 3: saved-address label + map pin, when chosen. */
    val addressLabel: String = "",
    val latitude: Double? = null,
    val longitude: Double? = null,
)

/** One line of the pharmacy-published invoice snapshot. */
data class InvoiceItem(
    val name: String,
    val qty: Double,
    val unitPrice: Double? = null,
    val lineTotal: Double? = null,
    val isFree: Boolean = false,
)

/** Status written back by desktop Karobar into customer_order_status/<key>. */
data class OrderStatus(
    val idempotencyKey: String,
    // "placed" = local/synthetic only: no status doc from the desk yet.
    val status: String = "placed",
    val reference: String = "",          // e.g. CP-2026-0001, once the desk accepts
    val message: String = "",
    val confirmedTotal: Double? = null,
    val deliveryFee: Double? = null,
    val fulfilment: String = "",         // delivery | pickup
    val invoiceNumber: String = "",      // sale invoice no. once packed
    val rejectedReason: String = "",
    /** Phase 3 coupon outcome, once the pharmacy confirms it. */
    val couponCode: String = "",
    val couponDiscount: Double? = null,
    /** Live invoice snapshot fields (invoice_total etc.), when published. */
    val invoiceTotal: Double? = null,
    val discountAmount: Double? = null,
    val invoiceItems: List<InvoiceItem> = emptyList(),
    /** ISO instant the customer confirmed receipt; "" = not confirmed. */
    val customerReceivedAt: String = "",
    val prescriptionStatus: String = "",
    val prescriptionDoctorName: String = "",
    val prescriptionPatientName: String = "",
    val prescriptionRejectReason: String = "",
    val prescriptionReviewedAt: String = "",
) {
    /** Invoice total wins over the earlier confirmed/order total. */
    fun displayTotal(fallback: Double): Double =
        invoiceTotal ?: confirmedTotal ?: fallback

    /** Published invoice discount wins over the coupon-only amount. */
    val effectiveDiscount: Double?
        get() = discountAmount ?: couponDiscount

    val hasInvoice: Boolean
        get() = invoiceItems.isNotEmpty() || invoiceTotal != null ||
            invoiceNumber.isNotBlank()

    val isReceivedConfirmed: Boolean get() = customerReceivedAt.isNotBlank()
    val isPrescriptionRejected: Boolean
        get() = prescriptionStatus.equals("rejected", ignoreCase = true)

    val isPickup: Boolean get() = fulfilment.equals("pickup", ignoreCase = true)
    /** Delivered (or Collected for pickup) — review/refill moment. */
    val isDeliveredOrCollected: Boolean
        get() = status.lowercase() in setOf("delivered", "collected")
    val isCancelledOrRejected: Boolean
        get() = status.lowercase() in setOf("cancelled", "rejected", "failed")

    // Malik 2026-12-18 stages, same words as the desk:
    // Received -> Invoice generated / Packed -> Dispatched -> Delivered.
    val friendlyStatus: String
        get() = when (status.lowercase()) {
            "placed", "pending", "received", "under_review" ->
                "Order received — waiting for the pharmacy"
            "accepted", "confirmed" -> "Accepted by City Pharmacy"
            "packing" -> "Being packed"
            "packed", "invoiced" -> if (isPickup) {
                "Invoice generated — ready for pickup"
            } else {
                "Invoice generated — your medicines are packed"
            }
            "ready_for_pickup" -> "Ready for pickup"
            "dispatched", "on_the_way" -> "Dispatched — on the way"
            "delivered" -> if (isPickup) "Collected" else "Delivered"
            "collected" -> "Collected"
            "cancelled" -> "Cancelled"
            "rejected", "failed" -> if (rejectedReason.isNotBlank()) {
                "Could not be accepted: $rejectedReason"
            } else {
                "Could not be accepted — please call the pharmacy"
            }
            else -> status.replace('_', ' ').replaceFirstChar { it.uppercase() }
        }

    /** Timeline labels for this order (pickup skips Dispatched). */
    val timelineLabels: List<String>
        get() = if (isPickup) {
            listOf("Received", "Invoice generated / Ready for pickup", "Collected")
        } else {
            listOf("Received", "Invoice generated / Packed", "Dispatched", "Delivered")
        }

    /** Index of the current timeline step; earlier steps are done. */
    val timelineStep: Int
        get() {
            val last = timelineLabels.lastIndex
            return when (status.lowercase()) {
                "placed", "pending", "received", "under_review", "accepted",
                "confirmed", "packing" -> 0
                "invoiced", "packed", "ready_for_pickup" -> 1
                "dispatched", "on_the_way" -> if (isPickup) 1 else 2
                "delivered", "collected" -> last
                else -> 0
            }
        }
}

fun formatRs(amount: Double): String =
    if (amount % 1.0 == 0.0) "Rs ${amount.toLong()}" else "Rs %.2f".format(amount)
