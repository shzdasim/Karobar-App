package com.citypharmacy.customer.model

import java.net.URLDecoder
import java.net.URLEncoder
import kotlin.math.round

/**
 * Phase 3-5 pure logic (Malik 2026-12-18): cart persistence, saved
 * addresses, delivery-fee honesty, coupon entry, prescription refs,
 * local order history / reorder / refill reminders and the Google
 * review prompt. Everything here is Android-free and unit-tested;
 * storage is SharedPreferences strings encoded by [LocalCodec] so no
 * JSON library (and no fake server state) is needed. Local data is
 * exactly that — local to this phone, labelled as such in the UI.
 */

// ---------------------------------------------------------------- codec

/**
 * Tiny record codec for SharedPreferences: fields are URL-encoded,
 * joined by tabs, records by newlines. Malformed rows are skipped,
 * never crash and never invent data.
 */
object LocalCodec {
    fun encode(records: List<List<String>>): String =
        records.joinToString("\n") { record ->
            record.joinToString("\t") { URLEncoder.encode(it, "UTF-8") }
        }

    fun decode(raw: String?): List<List<String>> {
        if (raw.isNullOrBlank()) return emptyList()
        return raw.split("\n").mapNotNull { line ->
            if (line.isBlank()) return@mapNotNull null
            runCatching {
                line.split("\t").map { URLDecoder.decode(it, "UTF-8") }
            }.getOrNull()
        }
    }

    fun encodeStrings(values: List<String>): String =
        encode(values.map { listOf(it) })

    fun decodeStrings(raw: String?): List<String> =
        decode(raw).mapNotNull { it.firstOrNull()?.takeIf { v -> v.isNotBlank() } }
}

// ------------------------------------------------------------------ cart

data class PersistedCartLine(val productId: String, val kind: String, val qty: Int)

object CartPersistence {
    const val MAX_QTY = 99

    fun encode(cart: List<CartLine>): String = LocalCodec.encode(
        cart.map { listOf(it.product.id, it.option.kind, it.qty.toString()) }
    )

    fun decode(raw: String?): List<PersistedCartLine> =
        LocalCodec.decode(raw).mapNotNull { fields ->
            if (fields.size < 3) return@mapNotNull null
            val qty = fields[2].toIntOrNull()?.coerceIn(1, MAX_QTY)
                ?: return@mapNotNull null
            PersistedCartLine(fields[0], fields[1], qty)
                .takeIf { it.productId.isNotBlank() && it.kind.isNotBlank() }
        }.distinctBy { "${it.productId}:${it.kind}" }

    /**
     * Rebuilds the cart from the CURRENT catalogue (current prices,
     * current availability). Lines whose product/kind vanished or is
     * now Not Available are dropped — never resurrected at a stale
     * price the pharmacy no longer publishes.
     */
    fun restore(raw: String?, productsById: Map<String, Product>): List<CartLine> =
        decode(raw).mapNotNull { saved ->
            val product = productsById[saved.productId] ?: return@mapNotNull null
            if (!product.available) return@mapNotNull null
            val option = product.sellOptions.firstOrNull {
                it.kind.equals(saved.kind, ignoreCase = true)
            } ?: return@mapNotNull null
            CartLine(product, option, saved.qty)
        }
}

// -------------------------------------------------------------- addresses

data class SavedAddress(
    val id: String,
    val label: String = "Home",
    val address: String,
    val area: String = "",
    val latitude: Double? = null,
    val longitude: Double? = null,
    val isDefault: Boolean = false,
) {
    val hasPin: Boolean get() = latitude != null && longitude != null
    val summary: String
        get() = listOf(address, area).filter { it.isNotBlank() }.joinToString(", ")
}

object AddressBook {
    fun encode(addresses: List<SavedAddress>): String = LocalCodec.encode(
        addresses.map {
            listOf(
                it.id, it.label, it.address, it.area,
                it.latitude?.toString() ?: "", it.longitude?.toString() ?: "",
                if (it.isDefault) "1" else "0",
            )
        }
    )

