package com.citypharmacy.customer.model

import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneOffset
import kotlin.math.floor
import kotlin.math.min
import kotlin.math.round

/**
 * Real deals published in the catalogue snapshot (Malik 2026-12-18).
 *
 * Shared contract — `deals` on the snapshot profile and/or manifest:
 *   deals: [{
 *     id, title, type, starts_at, ends_at,
 *     buy:    { product_id, name, qty, kind },   // buy-X-get-Y deals
 *     get:    { product_id, name, qty, kind },
 *     bundle: { product_ids: [...], percent }    // bundle deals
 *   }]
 * Product rows additionally carry mrp_pack_price, mrp_unit_price,
 * pack_units, sell_options and image_url. MRP here IS our sale price
 * (Malik) — pack and unit are both listed, never struck through and
 * never dressed up as a discount.
 *
 * The server applies deals when the order is invoiced. The app only
 * mirrors the maths so the customer sees the same free lines and
 * bundle discount in the cart; the checkout payload still carries
 * the paid lines only — free lines are NEVER sent as paid lines.
 *
 * Engine rules (mirrored server-side; keep both in step):
 *  - Only deals inside [starts_at, ends_at] count; a missing bound is
 *    open-ended. Expired / not-yet-started deals are ignored entirely.
 *  - Buy-X-get-Y: every complete set of `buy.qty` of the buy product
 *    in the buy kind earns `get.qty` of the get product FREE, on top
 *    of the paid quantity (buy 2 get 1 free = 2 paid + 1 free; buying
 *    3 paid still earns 1 free, buying 4 earns 2). Free items do not
 *    themselves qualify for any deal.
 *  - Bundle: when every bundle product is in the cart, `percent`%
 *    comes off those products' paid lines (server rule — all
 *    quantities/kinds of the bundle products, free lines excluded).
 *  - Several deals may apply to one cart; each is judged against the
 *    paid lines only. Total discount never exceeds the subtotal.
 */

enum class DealKind { BUY_GET, BUNDLE }

data class DealSide(
    val productId: String,
    val name: String = "",
    val qty: Int = 1,
    /** "unit" | "pack"; blank = either kind qualifies. */
    val kind: String = "",
    /** Published pack image for this side, when available. */
    val imageUrl: String = "",
)

data class Deal(
    val id: String,
    val title: String,
    /** Raw published type, e.g. "buy2get1", "buy_a_get_b", "bundle". */
    val type: String = "",
    val startsAtMillis: Long? = null,
    val endsAtMillis: Long? = null,
    val buy: DealSide? = null,
    val get: DealSide? = null,
    val bundleProductIds: List<String> = emptyList(),
    val bundleNames: List<String> = emptyList(),
    /** Published bundle member images, parallel to [bundleProductIds]. */
    val bundleImageUrls: List<String> = emptyList(),
    val bundlePercent: Double? = null,
) {
    val kind: DealKind?
        get() = when {
            bundleProductIds.isNotEmpty() && (bundlePercent ?: 0.0) > 0 -> DealKind.BUNDLE
            buy != null && get != null -> DealKind.BUY_GET
            else -> null
        }

    fun isActiveAt(nowMillis: Long): Boolean =
        kind != null &&
            (startsAtMillis == null || nowMillis >= startsAtMillis) &&
            (endsAtMillis == null || nowMillis <= endsAtMillis)

    /** Every product this deal touches (buy, get and bundle members). */
    val productIds: List<String>
        get() = listOfNotNull(buy?.productId, get?.productId) + bundleProductIds
}

/** A free line earned in the cart. Display only — never sent to checkout. */
data class FreeDealLine(
    val deal: Deal,
    val product: Product?,
    val productId: String,
    val name: String,
    val qty: Int,
    val kind: String,
    /** What the free items would normally cost (the saving), 0 if unknown. */
    val value: Double,
    /** Published image (product or deal side), "" = placeholder. */
    val imageUrl: String = "",
)

/** A bundle discount earned in the cart. */
data class BundleDiscount(
    val deal: Deal,
    val sets: Int,
    val percent: Double,
    val amount: Double,
)

data class CartPricing(
    val subtotal: Double,
    val freeLines: List<FreeDealLine> = emptyList(),
    val bundleDiscounts: List<BundleDiscount> = emptyList(),
) {
    val discountTotal: Double get() = bundleDiscounts.sumOf { it.amount }
    val freeValue: Double get() = freeLines.sumOf { it.value }
    val totalSaving: Double get() = discountTotal + freeValue
    val total: Double get() = maxOf(0.0, subtotal - discountTotal)
    val hasDeals: Boolean get() = freeLines.isNotEmpty() || bundleDiscounts.isNotEmpty()
}

