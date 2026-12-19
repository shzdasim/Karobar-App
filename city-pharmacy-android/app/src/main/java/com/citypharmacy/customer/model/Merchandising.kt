package com.citypharmacy.customer.model

/**
 * Home/Deals merchandising published by desktop Settings -> Customer App
 * (Phase 1 DVAGO-matching redesign). The desktop publisher owns the exact
 * shape, so parsing here is deliberately tolerant: several likely key
 * names are accepted at several likely nesting levels, unknown/missing
 * data degrades to "no banners" (honest empty Deals, default promise
 * hero) and never crashes or invents an offer.
 *
 * Assumed canonical schema (documented for the desktop side):
 *   profile.merchandising = {
 *     banners: [{ title, subtitle, percent_off?, category?, image_url?, cta? }],
 *     promise_text: "…",
 *     category_order: ["Medicine", "Vitamins", …]
 *   }
 * Also accepted: the same fields directly on profile / manifest / root,
 * nested under home / home_merchandising / offers; banner lists under
 * hero_banners / home_banners / deals / promotions / promo_banners;
 * per-banner aliases heading/name, sub_title/description/text,
 * percentOff/discount_percent/off_percent/percent,
 * category_name/target_category, imageUrl/image, cta_label/button_text;
 * promise under promise/delivery_promise/promiseText; category order
 * under categoryOrder/categories_order/category_tiles (strings, or maps
 * with name/category/title).
 */
data class PromoBanner(
    val title: String,
    val subtitle: String = "",
    val percentOff: Int? = null,
    val category: String = "",
    val imageUrl: String = "",
    val cta: String = "",
)

data class Merchandising(
    val banners: List<PromoBanner> = emptyList(),
    val promiseText: String = "",
    val categoryOrder: List<String> = emptyList(),
) {
    val hasBanners: Boolean get() = banners.isNotEmpty()
}

object MerchandisingParser {

    private val NEST_KEYS = listOf("merchandising", "home_merchandising", "home", "offers")
    private val BANNER_KEYS = listOf(
        "banners", "hero_banners", "home_banners", "promo_banners",
        "deals", "promotions", "offers",
    )
    private val PROMISE_KEYS = listOf(
        "promise_text", "promiseText", "promise", "delivery_promise",
    )
    private val CATEGORY_ORDER_KEYS = listOf(
        "category_order", "categoryOrder", "categories_order", "category_tiles",
    )

    /** Search every candidate map (root, manifest, profile, nested) in order. */
    fun parse(vararg sources: Map<String, Any?>?): Merchandising {
        val candidates = mutableListOf<Map<String, Any?>>()
        sources.forEach { source ->
            if (source == null) return@forEach
            candidates += source
            NEST_KEYS.forEach { key ->
                @Suppress("UNCHECKED_CAST")
                (source[key] as? Map<String, Any?>)?.let { candidates += it }
            }
        }
        val banners = candidates.firstNotNullOfOrNull { map ->
            BANNER_KEYS.firstNotNullOfOrNull { key ->
                (map[key] as? List<*>)?.let { parseBanners(it) }
                    ?.takeIf { it.isNotEmpty() }
            }
        } ?: emptyList()
        val promise = candidates.firstNotNullOfOrNull { map ->
            PROMISE_KEYS.firstNotNullOfOrNull { key -> cleanString(map[key]) }
        } ?: ""
        val categoryOrder = candidates.firstNotNullOfOrNull { map ->
            CATEGORY_ORDER_KEYS.firstNotNullOfOrNull { key ->
                (map[key] as? List<*>)?.let { parseCategoryOrder(it) }
                    ?.takeIf { it.isNotEmpty() }
            }
        } ?: emptyList()
        return Merchandising(banners, promise, categoryOrder)
    }