    fun decode(raw: String?): List<SavedAddress> =
        LocalCodec.decode(raw).mapNotNull { f ->
            if (f.size < 3 || f[0].isBlank() || f[2].isBlank()) return@mapNotNull null
            SavedAddress(
                id = f[0],
                label = f[1].ifBlank { "Home" },
                address = f[2],
                area = f.getOrElse(3) { "" },
                latitude = validLatitude(f.getOrElse(4) { "" }.toDoubleOrNull()),
                longitude = validLongitude(f.getOrElse(5) { "" }.toDoubleOrNull()),
                isDefault = f.getOrElse(6) { "0" } == "1",
            )
        }.let { normaliseDefaults(it) }

    /** Exactly one default when any address exists (first wins ties). */
    fun normaliseDefaults(addresses: List<SavedAddress>): List<SavedAddress> {
        if (addresses.isEmpty()) return addresses
        val defaultId = addresses.firstOrNull { it.isDefault }?.id ?: addresses.first().id
        return addresses.map { it.copy(isDefault = it.id == defaultId) }
    }

    /** Insert or replace by id; a new first address becomes default. */
    fun upsert(addresses: List<SavedAddress>, address: SavedAddress): List<SavedAddress> {
        val exists = addresses.any { it.id == address.id }
        val merged = if (exists) {
            addresses.map { if (it.id == address.id) address else it }
        } else {
            addresses + address
        }
        val withDefault = when {
            address.isDefault ->
                merged.map { it.copy(isDefault = it.id == address.id) }
            merged.none { it.isDefault } ->
                merged.mapIndexed { i, a -> a.copy(isDefault = i == 0) }
            else -> merged
        }
        return normaliseDefaults(withDefault)
    }

    fun delete(addresses: List<SavedAddress>, id: String): List<SavedAddress> =
        normaliseDefaults(addresses.filterNot { it.id == id })

    fun setDefault(addresses: List<SavedAddress>, id: String): List<SavedAddress> =
        if (addresses.none { it.id == id }) addresses
        else addresses.map { it.copy(isDefault = it.id == id) }

    fun validLatitude(value: Double?): Double? =
        value?.takeIf { it.isFinite() && it in -90.0..90.0 }

    fun validLongitude(value: Double?): Double? =
        value?.takeIf { it.isFinite() && it in -180.0..180.0 }

    fun parseLatitude(text: String): Double? = validLatitude(text.trim().toDoubleOrNull())
    fun parseLongitude(text: String): Double? = validLongitude(text.trim().toDoubleOrNull())

    /** "31.565682, 74.314183" for display; empty when no pin. */
    fun pinLabel(latitude: Double?, longitude: Double?): String =
        if (latitude != null && longitude != null) {
            "%.6f, %.6f".format(latitude, longitude)
        } else {
            ""
        }

    /** Map link for the shop / a pin — only from published/entered data. */
    fun mapsUrl(latitude: Double?, longitude: Double?, query: String): String? = when {
        latitude != null && longitude != null ->
            "https://www.openstreetmap.org/?mlat=$latitude&mlon=$longitude#map=17/$latitude/$longitude"
        query.isNotBlank() ->
            "https://www.openstreetmap.org/search?query=" +
                URLEncoder.encode(query, "UTF-8").replace("+", "%20")
        else -> null
    }
}

// -------------------------------------------------------- delivery pricing

/**
 * Honest delivery quote from the PUBLISHED profile only. A fee the
 * pharmacy has not published stays null ("confirmed by the pharmacy")
 * — it is never guessed as Rs 0.
 */