/** Progress of one deal against the current cart (for hints/banners). */
data class DealProgress(
    val deal: Deal,
    /** Buy-get: paid qualifying qty still needed for the next free set. */
    val buyQtyShort: Int = 0,
    /** Bundle: member product ids not in the cart yet. */
    val missingProductIds: List<String> = emptyList(),
    val earned: Boolean = false,
)

object DealsEngine {

    fun activeDeals(deals: List<Deal>, nowMillis: Long): List<Deal> =
        deals.filter { it.isActiveAt(nowMillis) }

    /** Active deals that touch [productId] (detail banner, card badge). */
    fun dealsForProduct(
        deals: List<Deal>,
        productId: String,
        nowMillis: Long,
    ): List<Deal> = activeDeals(deals, nowMillis).filter { productId in it.productIds }

    /**
     * Price the paid [cart] under [deals]. [productsById] resolves the
     * free product's normal price/image; a free product missing from
     * the catalogue still shows as a free line at Rs 0.
     */
    fun price(
        cart: List<CartLine>,
        deals: List<Deal>,
        productsById: Map<String, Product>,
        nowMillis: Long,
    ): CartPricing {
        val subtotal = round2(cart.sumOf { it.lineTotal })
        val freeLines = mutableListOf<FreeDealLine>()
        val discounts = mutableListOf<BundleDiscount>()
        for (deal in activeDeals(deals, nowMillis)) {
            when (deal.kind) {
                DealKind.BUY_GET -> {
                    val buy = deal.buy ?: continue
                    val get = deal.get ?: continue
                    val qualifying = cart
                        .filter { it.product.id == buy.productId && kindMatches(it.option.kind, buy.kind) }
                        .sumOf { it.qty }
                    val sets = if (buy.qty > 0) qualifying / buy.qty else 0
                    if (sets <= 0) continue
                    val freeQty = sets * get.qty.coerceAtLeast(1)
                    val product = productsById[get.productId]
                    val unitValue = product?.let { priceFor(it, get.kind) } ?: 0.0
                    freeLines += FreeDealLine(
                        deal = deal,
                        product = product,
                        productId = get.productId,
                        name = product?.name ?: get.name.ifBlank { "Free item" },
                        qty = freeQty,
                        kind = get.kind.ifBlank { "unit" },
                        value = round2(unitValue * freeQty),
                        imageUrl = product?.imageUrl?.ifBlank { get.imageUrl }
                            ?: get.imageUrl,
                    )
                }
                DealKind.BUNDLE -> {
                    val percent = deal.bundlePercent ?: continue
                    val ids = deal.bundleProductIds.distinct()
                    if (ids.size < 2) continue
                    val present = ids.all { id ->
                        cart.any { it.product.id == id && it.qty >= 1 }
                    }
                    if (!present) continue
                    // Server rule: percent off the bundle products'
                    // paid lines (every qty/kind), capped at 90%.
                    val base = round2(
                        cart.filter { it.product.id in ids }
                            .sumOf { it.lineTotal }
                    )
                    val amount = round2(base * min(percent, 90.0) / 100.0)
                    if (amount > 0) {
                        discounts += BundleDiscount(deal, 1, percent, amount)
                    }
                }
                null -> Unit
            }
        }
        // Overlapping bundle deals can never discount more than the bill.
        val capped = capDiscounts(discounts, subtotal)
        return CartPricing(subtotal, freeLines, capped)
    }

    fun progress(
        deal: Deal,
        cart: List<CartLine>,
        nowMillis: Long,
    ): DealProgress {
        if (!deal.isActiveAt(nowMillis)) return DealProgress(deal)
        return when (deal.kind) {
            DealKind.BUY_GET -> {
                val buy = deal.buy ?: return DealProgress(deal)
                val qualifying = cart
                    .filter { it.product.id == buy.productId && kindMatches(it.option.kind, buy.kind) }
                    .sumOf { it.qty }
                val short = if (buy.qty > 0) {
                    val remainder = qualifying % buy.qty
                    if (qualifying > 0 && remainder == 0) 0 else buy.qty - remainder
                } else {
                    0
                }
                DealProgress(
                    deal = deal,
                    buyQtyShort = short,
                    earned = buy.qty > 0 && qualifying >= buy.qty,
                )
            }
            DealKind.BUNDLE -> {
                val inCart = cart.map { it.product.id }.toSet()
                val missing = deal.bundleProductIds.distinct().filter { it !in inCart }
                DealProgress(
                    deal = deal,
                    missingProductIds = missing,
                    earned = missing.isEmpty() && deal.bundleProductIds.isNotEmpty(),
                )
            }
            null -> DealProgress(deal)
        }
    }