    private fun parseBanners(rows: List<*>): List<PromoBanner> =
        rows.mapNotNull { raw ->
            @Suppress("UNCHECKED_CAST")
            val row = raw as? Map<String, Any?> ?: return@mapNotNull null
            // Structured deals (buy/get/bundle) are real deals, not
            // banners — DealsParser owns them (see Deals.kt).
            if (DealsParser.isStructuredDeal(row)) return@mapNotNull null
            val title = firstString(row, "title", "heading", "name")
            val subtitle = firstString(row, "subtitle", "sub_title", "description", "text")
            if (title.isBlank() && subtitle.isBlank()) return@mapNotNull null
            val percent = listOf(
                "percent_off", "percentOff", "discount_percent",
                "off_percent", "percent",
            ).firstNotNullOfOrNull { key ->
                when (val v = row[key]) {
                    is Number -> v.toInt()
                    is String -> v.filter { it.isDigit() }.toIntOrNull()
                    else -> null
                }
            }?.takeIf { it in 1..90 }
            PromoBanner(
                title = title.ifBlank { subtitle },
                subtitle = if (title.isBlank()) "" else subtitle,
                percentOff = percent,
                category = firstString(row, "category", "category_name", "target_category"),
                imageUrl = firstString(row, "image_url", "imageUrl", "image")
                    .takeIf { it.startsWith("http://") || it.startsWith("https://") } ?: "",
                cta = firstString(row, "cta", "cta_label", "button_text"),
            )
        }.take(10)

    private fun parseCategoryOrder(rows: List<*>): List<String> =
        rows.mapNotNull { raw ->
            when (raw) {
                is String -> cleanString(raw)
                is Map<*, *> -> {
                    @Suppress("UNCHECKED_CAST")
                    firstString(raw as Map<String, Any?>, "name", "category", "title")
                        .takeIf { it.isNotBlank() }
                }
                else -> null
            }
        }.distinctBy { it.lowercase() }

    private fun firstString(map: Map<String, Any?>, vararg keys: String): String =
        keys.firstNotNullOfOrNull { cleanString(map[it]) } ?: ""

    /** Firestore nulls and the literal "null" both mean "not published". */
    fun cleanString(value: Any?): String? =
        (value as? String)?.trim()?.takeIf { it.isNotEmpty() && it != "null" }

    /**
     * Hero slides when the shop has published no banners: honest promise
     * slides built only from the published profile (never an invented
     * discount or delivery time).
     */
    fun defaultBanners(profile: ShopProfile): List<PromoBanner> {
        val slides = mutableListOf<PromoBanner>()
        if (!profile.orderingEnabled) {
            slides += PromoBanner(
                title = "Online ordering is paused",
                subtitle = "Please call the pharmacy — we will help you directly.",
                cta = "Browse medicines",
            )
        }
        if (profile.merchandising.promiseText.isNotBlank()) {
            slides += PromoBanner(
                title = profile.merchandising.promiseText,
                subtitle = "From ${profile.name} — genuine medicines, pharmacist-checked.",
                cta = "Shop now",
            )
        }
        slides += PromoBanner(
            title = "Genuine medicines, pharmacist-checked",
            subtitle = "Every order is checked by the pharmacy before it leaves the shop.",
            cta = "Browse medicines",
        )
        val feeLine = when {
            profile.deliveryFee != null && profile.deliveryFee > 0 &&
                profile.freeDeliveryAbove != null &&
                profile.freeDeliveryAbove > 0 ->
                "Home delivery ${formatRs(profile.deliveryFee)} · free above " +
                    formatRs(profile.freeDeliveryAbove)
            profile.deliveryFee != null && profile.deliveryFee > 0 ->
                "Home delivery ${formatRs(profile.deliveryFee)} · or pick up from the shop"
            profile.deliveryFee == 0.0 ->
                "FREE home delivery · or pick up from the shop"
            else -> "Home delivery or pickup from the shop — pay cash, no card needed"
        }
        slides += PromoBanner(
            title = "Fast local delivery & pickup",
            subtitle = feeLine,
            cta = "Shop now",
        )
        slides += PromoBanner(
            title = "Prescription for controlled medicines",
            subtitle = "Only narcotic medicines need a prescription — upload it at checkout.",
            cta = "How it works",
        )
        return slides
    }

    /** Real categories, published order first, the rest alphabetical. */
    fun orderedCategories(
        categories: List<String>,
        categoryOrder: List<String>,
    ): List<String> {
        val rank = categoryOrder.mapIndexed { index, name ->
            name.trim().lowercase() to index
        }.toMap()
        return categories.distinctBy { it.lowercase() }
            .sortedWith(
                compareBy<String> { rank[it.trim().lowercase()] ?: Int.MAX_VALUE }
                    .thenBy { it.lowercase() }
            )
    }
}