data class DeliveryQuote(
    val fulfilment: Fulfilment,
    /** Null = not published, pharmacy confirms. 0 = genuinely free. */
    val fee: Double?,
    val freeAbove: Double?,
    /** Rs still needed for free delivery; null when not applicable. */
    val amountToFree: Double?,
    /** 0..1 progress toward free delivery; null when no threshold. */
    val freeProgress: Float?,
    val minimumOrder: Double?,
    /** Rs below the published minimum (delivery only); 0 = met/none. */
    val minimumShortfall: Double,
) {
    val isFree: Boolean get() = fee != null && fee <= 0.0
    val meetsMinimum: Boolean get() = minimumShortfall <= 0.0

    val feeLabel: String
        get() = when {
            fulfilment == Fulfilment.PICKUP -> "No delivery fee (pickup)"
            fee == null -> "Delivery fee confirmed by the pharmacy"
            fee <= 0.0 -> "FREE delivery"
            else -> "Delivery fee ${formatRs(fee)}"
        }

    val progressLabel: String?
        get() = when {
            fulfilment == Fulfilment.PICKUP -> null
            freeAbove == null -> null
            amountToFree != null && amountToFree > 0 ->
                "Add ${formatRs(amountToFree)} more for FREE delivery " +
                    "(free above ${formatRs(freeAbove)})"
            else -> "You have FREE delivery (orders above ${formatRs(freeAbove)})"
        }

    val minimumLabel: String?
        get() = when {
            fulfilment == Fulfilment.PICKUP -> null
            minimumOrder == null || minimumOrder <= 0 -> null
            minimumShortfall > 0 ->
                "Minimum delivery order is ${formatRs(minimumOrder)} — " +
                    "add ${formatRs(minimumShortfall)} more, or choose pickup."
            else -> "Minimum order ${formatRs(minimumOrder)} met."
        }
}

object DeliveryPricing {
    fun quote(
        medicinesTotal: Double,
        fulfilment: Fulfilment,
        profile: ShopProfile,
    ): DeliveryQuote {
        val freeAbove = profile.freeDeliveryAbove?.takeIf { it > 0 }
        val minimum = profile.minimumOrder?.takeIf { it > 0 }
        if (fulfilment == Fulfilment.PICKUP) {
            return DeliveryQuote(
                fulfilment, fee = 0.0, freeAbove = freeAbove,
                amountToFree = null, freeProgress = null,
                minimumOrder = minimum, minimumShortfall = 0.0,
            )
        }
        val fee = when {
            freeAbove != null && medicinesTotal >= freeAbove -> 0.0
            else -> profile.deliveryFee?.takeIf { it >= 0 }
        }
        return DeliveryQuote(
            fulfilment = fulfilment,
            fee = fee,
            freeAbove = freeAbove,
            amountToFree = freeAbove?.let { round2(maxOf(0.0, it - medicinesTotal)) },
            freeProgress = freeAbove?.let {
                (medicinesTotal / it).coerceIn(0.0, 1.0).toFloat()
            },
            minimumOrder = minimum,
            minimumShortfall = minimum?.let {
                round2(maxOf(0.0, it - medicinesTotal))
            } ?: 0.0,
        )
    }

    internal fun round2(value: Double): Double = round(value * 100.0) / 100.0
}

// ----------------------------------------------------------------- coupon

object Coupon {
    private val VALID = Regex("[A-Z0-9][A-Z0-9_-]{2,31}")

    /** Normalised code, "" for blank, null for characters we won't send. */
    fun normalize(raw: String): String? {
        val code = raw.trim().uppercase().replace(" ", "")
        if (code.isEmpty()) return ""
        return code.takeIf { VALID.matches(it) }
    }

    /**
     * Coupon codes are NOT published to the app, so there is no honest
     * preview discount: the code travels with the order and any
     * discount appears on the pharmacy-confirmed total / status.
     */
    const val HONEST_NOTE =
        "Coupon is checked by the pharmacy when they confirm your order. " +
            "Any discount will show on your confirmed total — the app " +
            "cannot preview it."
}

// ------------------------------------------------------------- Rx gating

object PrescriptionGate {
    /**
     * A prescription is required when a PAID line is controlled OR a
     * deal earns a FREE controlled medicine — a free narcotic is
     * still a narcotic and must never bypass the Rx gate.
     */
    fun requiresPrescription(cart: List<CartLine>, pricing: CartPricing): Boolean =
        cart.any { it.product.requiresPrescription } ||
            pricing.freeLines.any { it.product?.requiresPrescription == true }

    fun freeNarcoticNames(pricing: CartPricing): List<String> =
        pricing.freeLines
            .filter { it.product?.requiresPrescription == true }
            .map { it.name }
            .distinct()