    private fun kindMatches(lineKind: String, dealKind: String): Boolean =
        dealKind.isBlank() || lineKind.equals(dealKind, ignoreCase = true)

    /** Normal price of [product] in [kind]; falls back to any sell price/MRP. */
    fun priceFor(product: Product, kind: String): Double =
        product.sellOptions.firstOrNull { kindMatches(it.kind, kind) && kind.isNotBlank() }?.price
            ?: product.sellOptions.minOfOrNull { it.price }
            ?: when (kind.lowercase()) {
                "pack" -> product.mrpPackPrice ?: product.mrpUnitPrice
                else -> product.mrpUnitPrice ?: product.mrpPackPrice
            }
            ?: 0.0

    private fun capDiscounts(
        discounts: List<BundleDiscount>,
        subtotal: Double,
    ): List<BundleDiscount> {
        var remaining = subtotal
        return discounts.mapNotNull { discount ->
            if (remaining <= 0) return@mapNotNull null
            val amount = min(discount.amount, remaining)
            remaining = round2(remaining - amount)
            discount.copy(amount = round2(amount))
        }
    }

    internal fun round2(value: Double): Double = round(value * 100.0) / 100.0
}

/** Plain-language deal terms for the Deals tab / detail banner / cart. */
object DealText {

    fun terms(deal: Deal, productsById: Map<String, Product>): String =
        when (deal.kind) {
            DealKind.BUY_GET -> {
                val buy = deal.buy!!
                val get = deal.get!!
                val buyName = nameOf(buy.productId, buy.name, productsById)
                val getName = nameOf(get.productId, get.name, productsById)
                if (buy.productId == get.productId) {
                    "Buy ${buy.qty} ${kindWord(buy.kind, buy.qty)} of $buyName, " +
                        "get ${get.qty} ${kindWord(get.kind, get.qty)} FREE."
                } else {
                    "Buy ${buy.qty} ${kindWord(buy.kind, buy.qty)} of $buyName, " +
                        "get ${get.qty} ${kindWord(get.kind, get.qty)} of $getName FREE."
                }
            }
            DealKind.BUNDLE -> {
                val names = deal.bundleProductIds.mapIndexed { index, id ->
                    nameOf(id, deal.bundleNames.getOrNull(index) ?: "", productsById)
                }
                val percent = deal.bundlePercent ?: 0.0
                "Buy ${names.joinToString(" + ")} together and get " +
                    "${trimNumber(percent)}% off those items."
            }
            null -> deal.title
        }

    /** Short badge, e.g. "Buy 2 Get 1 FREE" / "Bundle −10%". */
    fun badge(deal: Deal): String = when (deal.kind) {
        DealKind.BUY_GET -> "Buy ${deal.buy?.qty ?: 0} Get ${deal.get?.qty ?: 0} FREE"
        DealKind.BUNDLE -> "Bundle ${trimNumber(deal.bundlePercent ?: 0.0)}% off"
        null -> "Deal"
    }

    /** "Valid till 31 Dec 2026" when an end date is published. */
    fun validity(deal: Deal): String {
        val ends = deal.endsAtMillis ?: return ""
        val date = Instant.ofEpochMilli(ends).atZone(ZoneOffset.UTC).toLocalDate()
        return "Valid till ${date.dayOfMonth} ${monthName(date.monthValue)} ${date.year}"
    }

    /** Cart/detail hint, e.g. "Add 1 more to get 1 FREE". */
    fun progressHint(
        progress: DealProgress,
        productsById: Map<String, Product>,
    ): String {
        val deal = progress.deal
        return when {
            progress.earned && deal.kind == DealKind.BUY_GET ->
                "Deal applied — your free item is in the cart."
            progress.earned && deal.kind == DealKind.BUNDLE ->
                "Deal applied — bundle discount is in the cart."
            deal.kind == DealKind.BUY_GET && progress.buyQtyShort > 0 -> {
                val get = deal.get
                "Add ${progress.buyQtyShort} more to get " +
                    "${get?.qty ?: 1} ${kindWord(get?.kind ?: "", get?.qty ?: 1)} FREE."
            }
            deal.kind == DealKind.BUNDLE && progress.missingProductIds.isNotEmpty() -> {
                val missing = progress.missingProductIds.map { id ->
                    nameOf(id, "", productsById)
                }
                "Add ${missing.joinToString(" + ")} to get " +
                    "${trimNumber(deal.bundlePercent ?: 0.0)}% off those items."
            }
            else -> ""
        }
    }