    fun warning(cart: List<CartLine>, pricing: CartPricing): String? {
        val free = freeNarcoticNames(pricing)
        val paid = cart.any { it.product.requiresPrescription }
        return when {
            free.isNotEmpty() && !paid ->
                "Your deal earns ${free.joinToString(", ")} FREE — it is a " +
                    "controlled (narcotic) medicine, so a valid prescription " +
                    "is required at checkout before it can be supplied."
            free.isNotEmpty() && paid ->
                "Your cart and your free deal item include controlled " +
                    "(narcotic) medicines — a valid prescription is required " +
                    "at checkout."
            paid ->
                "Your cart contains a controlled (narcotic) medicine — a " +
                    "valid prescription is required at checkout."
            else -> null
        }
    }
}

// ---------------------------------------------------------- order history

data class PlacedOrderLine(
    val productId: String,
    val name: String,
    val kind: String,
    val optionLabel: String,
    val qty: Int,
    val unitPrice: Double,
    val requiresPrescription: Boolean = false,
) {
    val lineTotal: Double get() = unitPrice * qty
}

/** An order this phone placed, kept locally for history/reorder. */
data class PlacedOrder(
    val key: String,                 // idempotency key = status doc id
    val placedAtMillis: Long,
    val fulfilment: String,          // delivery | pickup
    val medicinesTotal: Double,
    val lines: List<PlacedOrderLine> = emptyList(),
    val couponCode: String = "",
    val orderNote: String = "",
    val addressLabel: String = "",
) {
    val itemCount: Int get() = lines.sumOf { it.qty }
    val summary: String
        get() = lines.joinToString(", ") { "${it.name} × ${it.qty}" }
}

object OrderHistory {
    const val MAX_ORDERS = 30

    fun encode(orders: List<PlacedOrder>): String = LocalCodec.encode(
        orders.take(MAX_ORDERS).map { order ->
            listOf(
                order.key,
                order.placedAtMillis.toString(),
                order.fulfilment,
                order.medicinesTotal.toString(),
                order.couponCode,
                order.orderNote,
                order.addressLabel,
                LocalCodec.encode(order.lines.map { line ->
                    listOf(
                        line.productId, line.name, line.kind, line.optionLabel,
                        line.qty.toString(), line.unitPrice.toString(),
                        if (line.requiresPrescription) "1" else "0",
                    )
                }),
            )
        }
    )

    fun decode(raw: String?): List<PlacedOrder> =
        LocalCodec.decode(raw).mapNotNull { f ->
            if (f.size < 4 || f[0].isBlank()) return@mapNotNull null
            PlacedOrder(
                key = f[0],
                placedAtMillis = f[1].toLongOrNull() ?: 0L,
                fulfilment = f[2].ifBlank { "delivery" },
                medicinesTotal = f[3].toDoubleOrNull() ?: 0.0,
                couponCode = f.getOrElse(4) { "" },
                orderNote = f.getOrElse(5) { "" },
                addressLabel = f.getOrElse(6) { "" },
                lines = LocalCodec.decode(f.getOrElse(7) { "" }).mapNotNull { l ->
                    if (l.size < 6 || l[0].isBlank()) return@mapNotNull null
                    PlacedOrderLine(
                        productId = l[0],
                        name = l[1],
                        kind = l[2],
                        optionLabel = l[3],
                        qty = (l[4].toIntOrNull() ?: 1).coerceIn(1, CartPersistence.MAX_QTY),
                        unitPrice = l[5].toDoubleOrNull() ?: 0.0,
                        requiresPrescription = l.getOrElse(6) { "0" } == "1",
                    )
                },
            )
        }.distinctBy { it.key }.sortedByDescending { it.placedAtMillis }

    /** Newest first, deduped by key (a retried submit never doubles). */
    fun add(orders: List<PlacedOrder>, order: PlacedOrder): List<PlacedOrder> =
        (listOf(order) + orders.filterNot { it.key == order.key })
            .sortedByDescending { it.placedAtMillis }
            .take(MAX_ORDERS)

    data class ReorderResult(
        val cart: List<CartLine>,
        val addedLines: Int,
        val skippedNames: List<String>,
    )

    /**
     * Puts an old order's paid lines back into the cart at TODAY'S
     * published price/availability. Unavailable or vanished items are
     * reported by name, never silently dropped or repriced in secret.
     * Free deal items are not stored, so they are re-earned by the
     * deal engine, not added as paid lines.
     */
    fun reorder(
        order: PlacedOrder,
        cart: List<CartLine>,
        productsById: Map<String, Product>,
    ): ReorderResult {
        var result = cart
        var added = 0
        val skipped = mutableListOf<String>()
        for (line in order.lines) {
            val product = productsById[line.productId]
            val option = product?.sellOptions?.firstOrNull {
                it.kind.equals(line.kind, ignoreCase = true)
            }
            if (product == null || !product.available || option == null) {
                skipped += line.name
                continue
            }
            val existing = result.find {
                it.product.id == product.id && it.option.kind == option.kind
            }
            result = if (existing == null) {
                result + CartLine(
                    product, option,
                    line.qty.coerceIn(1, CartPersistence.MAX_QTY),
                )
            } else {
                result.map {
                    if (it.key == existing.key) {
                        it.copy(
                            qty = (it.qty + line.qty)
                                .coerceIn(1, CartPersistence.MAX_QTY)
                        )
                    } else {
                        it
                    }
                }
            }
            added++
        }
        return ReorderResult(result, added, skipped.distinct())
    }
}

// --------------------------------------------------------- refill reminder

data class RefillReminder(
    val orderKey: String,
    val summary: String,
    val days: Int,
    val dueAtMillis: Long,
) {
    fun isDue(nowMillis: Long): Boolean = nowMillis >= dueAtMillis
}

object RefillReminders {
    val DAY_CHOICES = listOf(7, 14, 30)

    fun create(
        order: PlacedOrder,
        days: Int,
        nowMillis: Long,
    ): RefillReminder = RefillReminder(
        orderKey = order.key,
        summary = order.summary.ifBlank { "your medicines" },
        days = days.coerceIn(1, 365),
        dueAtMillis = nowMillis + days.coerceIn(1, 365) * 86_400_000L,
    )

    /** One reminder per order; setting again replaces it. */
    fun upsert(
        reminders: List<RefillReminder>,
        reminder: RefillReminder,
    ): List<RefillReminder> =
        (reminders.filterNot { it.orderKey == reminder.orderKey } + reminder)
            .sortedBy { it.dueAtMillis }

    fun encode(reminders: List<RefillReminder>): String = LocalCodec.encode(
        reminders.map {
            listOf(it.orderKey, it.summary, it.days.toString(), it.dueAtMillis.toString())
        }
    )

    fun decode(raw: String?): List<RefillReminder> =
        LocalCodec.decode(raw).mapNotNull { f ->
            if (f.size < 4 || f[0].isBlank()) return@mapNotNull null
            RefillReminder(
                orderKey = f[0],
                summary = f[1],
                days = (f[2].toIntOrNull() ?: 0).takeIf { it > 0 }
                    ?: return@mapNotNull null,
                dueAtMillis = f[3].toLongOrNull()?.takeIf { it > 0 }
                    ?: return@mapNotNull null,
            )
        }.distinctBy { it.orderKey }.sortedBy { it.dueAtMillis }
}

// ----------------------------------------------------------- google review

object GoogleReview {
    /** Only a published https link counts — never an invented one. */
    fun validUrl(raw: String): String? =
        raw.trim().takeIf { it.startsWith("https://") && it.length > 12 }

    /**
     * Prompt once per order, only after Delivered/Collected, only
     * when the pharmacy published a review link, and never again
     * after the customer dismisses or taps it.
     */
    fun shouldPrompt(
        status: OrderStatus?,
        profile: ShopProfile,
        promptedKeys: Set<String>,
    ): Boolean {
        if (status == null) return false
        if (status.status.lowercase() != "delivered") return false
        if (status.idempotencyKey in promptedKeys) return false
        return validUrl(profile.googleReviewUrl) != null
    }
}

// ---------------------------------------------------------------- feedback

object FeedbackMessage {
    fun build(
        isComplaint: Boolean,
        shopName: String,
        name: String,
        phone: String,
        message: String,
    ): String = buildString {
        append(if (isComplaint) "Complaint" else "Feedback")
        append(" for ").append(shopName.ifBlank { "City Pharmacy" })
        if (name.isNotBlank()) append(" from ").append(name.trim())
        if (phone.isNotBlank()) append(" (").append(phone.trim()).append(")")
        append(":\n").append(message.trim())
    }
}