    private fun nameOf(
        productId: String,
        publishedName: String,
        productsById: Map<String, Product>,
    ): String = productsById[productId]?.name
        ?: publishedName.ifBlank { "this medicine" }

    private fun kindWord(kind: String, qty: Int): String = when (kind.lowercase()) {
        "pack" -> if (qty == 1) "pack" else "packs"
        "unit" -> if (qty == 1) "unit" else "units"
        else -> if (qty == 1) "item" else "items"
    }

    internal fun trimNumber(value: Double): String =
        if (value % 1.0 == 0.0) value.toLong().toString() else value.toString()

    private fun monthName(month: Int): String = listOf(
        "Jan", "Feb", "Mar", "Apr", "May", "Jun",
        "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ).getOrElse(month - 1) { "" }
}

/**
 * MRP lines for cards/detail (Malik: MRP = our sale price, pack AND
 * unit both listed). Published mrp_*_price wins; older snapshots
 * without them fall back to the sell_options price, which is the
 * same money. Nothing is invented: a kind with no price is omitted.
 */
object MrpText {
    fun packPrice(product: Product): Double? =
        product.mrpPackPrice?.takeIf { it > 0 }
            ?: product.sellOptions.firstOrNull { it.kind == "pack" }?.price

    fun unitPrice(product: Product): Double? =
        product.mrpUnitPrice?.takeIf { it > 0 }
            ?: product.sellOptions.firstOrNull { it.kind == "unit" }?.price

    /** e.g. ["MRP (Pack) Rs 450", "MRP (Unit) Rs 45"] — both when present. */
    fun lines(product: Product): List<String> = listOfNotNull(
        packPrice(product)?.let { "MRP (Pack) ${formatRs(it)}" },
        unitPrice(product)?.let { "MRP (Unit) ${formatRs(it)}" },
    )

    fun lineForKind(product: Product, kind: String): String? = when (kind.lowercase()) {
        "pack" -> packPrice(product)?.let { "MRP (Pack) ${formatRs(it)}" }
        else -> unitPrice(product)?.let { "MRP (Unit) ${formatRs(it)}" }
    }
}

/**
 * Tolerant deals parsing: `deals` may sit on the profile, the
 * manifest or the snapshot root (or nested under merchandising).
 * Old snapshots without deals parse to an empty list; malformed rows
 * are skipped, never crash and never invent an offer. A row only
 * counts as a deal when it carries buy/get or bundle structure, so
 * plain promo banners under the same key stay banners.
 */
object DealsParser {

    private val NEST_KEYS = listOf("merchandising", "home_merchandising", "home", "offers")

    fun parse(vararg sources: Map<String, Any?>?): List<Deal> {
        val candidates = mutableListOf<Map<String, Any?>>()
        sources.forEach { source ->
            if (source == null) return@forEach
            candidates += source
            NEST_KEYS.forEach { key ->
                @Suppress("UNCHECKED_CAST")
                (source[key] as? Map<String, Any?>)?.let { candidates += it }
            }
        }
        for (map in candidates) {
            val rows = map["deals"] as? List<*> ?: continue
            val deals = rows.mapNotNull { parseDeal(it) }
            if (deals.isNotEmpty()) return deals
        }
        return emptyList()
    }

    /** True when a raw row is a structured deal, not a promo banner. */
    fun isStructuredDeal(row: Map<String, Any?>): Boolean =
        row["buy"] is Map<*, *> || row["get"] is Map<*, *> ||
            row["bundle"] is Map<*, *>

    private fun parseDeal(raw: Any?): Deal? {
        @Suppress("UNCHECKED_CAST")
        val row = raw as? Map<String, Any?> ?: return null
        if (!isStructuredDeal(row)) return null
        val buy = parseSide(row["buy"])
        val get = parseSide(row["get"])
        @Suppress("UNCHECKED_CAST")
        val bundle = row["bundle"] as? Map<String, Any?>
        val bundleIds = (bundle?.get("product_ids") as? List<*>)
            ?.mapNotNull { cleanId(it) }
            ?: (bundle?.get("products") as? List<*>)
                ?.mapNotNull { item ->
                    when (item) {
                        is Map<*, *> -> cleanId(item["product_id"] ?: item["id"])
                        else -> cleanId(item)
                    }
                }
            ?: emptyList()
        // Published bundle.products: [{product_id, name, image_url}].
        val bundleMembers = (bundle?.get("products") as? List<*>)
            ?.mapNotNull { it as? Map<*, *> }
            ?: emptyList()
        fun memberField(id: String, key: String): String =
            bundleMembers.firstOrNull {
                cleanId(it["product_id"] ?: it["id"]) == id
            }?.let { MerchandisingParser.cleanString(it[key]) } ?: ""
        val bundleNames = (bundle?.get("product_names") as? List<*>)
            ?.map { MerchandisingParser.cleanString(it) ?: "" }
            ?: (bundle?.get("names") as? List<*>)
                ?.map { MerchandisingParser.cleanString(it) ?: "" }
            ?: bundleIds.map { memberField(it, "name") }
        val bundleImageUrls = bundleIds.map {
            memberField(it, "image_url").takeIf { url ->
                url.startsWith("http://") || url.startsWith("https://")
            } ?: ""
        }
        val percent = numberOf(bundle?.get("percent") ?: bundle?.get("percent_off")
            ?: row["percent"] ?: row["percent_off"])
            ?.takeIf { it > 0 && it <= 100 }
        val deal = Deal(
            id = cleanId(row["id"]) ?: "",
            title = MerchandisingParser.cleanString(row["title"] ?: row["name"]) ?: "",
            type = MerchandisingParser.cleanString(row["type"]) ?: "",
            startsAtMillis = parseDateMillis(row["starts_at"] ?: row["start_at"] ?: row["from"], endOfDay = false),
            endsAtMillis = parseDateMillis(row["ends_at"] ?: row["end_at"] ?: row["till"] ?: row["until"]),
            buy = buy,
            get = get,
            bundleProductIds = bundleIds,
            bundleNames = bundleNames,
            bundleImageUrls = bundleImageUrls,
            bundlePercent = percent,
        )
        if (deal.kind == null) return null
        return deal.copy(
            id = deal.id.ifBlank { "deal-${deal.productIds.joinToString("-")}" },
            title = deal.title.ifBlank { DealText.badge(deal) },
        )
    }

    private fun parseSide(raw: Any?): DealSide? {
        @Suppress("UNCHECKED_CAST")
        val map = raw as? Map<String, Any?> ?: return null
        val productId = cleanId(map["product_id"] ?: map["id"]) ?: return null
        return DealSide(
            productId = productId,
            name = MerchandisingParser.cleanString(map["name"]) ?: "",
            qty = (numberOf(map["qty"] ?: map["quantity"])?.toInt() ?: 1)
                .coerceAtLeast(1),
            kind = (MerchandisingParser.cleanString(map["kind"] ?: map["sell_kind"]) ?: "")
                .lowercase(),
            imageUrl = MerchandisingParser.cleanString(map["image_url"])
                ?.takeIf {
                    it.startsWith("http://") || it.startsWith("https://")
                } ?: "",
        )
    }

    /** Firestore ids may arrive as numbers; keep them as plain strings. */
    internal fun cleanId(value: Any?): String? = when (value) {
        is String -> value.trim().takeIf { it.isNotEmpty() && it != "null" }
        is Number -> {
            val d = value.toDouble()
            if (d == floor(d)) d.toLong().toString() else d.toString()
        }
        else -> null
    }

    internal fun numberOf(value: Any?): Double? = when (value) {
        is Number -> value.toDouble()
        is String -> value.trim().replace(",", "").toDoubleOrNull()
        else -> null
    }

    /**
     * ISO instant / offset date-time / plain date, or epoch seconds or
     * millis. A plain end date means the whole of that day (UTC).
     */
    internal fun parseDateMillis(value: Any?, endOfDay: Boolean = true): Long? = when (value) {
        is Number -> {
            val raw = value.toLong()
            when {
                raw <= 0 -> null
                raw < 100_000_000_000L -> raw * 1000 // epoch seconds
                else -> raw // epoch millis
            }
        }
        is String -> {
            val text = value.trim().takeIf { it.isNotEmpty() && it != "null" }
                ?: return null
            runCatching { Instant.parse(text).toEpochMilli() }.getOrNull()
                ?: runCatching { OffsetDateTime.parse(text).toInstant().toEpochMilli() }
                    .getOrNull()
                ?: runCatching {
                    val day = LocalDate.parse(text)
                    if (endOfDay) {
                        day.plusDays(1).atStartOfDay(ZoneOffset.UTC)
                            .toInstant().toEpochMilli() - 1
                    } else {
                        day.atStartOfDay(ZoneOffset.UTC).toInstant().toEpochMilli()
                    }
                }.getOrNull()
                ?: text.toLongOrNull()?.let { parseDateMillis(it, endOfDay) }
        }
        else -> null
    }
}
